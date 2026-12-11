import { configRevision, writeOwnerFencedConfig } from "./ownerFence.js";
import { withModelFenceLock, writeModelFence } from "./modelFence.js";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as codexLoginTesting } from "./codexLogin.js";
import { __testing as githubAuthTesting } from "./githubAuth.js";
import { executeAgentControl } from "./executeAgentControl.js";
import type { AgentControlAction, CodexAuthBundle } from "./protocol.js";

vi.mock(import("./runtimeAuthWriter.js"), async (importOriginal) => ({
  ...await importOriginal(),
  writeRuntimeAuth: (await import("./__tests__/runtimeAuthWriter.fixture.js")).legacyRuntimeAuthWriter,
}));

const noopGateway = {
  request: () => {
    throw new Error("gateway should not be called");
  },
};

const originalStateDir = process.env.OPENCLAW_STATE_DIR;
const originalPath = process.env.PATH;
const originalHome = process.env.HOME;
const originalCodexHome = process.env.CODEX_HOME;
const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
const originalRelayEnvPath = process.env.RELAY_ENV_PATH;
const originalGatewayUnitPath = process.env.OPENCLAW_GATEWAY_UNIT_PATH;
const originalGatewayDropInDir = process.env.OPENCLAW_GATEWAY_DROP_IN_DIR;
const originalFetch = global.fetch;

afterEach(() => {
  if (originalStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = originalStateDir;
  }
  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  if (originalRelayEnvPath === undefined) {
    delete process.env.RELAY_ENV_PATH;
  } else {
    process.env.RELAY_ENV_PATH = originalRelayEnvPath;
  }
  if (originalGatewayUnitPath === undefined) delete process.env.OPENCLAW_GATEWAY_UNIT_PATH;
  else process.env.OPENCLAW_GATEWAY_UNIT_PATH = originalGatewayUnitPath;
  if (originalGatewayDropInDir === undefined) delete process.env.OPENCLAW_GATEWAY_DROP_IN_DIR;
  else process.env.OPENCLAW_GATEWAY_DROP_IN_DIR = originalGatewayDropInDir;
  if (originalCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = originalCodexHome;
  }
  if (originalOpenAiApiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = originalOpenAiApiKey;
  }
  global.fetch = originalFetch;
  vi.useRealTimers();
});

beforeEach(() => {
  vi.restoreAllMocks();
  codexLoginTesting.resetCodexLoginState();
  githubAuthTesting.resetGitHubOauthState();
});

async function installFakeSystemctl() {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-systemctl-"));
  const scriptPath = path.join(binDir, "systemctl");
  const logPath = path.join(binDir, "calls.log");
  process.env.OPENCLAW_GATEWAY_UNIT_PATH = path.join(binDir, "gateway.service");
  process.env.OPENCLAW_GATEWAY_DROP_IN_DIR = path.join(binDir, "gateway.service.d");
  await fs.writeFile(
    scriptPath,
    `#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >> ${JSON.stringify(logPath)}
if [ "$#" -ge 3 ] && [ "$1" = "--user" ] && [ "$2" = "stop" ] && [ "$3" = "openclaw-gateway.service" ]; then
  exit 0
fi
if [ "$#" -ge 3 ] && [ "$1" = "--user" ] && [ "$2" = "restart" ] && [ "$3" = "openclaw-gateway.service" ]; then
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = "--user" ] && [ "$2" = "daemon-reload" ]; then
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = "restart" ] && [ "$2" = "golem-workers-relay" ]; then
  exit 0
fi
if [ "$#" -ge 6 ] && [ "$1" = "--user" ] && [ "$2" = "show" ] && [ "$3" = "openclaw-gateway.service" ] && [ "$4" = "-p" ] && [ "$6" = "--value" ]; then
  case "$5" in
    ActiveState) printf 'active\\n' ;;
    SubState) printf 'running\\n' ;;
    Result) printf 'success\\n' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
`,
    "utf8",
  );
  fsSync.chmodSync(scriptPath, 0o755);
  process.env.PATH = `${binDir}:${originalPath ?? ""}`;
  return logPath;
}

describe("owner-aware asynchronous login persistence", () => {
  it.each([false, true])("async login refuses a busy writer, serializes bounded revoke and safely rolls back failure=%s", async fail => {
    const systemctlLog = await installFakeSystemctl();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-login-success-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const codexHome = path.join(tempDir, ".codex");
    process.env.CODEX_HOME = codexHome;
    process.env.OPENCLAW_STATE_DIR = tempDir;
    process.env.HOME = tempDir;
    process.env.RELAY_ENV_PATH = path.join(tempDir, "relay.env");
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");

    await writeOwnerFencedConfig(configPath, JSON.stringify({ commands: { ownerAllowFrom: ["telegram:123", "discord:123"] }, agents: { defaults: {} } }), { revision: "1", active: ["123"], revoked: [] });
    let release!: () => void, reached!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const paused = new Promise<void>(resolve => { reached = resolve; });
    let armed = false, intercepted = false;
    const originalRead = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (armed && !intercepted && args[0] === configPath) { intercepted = true; reached(); await barrier; }
      return originalRead(...args);
    });
    const originalRename = fs.rename.bind(fs);
    let failed = false;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (fail && armed && !failed && String(to) === configPath) { failed = true; throw new Error("synthetic persistence failure"); }
      return originalRename(from, to);
    });
    global.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/accounts/deviceauth/usercode")) {
        return new Response(
          JSON.stringify({
            device_auth_id: "device-auth-123",
            user_code: "CODE-1234",
            interval: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/accounts/deviceauth/token")) {
        return new Response(
          JSON.stringify({
            authorization_code: "auth-code-123",
            code_verifier: "verifier-123",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/oauth/token")) {
        armed = true;
        return new Response(
          JSON.stringify({
            access_token:
              "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIiwiY2hhdGdwdF9wbGFuX3R5cGUiOiJwbHVzIn19.signature",
            refresh_token: "refresh-token-123",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const startPromise = executeAgentControl({
      action: { kind: "codex.login.start" },
      configPath,
      gateway: noopGateway,
    });


    await paused;
    // An independent process proves actual kernel custody, not inherited ALS flags.
    for (const suffix of [".model-fence.lock", ".owner-write.lock"]) {
      expect(spawnSync("flock", ["-n", configPath + suffix, "true"]).status).toBe(1);
    }
    let revoked = false;
    await expect(executeAgentControl({ action: { kind: "config.apply", configText: "{}", ownerFence: { revision: "2", active: [], revoked: ["123"] } }, configPath, gateway: noopGateway })).rejects.toThrow("MODEL_FENCE_BUSY");
    // A retry must take fresh bytes under bounded custody, not replace model/auth
    // fields with an owner-only stale snapshot from before login persistence.
    const revoke = withModelFenceLock(configPath, async () => {
      const current = await originalRead(configPath, "utf8");
      await executeAgentControl({ action: { kind: "config.apply", configText: current, expectedRevision: configRevision(current), ownerFence: { revision: "2", active: [], revoked: ["123"] } }, configPath, gateway: noopGateway });
      revoked = true;
    }, 30);
    // Attach a rejection handler immediately while the login barrier is held.
    const revokeOutcome = revoke.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(revoked).toBe(false);
    release();
    expect((await startPromise).kind).toBe("codex.login.start");
    const outcome = await revokeOutcome;
    if (!outcome.ok) throw outcome.error;
    let statusResult = await executeAgentControl({ action: { kind: "codex.login.status" }, configPath, gateway: noopGateway });
    for (let i = 0; i < 100 && statusResult.state === "pending"; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      statusResult = await executeAgentControl({ action: { kind: "codex.login.status" }, configPath, gateway: noopGateway });
    }
    expect(statusResult.state, (statusResult.lastError ?? statusResult.message) + "\n" + await originalRead(systemctlLog, "utf8")).toBe(fail ? "failed" : "connected");
    const final = JSON.parse(await originalRead(configPath, "utf8")) as { commands: { ownerAllowFrom: string[] } };
    expect(final.commands.ownerAllowFrom).toEqual(["discord:123"]);
    expect(JSON.parse(await originalRead(configPath + ".owner-fence.json", "utf8"))).toMatchObject({ revision: "2", revoked: ["123"] });
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

});

const refusedBundle: CodexAuthBundle = { formatVersion: 1, profileId: "openai:new", accessToken: "synthetic-new-access", refreshToken: "synthetic-new-refresh", idToken: "synthetic-new-id", expiresAtMs: 4700000000000, lastRefresh: null, email: null, accountId: null, chatgptPlanType: null };
const unboundAuthActions: AgentControlAction[] = [
  { kind: "codex.login.start" }, { kind: "codex.auth.set", mode: "openai_login" },
  { kind: "codex.auth.import", bundle: refusedBundle },
  { kind: "codex.auth.sync", bundleVersion: 2, bundle: refusedBundle }, { kind: "codex.auth.clear" },
];
it.each(unboundAuthActions)("refuses unbound fenced credential mutation $kind before service/network/store/config effects", async action => {
  const systemctlLog = await installFakeSystemctl();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fenced-auth-no-effects-"));
  try {
    const configPath = path.join(root, "openclaw.json");
    process.env.CODEX_HOME = path.join(root, ".codex"); process.env.HOME = root;
    process.env.OPENCLAW_STATE_DIR = root; process.env.RELAY_ENV_PATH = path.join(root, "relay.env");
    const stores = [path.join(root, "auth-profiles.json"), path.join(root, "agents/main/agent/auth-profiles.json")];
    const existing = JSON.stringify({ version: 1, profiles: { "openai:existing": { provider: "openai", type: "oauth", access: "synthetic-existing-access", refresh: "synthetic-existing-refresh", expires: 4700000000000 } } });
    for (const store of stores) { await fs.mkdir(path.dirname(store), { recursive: true }); await fs.writeFile(store, existing); }
    const cli = path.join(process.env.CODEX_HOME, "auth.json"); await fs.mkdir(path.dirname(cli), { recursive: true });
    await fs.writeFile(cli, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "synthetic-existing-access", refresh_token: "synthetic-existing-refresh" } }));
    await writeOwnerFencedConfig(configPath, JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-5.5" }, models: { "openai/gpt-5.5": {} } } }, commands: { ownerAllowFrom: ["telegram:123"] } }), { revision: "1", active: ["123"], revoked: [] });
    await withModelFenceLock(configPath, () => writeModelFence(configPath, { revision: "current-model", predecessor: null, status: "APPLIED", model: "openai/gpt-5.5" }));
    const files = [configPath, ...stores, cli, configPath + ".owner-fence.json", configPath + ".model-fence.json"];
    const before = await Promise.all(files.map(file => fs.readFile(file)));
    const fetch = vi.fn(() => { throw new Error("Refused auth must not reach network"); }); global.fetch = fetch;
    await expect(executeAgentControl({ action, configPath, policyAuthority: "backend", gateway: noopGateway })).rejects.toMatchObject({ code: "MODEL_FENCE_REQUIRED" });
    expect(fetch).not.toHaveBeenCalled(); expect(fsSync.existsSync(systemctlLog)).toBe(false);
    expect(await Promise.all(files.map(file => fs.readFile(file)))).toEqual(before);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
