import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import JSON5 from "json5";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { execFile, spawn } from "node:child_process";
import { activeConfigLockDescriptors } from "./ownerFence.js";

// Cold public-SDK admission can scan both shared and agent databases. A healthy
// multi-GiB agent exceeded 120s during readback-only pool recovery. Keep the same
// bounded ten-minute budget for single writes, pool writes and reconciliation;
// never skip SDK integrity/ownership checks or replay an ambiguous mutation.
const AUTH_WRITER_TIMEOUT_MS = 600_000;

export class RuntimeAuthWriterError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "RuntimeAuthWriterError"; }
}

function writerFailureStage(code: number | null): string {
  return ({ 2: "EXPORT_MISSING", 3: "STORE_REFUSED", 4: "SDK_IMPORT_FAILED", 5: "SESSION_SDK_IMPORT_FAILED", 6: "SNAPSHOT_SDK_IMPORT_FAILED", 7: "AGENT_SDK_IMPORT_FAILED", 8: "STORE_UPDATE_FAILED", 9: "SESSION_REFRESH_FAILED", 10: "RUNTIME_SNAPSHOT_FAILED", 11: "STORE_LOCK_BUSY", 12: "STORE_LOCKED", 13: "MIGRATION_REQUIRED", 14: "STORE_UNREADABLE", 15: "OWNERSHIP_INVALID", 16: "STORE_READBACK_MISMATCH", 17: "RUNTIME_STORE_CONFLICT", 18: "RUNTIME_STORE_READBACK_MISMATCH" } as Record<number, string>)[code ?? -1] ?? "CALLBACK_FAILED";
}
// Only fixed exit integers cross the subprocess boundary. Never forward exception
// messages, stderr, paths, input bundles or arbitrary runtime error codes.
const sanitizedWriterCatch = `catch (error) {
  const known = { SQLITE_BUSY: 11, SQLITE_LOCKED: 12, AUTH_PROFILE_MIGRATION_REQUIRED: 13, AUTH_PROFILE_STORE_UNREADABLE: 14, INVALID_SHARED_AUTH_STORE_OWNERSHIP: 15 };
  const code = error && typeof error === "object" && typeof error.code === "string" && Object.hasOwn(known, error.code) ? known[error.code] : failureExit;
  process.exit(code);
}`;

// Resolve the public SDK from the active executable first. NODE_PATH can still
// point at an obsolete pnpm global root after an update (backend issue #656).
// Loading that SDK against the current runtime database can reject its schema.
export async function resolveRuntimeAuthSdk(): Promise<string> {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    let executable: string;
    try {
      executable = await fs.realpath(path.join(directory, "openclaw"));
      const pkg = JSON.parse(await fs.readFile(path.join(path.dirname(executable), "package.json"), "utf8")) as { name?: string };
      if (pkg.name !== "openclaw") continue;
    } catch { continue; /* A wrapper or unrelated PATH entry is not a package root. */ }
    try {
      return createRequire(executable).resolve("openclaw/plugin-sdk/provider-auth");
    } catch {
      // Never silently substitute an older module installation for a known runtime.
      throw new RuntimeAuthWriterError("AUTH_WRITER_SDK_UNAVAILABLE", "Active OpenClaw public provider-auth SDK is unavailable; refusing stale SDK fallback.");
    }
  }
  const require = createRequire(import.meta.url);
  try {
    return require.resolve("openclaw/plugin-sdk/provider-auth");
  } catch { /* No resolvable executable or module installation. */ }
  throw new RuntimeAuthWriterError("AUTH_WRITER_SDK_UNAVAILABLE", "Installed OpenClaw public provider-auth SDK is unavailable; refusing to create an auth database.");
}

// A separate process isolates runtime caches and state-root environment from the
// relay. Credentials travel on stdin, never argv, environment, or diagnostic logs.
const writer = String.raw`
let failureExit = 4;
try {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw);
  const { updateAuthProfileStoreWithLock } = await import(process.argv[1]);
  if (typeof updateAuthProfileStoreWithLock !== "function") process.exit(2);
  failureExit = 8;
  const updated = await updateAuthProfileStoreWithLock({
    agentDir: process.env.OPENCLAW_AGENT_DIR,
    stateDir: process.env.OPENCLAW_STATE_DIR,
    sharedStoreWrite: true,
    saveOptions: { syncExternalCli: false, filterExternalAuthProfiles: false },
    updater: (store) => {
      const removed = Object.entries(store.profiles).filter(([, value]) =>
        value.type === "oauth" && (value.provider === "openai" || value.provider === "openai-codex")).map(([id]) => id);
      store.profiles = Object.fromEntries(Object.entries(store.profiles).filter(([id]) => !removed.includes(id)));
      if (input.clearOAuth) {
        let changed = removed.length > 0;
        for (const key of ["order", "lastGood"]) if (store[key] && Object.prototype.hasOwnProperty.call(store[key], "openai")) { delete store[key].openai; changed = true; }
        for (const id of removed) if (store.usageStats) delete store.usageStats[id];
        return changed;
      }
      store.profiles[input.profileId] = input.credential;
      store.order = { ...store.order, openai: [input.profileId] };
      store.lastGood = { ...store.lastGood, openai: input.profileId };
      return true;
    },
  });
  process.exit(updated ? 0 : 3);
} ${sanitizedWriterCatch}
`;

// A missing CLI plugin can render help; exit 0 alone is not a write receipt.
function nativeReceipt(stdout: Readable | null, nonce: string): () => boolean {
  const marker = "GOLEM_AUTH_APPLIED:" + nonce + "\n";
  let tail = "", seen = false;
  stdout?.on("data", (chunk: Buffer) => {
    const text = tail + chunk.toString("utf8");
    seen ||= text.includes(marker);
    tail = text.slice(-marker.length);
  });
  return () => seen;
}

export async function writeRuntimeAuth(input: { configPath: string } & (
  { profileId: string; credential: Record<string, unknown>; clearOAuth?: false } | { clearOAuth: true }
)): Promise<void> {
  const sdk = await resolveRuntimeAuthSdk();
  const configPath = path.resolve(input.configPath);
  const useNative = await usesNativeAuthCli(configPath);
  const ack = randomUUID();
  const custody = activeConfigLockDescriptors(configPath);
  const custodyEnv = custody ? { GOLEM_CONFIG_MODEL_FD: "3", GOLEM_CONFIG_OWNER_FD: "4" } : {};
  await new Promise<void>((resolve, reject) => {
    const child = spawn(useNative ? "openclaw" : process.execPath, useNative ? ["golem-runtime-auth", "single"] : ["--input-type=module", "-e", writer, pathToFileURL(sdk).href], {
      env: {
        ...process.env,
        ...custodyEnv,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_STATE_DIR: path.dirname(configPath),
        OPENCLAW_AGENT_DIR: path.join(path.dirname(configPath), "agents", "main", "agent"),
      },
      stdio: custody ? ["pipe", useNative ? "pipe" : "ignore", "ignore", custody.model, custody.owner] : ["pipe", useNative ? "pipe" : "ignore", "ignore"],
    });
    const acknowledged = nativeReceipt(child.stdout, ack);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, AUTH_WRITER_TIMEOUT_MS);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new RuntimeAuthWriterError("AUTH_WRITER_SPAWN_FAILED", "Unable to start OpenClaw auth writer."));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut && (!useNative || acknowledged())) resolve();
      else {
        const stage = timedOut ? "TIMEOUT" : writerFailureStage(code);
        const diagnostic = `AUTH_WRITER_${stage}_EXIT_${code ?? "NONE"}_${signal ?? "NONE"}`;
        reject(new RuntimeAuthWriterError(diagnostic, `OpenClaw auth writer refused the update (${diagnostic}); inspect runtime schema ownership and SDK compatibility.`));
      }
    });
    const stdin = child.stdin;
    if (!stdin) {
      clearTimeout(timer); child.kill("SIGKILL");
      reject(new RuntimeAuthWriterError("AUTH_WRITER_SPAWN_FAILED", "Runtime authorization writer input pipe is unavailable."));
      return;
    }
    stdin.on("error", () => { /* close/error above reports a sanitized failure */ });
    stdin.end(JSON.stringify(useNative ? { ...input, ack } : input));
  });
}

/** Pool updates preserve all non-pool credentials; the SDK owns SQLite schema/locks. */
export async function writeRuntimeAuthPool(input: {
  configPath: string;
  state: import("./openAiSubscriptionPool.js").SubscriptionPoolState;
  members: import("./openAiSubscriptionPool.js").SubscriptionPoolMember[];
  reconcileOnly?: boolean;
}): Promise<void> {
  const { updateSubscriptionPoolStore } = await import("./openAiSubscriptionPool.js");
  const sdk = await resolveRuntimeAuthSdk();
  const configPath = path.resolve(input.configPath);
  const sessionSdk = createRequire(sdk).resolve("openclaw/plugin-sdk/session-store-runtime");
  const snapshotSdk = createRequire(sdk).resolve("openclaw/plugin-sdk/runtime-config-snapshot");
  const agentScopeSdk = createRequire(sdk).resolve("openclaw/plugin-sdk/agent-scope-runtime");
  const runtimeConfig: unknown = JSON5.parse(await fs.readFile(configPath, "utf8"));
  const useNative = usesPg(runtimeConfig);
  const body = poolWriterProgram(updateSubscriptionPoolStore);
  const ack = randomUUID();
  const custody = activeConfigLockDescriptors(configPath);
  const custodyEnv = custody ? { GOLEM_CONFIG_MODEL_FD: "3", GOLEM_CONFIG_OWNER_FD: "4" } : {};
  await new Promise<void>((resolve, reject) => {
    const child = spawn(useNative ? "openclaw" : process.execPath, useNative ? ["golem-runtime-auth", "pool"] : ["--input-type=module", "-e", body, pathToFileURL(sdk).href, pathToFileURL(sessionSdk).href, pathToFileURL(snapshotSdk).href, pathToFileURL(agentScopeSdk).href], {
      env: { ...process.env, ...custodyEnv, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_STATE_DIR: path.dirname(configPath), OPENCLAW_AGENT_DIR: path.join(path.dirname(configPath), "agents", "main", "agent") },
      stdio: custody ? ["pipe", useNative ? "pipe" : "ignore", "ignore", custody.model, custody.owner] : ["pipe", useNative ? "pipe" : "ignore", "ignore"],
    });
    const acknowledged = nativeReceipt(child.stdout, ack);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, AUTH_WRITER_TIMEOUT_MS);
    child.once("error", () => { clearTimeout(timer); reject(new RuntimeAuthWriterError("AUTH_POOL_WRITER_SPAWN_FAILED", "Unable to start runtime subscription writer.")); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut && (!useNative || acknowledged())) resolve();
      else {
        const stage = timedOut ? "TIMEOUT" : writerFailureStage(code);
        const diagnostic = `AUTH_POOL_WRITER_${stage}_EXIT_${code ?? "NONE"}_${signal ?? "NONE"}`;
        reject(new RuntimeAuthWriterError(diagnostic, `Runtime subscription writer refused the update (${diagnostic}); no success acknowledgement was recorded.`));
      }
    });
    const stdin = child.stdin;
    if (!stdin) {
      clearTimeout(timer); child.kill("SIGKILL");
      reject(new RuntimeAuthWriterError("AUTH_POOL_WRITER_SPAWN_FAILED", "Runtime authorization writer input pipe is unavailable."));
      return;
    }
    stdin.on("error", () => { /* sanitized close result owns failure */ });
    stdin.end(JSON.stringify(useNative ? { ...input, ack } : { ...input, runtimeConfig }));
  });
}

function poolWriterProgram(updateSubscriptionPoolStore: typeof import("./openAiSubscriptionPool.js").updateSubscriptionPoolStore) {
  return `
let failureExit = 4;
try {
 let raw = ""; for await (const chunk of process.stdin) raw += chunk;
 const input = JSON.parse(raw);
 const { isDeepStrictEqual } = await import("node:util");
 const { updateAuthProfileStoreWithLock, ensureAuthProfileStoreAsync, ensureAuthProfileStore } = await import(process.argv[1]);
 failureExit = 5;
 const { listSessionEntries, patchSessionEntry } = await import(process.argv[2]);
 failureExit = 6;
 const { setRuntimeConfigSnapshot } = await import(process.argv[3]);
 failureExit = 7;
 const { listAgentIds, resolveAgentDir } = await import(process.argv[4]);
 failureExit = 10;
 setRuntimeConfigSnapshot(input.runtimeConfig);
 if (typeof listSessionEntries !== "function" || typeof patchSessionEntry !== "function" || typeof listAgentIds !== "function") process.exit(2);
 const openAiProfiles = new Set(input.state.managedProfileIds);
 if (typeof updateAuthProfileStoreWithLock !== "function") process.exit(2);
 // Shared-owner writes do not include agent-local rows. Admission reads the
 // composed store, so inspect that same public view before credential effects.
 const readStore = ensureAuthProfileStoreAsync ?? ensureAuthProfileStore;
 if (typeof readStore !== "function" || typeof resolveAgentDir !== "function") process.exit(2);
 const agentDirs = [...new Set([process.env.OPENCLAW_AGENT_DIR, ...listAgentIds(input.runtimeConfig).map(id => resolveAgentDir(input.runtimeConfig, id))])];
 const readOptions = { readOnly: true, syncExternalCli: false, allowKeychainPrompt: false, config: input.runtimeConfig };
 failureExit = 17;
 for (const agentDir of agentDirs) {
  const store = await readStore(agentDir, readOptions);
  // Pure preparation rejects unrelated subscriptions without deleting/adopting
  // them, including expired credentials that still carry refresh custody.
  (${updateSubscriptionPoolStore.toString()})(structuredClone(store), input.state, input.members);
 }
 failureExit = 8;
 const updated = await updateAuthProfileStoreWithLock({
  agentDir: process.env.OPENCLAW_AGENT_DIR, stateDir: process.env.OPENCLAW_STATE_DIR,
  sharedStoreWrite: true,
  saveOptions: { syncExternalCli: false, filterExternalAuthProfiles: false },
  updater: store => {
   for (const [id, value] of Object.entries(store.profiles)) if (["openai", "openai-codex"].includes(value.provider)) openAiProfiles.add(id);
   if (input.reconcileOnly) {
    const actual = structuredClone(store), expected = structuredClone(store);
    (${updateSubscriptionPoolStore.toString()})(expected, input.state, input.members);
    // Public SDK readback omits empty refresh fields on access-only profiles.
    // Nonempty refresh custody, access changes and every other field still differ.
    for (const view of [actual, expected]) for (const profile of Object.values(view.profiles)) {
      if (profile && profile.type === "oauth" && profile.refresh === "") delete profile.refresh;
    }
    // The SDK omits an empty OpenAI order after removing/disabling the
    // last managed member. Normalize only this zero-enabled empty form;
    // nonempty orders and every other provider order remain authoritative.
    if (!input.state.members.some(member => member.enabled)) for (const view of [actual, expected]) {
      if (view.order && Array.isArray(view.order.openai) && view.order.openai.length === 0) delete view.order.openai;
      if (view.order === undefined || view.order && Object.keys(view.order).length === 0) view.order = undefined;
    }
    if (!isDeepStrictEqual(expected, actual)) process.exit(16);
    return false; // Public SDK transaction performs no auth-store save.
   }
   (${updateSubscriptionPoolStore.toString()})(store, input.state, input.members);
   return true;
  },
 });
 if (!updated) process.exit(3);
 failureExit = 18;
 for (const agentDir of agentDirs) {
  const actual = await readStore(agentDir, readOptions), expected = structuredClone(actual);
  (${updateSubscriptionPoolStore.toString()})(expected, input.state, input.members);
  // Compare only pool-owned selection/credentials; public runtime metadata and
  // unrelated provider state are not part of the shared writer's contract.
  const project = store => ({
   profiles: Object.fromEntries(Object.entries(store.profiles).filter(([id, c]) => input.state.managedProfileIds.includes(id) || ["openai", "openai-codex"].includes(c.provider) && ["oauth", "token"].includes(c.type)).map(([id, c]) => [id, { ...c, ...(c.type === "oauth" && !c.refresh ? { refresh: "" } : {}) }])),
   order: store.order?.openai ?? [], lastGood: store.lastGood?.openai,
  });
  if (!isDeepStrictEqual(project(actual), project(expected))) process.exit(18);
 }
 failureExit = 9;
 const enabled = new Set(input.state.members.filter(m => m.enabled).map(m => m.profileId));
 // Public listing metadata avoids taking per-session mutation custody for
 // unrelated history. Older SDKs without entry metadata retain the safe path.
 for (const agentId of listAgentIds(input.runtimeConfig)) for (const { sessionKey, entry: listedEntry } of listSessionEntries({ agentId, env: process.env, readConsistency: "latest" })) {
  const listedId = listedEntry?.authProfileOverride;
  if (listedEntry && (!listedId || !openAiProfiles.has(listedId) && !/^openai(?:-codex)?:/.test(listedId))) continue;
  await patchSessionEntry({ agentId, env: process.env, sessionKey, preserveActivity: true, requireWriteSuccess: true, update: entry => {
   const id = entry.authProfileOverride;
   if (!id || !openAiProfiles.has(id) && !/^openai(?:-codex)?:/.test(id)) return null;
   return { authProfileOverride: enabled.has(id) ? id : undefined, authProfileOverrideSource: enabled.has(id) ? "auto" : undefined, authProfileOverrideCompactionCount: undefined };
  } });
 }
 process.exit(0);
} ${sanitizedWriterCatch}
`;
}

// Build-time only: produce fixed CLI action source. The plugin never accepts a
// script, SDK path or configuration from its caller.
export async function nativeAuthPluginPrograms(): Promise<Record<"single" | "pool", string>> {
  const { updateSubscriptionPoolStore } = await import("./openAiSubscriptionPool.js");
  const modules = ["provider-auth", "session-store-runtime", "runtime-config-snapshot", "agent-scope-runtime"];
  const native = (program: string) => modules.reduce((p, m, i) =>
    p.replaceAll("process.argv[" + (i + 1) + "]", JSON.stringify("openclaw/plugin-sdk/" + m)), program)
      .replace("const input = JSON.parse(raw);", "const input = JSON.parse(raw); input.runtimeConfig = api.config;")
      .replace("process.exit(updated ? 0 : 3);", "if (!updated) process.exit(3); process.stdout.write('GOLEM_AUTH_APPLIED:'+input.ack+'\\n'); return;")
      .replace("process.exit(0);", "process.stdout.write('GOLEM_AUTH_APPLIED:'+input.ack+'\\n'); return;")
      .replace("setRuntimeConfigSnapshot(input.runtimeConfig);", "// Native OpenClaw CLI already owns the admitted runtime snapshot.")
      .replace("for await (const chunk of process.stdin) raw += chunk;", "for await (const chunk of process.stdin) { if (raw.length + chunk.length > 4194304) process.exit(2); raw += chunk; }");
  return { single: native(writer), pool: native(poolWriterProgram(updateSubscriptionPoolStore)) };
}

function usesPg(cfg: unknown) {
  const d = (cfg as { database?: { engine?: string; families?: Record<string, { engine?: string }> } } | null)?.database;
  return ["state", "agent"].some(f => (d?.families?.[f]?.engine ?? d?.engine) === "postgres");
}

export async function usesNativeAuthCli(configPath: string): Promise<boolean> {
  try { return usesPg(JSON5.parse(await fs.readFile(configPath, "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

// The authority process publishes only three boolean facts, never credential values.
export async function readNativeAuthFacts(configPath: string): Promise<{ subscription: boolean; apiKey: boolean; usableApiKey: boolean }> {
  const root = path.dirname(path.resolve(configPath));
  return await new Promise((resolve, reject) => {
    execFile("openclaw", ["golem-runtime-auth", "facts"], {
      env: { ...process.env, OPENCLAW_CONFIG_PATH: path.resolve(configPath), OPENCLAW_STATE_DIR: root, OPENCLAW_AGENT_DIR: path.join(root, "agents/main/agent") },
      timeout: 60_000, maxBuffer: 64_000, encoding: "utf8",
    }, (error, stdout) => {
      const match = /^GOLEM_AUTH_FACTS:([01])([01])([01])$/m.exec(stdout);
      if (error || !match) reject(new RuntimeAuthWriterError("AUTH_NATIVE_FACTS_UNAVAILABLE", "OpenClaw did not confirm the native credential facts."));
      else resolve({ subscription: match[1] === "1", apiKey: match[2] === "1", usableApiKey: match[3] === "1" });
    });
  });
}
