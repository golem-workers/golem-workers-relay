import * as probeTransport from "./modelVerificationProbe.js";
import { MANAGED_RUNTIME_SOURCE_SHA256 } from "../managed-runtime/policy.generated.js";
import { createManagedRuntimePolicy } from "../managed-runtime/policy.generated.js";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as codexLoginTesting, hasChatGptRouteOverrides } from "./codexLogin.js";
import { __testing as githubAuthTesting } from "./githubAuth.js";
import { executeAgentControl as executeAgentControlImpl } from "./executeAgentControl.js";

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

async function createTempStateDir() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-pairing-"));
  const stateDir = path.join(tempDir, ".openclaw");
  const credentialsDir = path.join(stateDir, "credentials");
  await fs.mkdir(credentialsDir, { recursive: true });
  process.env.OPENCLAW_STATE_DIR = stateDir;
  return { tempDir, stateDir, credentialsDir };
}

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
  process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  return logPath;
}

async function installFakeOpenclaw(input?: { fail?: boolean; version?: string }) {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-openclaw-"));
  const scriptPath = path.join(binDir, "openclaw");
  const logPath = path.join(binDir, "calls.log");
  process.env.OPENCLAW_GATEWAY_UNIT_PATH = path.join(binDir, "gateway.service");
  process.env.OPENCLAW_GATEWAY_DROP_IN_DIR = path.join(binDir, "gateway.service.d");
  await fs.writeFile(
    scriptPath,
    `#!/usr/bin/env bash
set -eu
printf '%s|%s\n' "$*" "\${OPENCLAW_CONFIG_PATH:-}" >> ${JSON.stringify(logPath)}
if [ "$*" = "--version" ]; then echo ${JSON.stringify(input?.version ?? "unknown")}; exit 0; fi
if [ "$*" != "config validate --json" ]; then
  printf 'unexpected arguments\n' >&2
  exit 2
fi
${input?.fail ? "printf 'invalid operator config\\n' >&2\nexit 1" : "printf '{\"valid\":true}\\n'"}
`,
    "utf8",
  );
  fsSync.chmodSync(scriptPath, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  return logPath;
}

async function readSystemctlCalls(logPath: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(logPath, "utf8");
    return raw.trim() ? raw.trim().split("\n") : [];
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function readAgentRuntimeAuthSqlite(agentDir: string): Promise<{
  store: {
    version?: number;
    profiles?: Record<string, Record<string, unknown>>;
  } | null;
  state: {
    version?: number;
    order?: Record<string, string[]>;
    lastGood?: Record<string, string>;
  } | null;
}> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite"), {
    readOnly: true,
  });
  try {
    const storeRow = db.prepare("SELECT store_json FROM auth_profile_store WHERE store_key = ?").get("primary") as { store_json?: string } | undefined;
    const stateRow = db.prepare("SELECT state_json FROM auth_profile_state WHERE state_key = ?").get("primary") as { state_json?: string } | undefined;
    const store = storeRow?.store_json
      ? (JSON.parse(storeRow.store_json) as {
          version?: number;
          profiles?: Record<string, Record<string, unknown>>;
        })
      : null;
    const state = stateRow?.state_json
      ? (JSON.parse(stateRow.state_json) as {
          version?: number;
          order?: Record<string, string[]>;
          lastGood?: Record<string, string>;
        })
      : null;
    return { store, state };
  } finally {
    db.close();
  }
}

async function createSharedAuthStateDatabase(stateDir: string): Promise<string> {
  const { DatabaseSync } = await import("node:sqlite");
  const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
  await fs.mkdir(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("CREATE TABLE config_machine_state (state_key TEXT NOT NULL PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL) STRICT;");
    db.prepare("INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)").run("auth.sharedStore", JSON.stringify({ location: "state-db" }), Date.now());
  } finally {
    db.close();
  }
  return databasePath;
}

async function readSharedAuthStateDatabase(databasePath: string): Promise<{
  store: { profiles?: Record<string, Record<string, unknown>> } | null;
  state: { order?: Record<string, string[]>; lastGood?: Record<string, string> } | null;
}> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const readCell = (key: string): unknown => {
      const row = db.prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?").get(key) as { value_json?: string } | undefined;
      return row?.value_json ? JSON.parse(row.value_json) as unknown : null;
    };
    return {
      store: readCell("authProfiles.store") as { profiles?: Record<string, Record<string, unknown>> } | null,
      state: readCell("authProfiles.state") as { order?: Record<string, string[]>; lastGood?: Record<string, string> } | null,
    };
  } finally {
    db.close();
  }
}

describe("executeAgentControl relay self nudge settings", () => {
  it("writes relay env settings and schedules relay restart", async () => {
    vi.useFakeTimers();
    await installFakeSystemctl();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-env-"));
    const envPath = path.join(tempDir, ".env");
    const configPath = path.join(tempDir, "openclaw.json");
    process.env.RELAY_ENV_PATH = envPath;
    await fs.writeFile(envPath, "RELAY_TOKEN=t\nRELAY_SELF_NUDGE_ENABLED=0\n", "utf8");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        golemWorkers: {
          selfNudge: {
            enabled: true,
          },
        },
        channels: {
          "relay-channel": {
            nudge: {
              enabled: true,
            },
          },
        },
      }),
      "utf8",
    );

    const result = await executeAgentControl({
      action: {
        kind: "relay.selfNudge.set",
        settings: {
          enabled: true,
          analyzedRecentMessageCount: 2,
          baseTimeoutMs: 600_000,
          model: "openrouter/google/gemini-2.5-flash",
          debugMessagesEnabled: true,
        },
      },
      configPath,
      gateway: noopGateway,
    });

    expect(result).toEqual({
      kind: "relay.selfNudge.set",
      applied: true,
      restartScheduled: true,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runOnlyPendingTimersAsync();
    await expect(fs.readFile(envPath, "utf8")).resolves.toContain("RELAY_SELF_NUDGE_ENABLED=1");
    await expect(fs.readFile(envPath, "utf8")).resolves.toContain("RELAY_SELF_NUDGE_ANALYZED_RECENT_MESSAGE_COUNT=2");
    await expect(fs.readFile(envPath, "utf8")).resolves.toContain("RELAY_SELF_NUDGE_BASE_TIMEOUT_MS=600000");
    await expect(fs.readFile(envPath, "utf8")).resolves.toContain("RELAY_SELF_NUDGE_MODEL=openrouter/google/gemini-2.5-flash");
    await expect(fs.readFile(envPath, "utf8")).resolves.toContain("DEBUG_NUDGE=1");
    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      golemWorkers?: unknown;
      channels: Record<string, { nudge?: unknown }>;
    };
    expect(config.golemWorkers).toBeUndefined();
    expect(config.channels["relay-channel"]?.nudge).toBeUndefined();
  });
});

describe("executeAgentControl status nudge", () => {
  it("runs a status nudge through the chat runner and submits a reply callback", async () => {
    const submitInboundMessage = vi.fn().mockResolvedValue({ accepted: true });
    const runChatTask = vi.fn().mockResolvedValue({
      result: {
        outcome: "reply",
        reply: {
          runId: "run_status_1",
          message: { role: "assistant", content: "Still working." },
        },
      },
      openclawMeta: { method: "chat.send", runId: "run_status_1" },
    });

    const result = await executeAgentControl({
      action: {
        kind: "chat.statusNudge",
        sessionKey: "tg:123:srv_1",
        messageText: "report status",
        sourceBackendMessageId: "source_1",
        timeoutMs: 10_000,
      },
      configPath: "/tmp/openclaw.json",
      gateway: noopGateway,
      backend: { submitInboundMessage },
      relayInstanceId: "relay_1",
      backendMessageId: "nudge_1",
      statusNudgeRunner: { runChatTask },
    });

    expect(result).toEqual({
      kind: "chat.statusNudge",
      accepted: true,
      runId: "run_status_1",
    });
    expect(runChatTask).toHaveBeenCalledWith({
      taskId: "nudge_1",
      sessionKey: "tg:123:srv_1",
      messageText: "report status",
      deliverySystem: "relay_channel_v2",
      timeoutMs: 10_000,
    });
    const submitArg = submitInboundMessage.mock.calls[0]?.[0] as {
      body?: {
        relayInstanceId?: string;
        outcome?: string;
        reply?: unknown;
        openclawMeta?: {
          sessionKey?: string;
          deliverySystem?: string;
          statusNudge?: { sourceBackendMessageId?: string };
          trace?: {
            backendMessageId?: string;
            relayInstanceId?: string;
            openclawRunId?: string;
          };
        };
      };
    };
    expect(submitArg.body?.relayInstanceId).toBe("relay_1");
    expect(submitArg.body?.outcome).toBe("reply");
    expect(submitArg.body?.reply).toEqual({
      runId: "run_status_1",
      message: { role: "assistant", content: "Still working." },
    });
    expect(submitArg.body?.openclawMeta).toMatchObject({
      sessionKey: "tg:123:srv_1",
      deliverySystem: "relay_channel_v2",
      statusNudge: { sourceBackendMessageId: "source_1" },
      trace: {
        backendMessageId: "nudge_1",
        relayInstanceId: "relay_1",
        openclawRunId: "run_status_1",
      },
    });
  });

  it("rejects status nudges when runtime dependencies are unavailable", async () => {
    await expect(
      executeAgentControl({
        action: {
          kind: "chat.statusNudge",
          sessionKey: "tg:123:srv_1",
          messageText: "report status",
          sourceBackendMessageId: "source_1",
        },
        configPath: "/tmp/openclaw.json",
        gateway: noopGateway,
      }),
    ).rejects.toMatchObject({
      code: "STATUS_NUDGE_UNAVAILABLE",
    });
  });
});

describe("executeAgentControl channel pairing", () => {
  async function setupPairingCli(options: {
    channel?: string;
    requests?: unknown[];
    listOutput?: string;
    failList?: boolean;
    failApproval?: boolean;
  } = {}) {
    const { tempDir, stateDir, credentialsDir } = await createTempStateDir();
    const configPath = path.join(stateDir, "openclaw.json");
    const logPath = path.join(tempDir, "calls.jsonl");
    const request = {
      id: "123456789", code: "ABCD2345", createdAt: new Date().toISOString(),
      meta: { username: "test_sender", accountId: "default" },
    };
    const listOutput = options.listOutput ?? JSON.stringify({
      channel: options.channel ?? "telegram", requests: options.requests ?? [request],
    });
    // A stale legacy file must never be a fallback or a write target.
    const legacyPath = path.join(credentialsDir, "telegram-pairing.json");
    const legacyContents = JSON.stringify({ version: 1, requests: [] });
    await fs.writeFile(legacyPath, legacyContents);
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(path.join(binDir, "openclaw"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({args, configPath: process.env.OPENCLAW_CONFIG_PATH, stateDir: process.env.OPENCLAW_STATE_DIR}) + "\\n");
if (args[0] !== "pairing") process.exit(9);
if (args[1] === "list") {
  if (${options.failList === true}) { console.error("SECRET_OUTPUT"); process.exit(1); }
  console.log(${JSON.stringify(listOutput)});
} else if (args[1] === "approve") {
  if (${options.failApproval === true}) { console.error("SECRET_OUTPUT " + args.at(-1)); process.exit(1); }
  console.log("Approved sender.");
} else process.exit(9);
`, { mode: 0o755 });
    process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
    const calls = async () => (await fs.readFile(logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { args: string[]; configPath: string; stateDir: string });
    const execute = (action: Parameters<typeof executeAgentControl>[0]["action"]) =>
      executeAgentControl({ action, configPath, gateway: noopGateway });
    return { execute, calls, configPath, stateDir, request, legacyPath, legacyContents, credentialsDir };
  }

  it("lists runtime requests even when the legacy JSON store is empty", async () => {
    const test = await setupPairingCli();
    expect(await test.execute({ kind: "channelPairing.list", channel: "telegram" })).toEqual({
      kind: "channelPairing.list", requests: [test.request],
    });
    expect(await test.calls()).toEqual([{
      args: ["pairing", "list", "--channel", "telegram", "--json"],
      configPath: test.configPath, stateDir: test.stateDir,
    }]);
    expect(await fs.readFile(test.legacyPath, "utf8")).toBe(test.legacyContents);
  });

  it("approves via the runtime in the request account without writing legacy allowlists", async () => {
    const test = await setupPairingCli();
    expect(await test.execute({ kind: "channelPairing.approve", channel: "telegram", code: "abcd2345" })).toEqual({
      kind: "channelPairing.approve", approved: true,
      payload: { id: test.request.id, code: test.request.code, entry: test.request },
    });
    expect((await test.calls())[1].args).toEqual([
      "pairing", "approve", "--channel", "telegram", "--account", "default", "ABCD2345",
    ]);
    expect(await fs.readdir(test.credentialsDir)).toEqual(["telegram-pairing.json"]);
    expect(await fs.readFile(test.legacyPath, "utf8")).toBe(test.legacyContents);
  });

  it("passes explicit Discord account scope as a separate argument", async () => {
    const test = await setupPairingCli({ channel: "discord", requests: [] });
    expect(await test.execute({ kind: "channelPairing.list", channel: "discord", accountId: "qa-account" })).toEqual({
      kind: "channelPairing.list", requests: [],
    });
    expect((await test.calls())[0].args).toEqual([
      "pairing", "list", "--channel", "discord", "--json", "--account", "qa-account",
    ]);
  });

  it("does not approve unknown or runtime-expired codes", async () => {
    const test = await setupPairingCli({ requests: [] });
    await expect(test.execute({ kind: "channelPairing.approve", channel: "telegram", code: "ABCD2345" }))
      .rejects.toMatchObject({ code: "CHANNEL_PAIRING_UNKNOWN_CODE" });
    expect(await test.calls()).toHaveLength(1);
  });

  it("rejects a request returned for a different account", async () => {
    const test = await setupPairingCli();
    await expect(test.execute({ kind: "channelPairing.approve", channel: "telegram", accountId: "other", code: "ABCD2345" }))
      .rejects.toMatchObject({ code: "CHANNEL_PAIRING_INVALID_RESPONSE" });
    expect(await test.calls()).toHaveLength(1);
  });

  it.each(["not json", '{"channel":"telegram"}', '{"channel":"discord","requests":[]}', '{"channel":"telegram","requests":[{}]}'])
    ("fails visibly for an invalid runtime response (%s)", async (listOutput) => {
      const test = await setupPairingCli({ listOutput });
      await expect(test.execute({ kind: "channelPairing.list", channel: "telegram" }))
        .rejects.toMatchObject({ code: "CHANNEL_PAIRING_INVALID_RESPONSE" });
    });

  it("does not return an empty list when the runtime command fails", async () => {
    const test = await setupPairingCli({ failList: true });
    await expect(test.execute({ kind: "channelPairing.list", channel: "telegram" }))
      .rejects.toMatchObject({ code: "CHANNEL_PAIRING_COMMAND_FAILED" });
  });

  it("reports approval races/errors without exposing output or approval codes", async () => {
    const test = await setupPairingCli({ failApproval: true });
    let error: unknown;
    try { await test.execute({ kind: "channelPairing.approve", channel: "telegram", code: "ABCD2345" }); }
    catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "CHANNEL_PAIRING_COMMAND_FAILED" });
    expect(String(error)).not.toMatch(/SECRET_OUTPUT|ABCD2345/);
    expect(error).not.toHaveProperty("cause");
    expect(await fs.readFile(test.legacyPath, "utf8")).toBe(test.legacyContents);
  });
});

describe("executeAgentControl WhatsApp login", () => {
  it("starts WhatsApp QR login via gateway RPC", async () => {
    const gateway = {
      request: (method: string, params?: unknown, options?: { timeoutMs?: number }) => {
        expect(method).toBe("web.login.start");
        expect(params).toEqual({ force: true, timeoutMs: 15_000 });
        expect(options).toEqual({ timeoutMs: 30_000 });
        return Promise.resolve({
          qrDataUrl: "data:image/png;base64,abc123",
          message: "Scan this QR in WhatsApp → Linked Devices.",
        });
      },
    };

    const result = await executeAgentControl({
      action: {
        kind: "whatsapp.login.start",
        forceRelink: true,
        timeoutMs: 15_000,
      },
      configPath: "/tmp/openclaw.json",
      gateway,
    });

    expect(result).toEqual({
      kind: "whatsapp.login.start",
      qrDataUrl: "data:image/png;base64,abc123",
      message: "Scan this QR in WhatsApp → Linked Devices.",
    });
  });

  it("waits for WhatsApp QR login completion via gateway RPC", async () => {
    const gateway = {
      request: (method: string, params?: unknown) => {
        expect(method).toBe("web.login.wait");
        expect(params).toEqual({ timeoutMs: 5_000 });
        return Promise.resolve({
          connected: true,
          message: "Linked!",
        });
      },
    };

    const result = await executeAgentControl({
      action: { kind: "whatsapp.login.wait", timeoutMs: 5_000 },
      configPath: "/tmp/openclaw.json",
      gateway,
    });

    expect(result).toEqual({
      kind: "whatsapp.login.wait",
      connected: true,
      message: "Linked!",
    });
  });
});

describe("executeAgentControl Codex login", () => {
  let systemctlLogPath: string;

  beforeEach(async () => {
    systemctlLogPath = await installFakeSystemctl();
  });

  it("clears OAuth under persisted Codex authority, restarts, and remains idempotent without weakening preflight", async () => {
    await installFakeOpenclaw();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-disconnect-"));
    process.env.OPENCLAW_STATE_DIR = tempDir;
    process.env.HOME = tempDir;
    process.env.CODEX_HOME = path.join(tempDir, "codex");
    delete process.env.OPENAI_API_KEY;
    const configPath = path.join(tempDir, "openclaw.json");
    const policy = { schemaVersion: 1 as const, revision: 2, chatHarness: "codex" as const };
    const ref = "openai/gpt-6.1-sol";
    const config = {
      auth: { profiles: { "openai:fixture": { provider: "openai", mode: "oauth" } } },
      agents: { defaults: { model: { primary: ref, fallbacks: [] }, models: { [ref]: {} } } },
      models: { providers: { openai: { api: "openai-chatgpt-responses", baseUrl: "https://chatgpt.com/backend-api/codex", models: [{ id: "gpt-6.1-sol" }] } } },
      channels: { telegram: { enabled: true } },
    };
    createManagedRuntimePolicy().normalizeConfig(config, policy, { subscriptionAuth: true });
    await fs.writeFile(configPath, JSON.stringify(config));
    await fs.writeFile(configPath + ".managed-runtime-policy.json", JSON.stringify(policy));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(executeAgentControl({ action: { kind: "codex.auth.clear" }, configPath, gateway: noopGateway })).resolves.toEqual({ kind: "codex.auth.clear", applied: true });
    }
    const after = JSON.parse(await fs.readFile(configPath, "utf8")) as typeof config;
    expect(after.auth.profiles).toEqual({});
    expect(after.agents).toEqual(config.agents);
    expect(after.models).toEqual(config.models);
    expect(after.channels).toEqual(config.channels);
    expect(JSON.parse(await fs.readFile(configPath + ".managed-runtime-policy.json", "utf8"))).toEqual(policy);
    expect((await readSystemctlCalls(systemctlLogPath)).filter(call => call === "--user restart openclaw-gateway.service")).toHaveLength(2);
    await expect(executeAgentControl({ action: { kind: "managedRuntime.preflight" }, configPath, gateway: noopGateway })).rejects.toMatchObject({ code: "MANAGED_CODEX_INCOMPATIBLE" });
    await expect(executeAgentControl({ action: { kind: "gateway.restart" }, configPath, gateway: noopGateway })).resolves.toMatchObject({ restarted: true });
  }, 30_000);

  it("clears OpenClaw OAuth live with an auth refresh and no implicit Gateway stop or restart", async () => {
    await installFakeOpenclaw();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-openclaw-live-clear-"));
    process.env.OPENCLAW_STATE_DIR = root; process.env.HOME = root; process.env.CODEX_HOME = path.join(root, "codex");
    const configPath = path.join(root, "openclaw.json"), policy = { schemaVersion: 1 as const, revision: 2, chatHarness: "openclaw" as const };
    const config = { auth: { profiles: { "openai:fixture": { provider: "openai", mode: "oauth" } } }, agents: { defaults: { model: { primary: "openai/gpt-6.1-sol", fallbacks: [] } } } };
    createManagedRuntimePolicy().normalizeConfig(config, policy, { subscriptionAuth: true });
    await fs.writeFile(configPath, JSON.stringify(config)); await fs.writeFile(configPath + ".managed-runtime-policy.json", JSON.stringify(policy));
    const gateway = { request: vi.fn().mockResolvedValue({}) };
    await expect(executeAgentControl({ action: { kind: "codex.auth.clear" }, configPath, gateway })).resolves.toEqual({ kind: "codex.auth.clear", applied: true });
    expect(gateway.request).toHaveBeenCalledWith("models.authStatus", { refresh: true }, expect.anything());
    expect((await readSystemctlCalls(systemctlLogPath)).filter(call => /(?:stop|restart|start) openclaw-gateway/.test(call))).toEqual([]);
    expect((JSON.parse(await fs.readFile(configPath, "utf8")) as typeof config).agents).toEqual(config.agents);
  }, 30_000);

  it("starts device-code login and reports the verification details", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-login-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");

    let tokenPollResolve!: (value: Response) => void;
    global.fetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/accounts/deviceauth/usercode")) {
        return new Response(
          JSON.stringify({
            device_auth_id: "device-auth-123",
            user_code: "CODE-1234",
            interval: 5,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/accounts/deviceauth/token")) {
        return await new Promise<Response>((resolve) => {
          tokenPollResolve = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const startResult = await executeAgentControl({
      action: { kind: "codex.login.start" },
      configPath,
      gateway: noopGateway,
    });

    expect(startResult).toMatchObject({
      kind: "codex.login.start",
      state: "pending",
      message: "Open the verification page and enter the device code.",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "CODE-1234",
      expiresAtMs: expect.any(Number) as number,
      pollAfterMs: 5000,
      profileId: null,
      email: null,
      accountId: null,
      lastError: null,
    });

    tokenPollResolve(
      new Response(
        JSON.stringify({
          error: "authorization_pending",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    );
  });

  it("persists a successful Codex login into auth-profiles and config bindings", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-login-success-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const codexHome = path.join(tempDir, ".codex");
    process.env.CODEX_HOME = codexHome;
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");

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

    const startResult = await executeAgentControl({
      action: { kind: "codex.login.start" },
      configPath,
      gateway: noopGateway,
    });
    expect(startResult.kind).toBe("codex.login.start");

    let statusResult = await executeAgentControl({
      action: { kind: "codex.login.status" },
      configPath,
      gateway: noopGateway,
    });
    for (let attempt = 0; attempt < 20 && statusResult.state !== "connected"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      statusResult = await executeAgentControl({
        action: { kind: "codex.login.status" },
        configPath,
        gateway: noopGateway,
      });
    }

    expect(statusResult).toMatchObject({
      kind: "codex.login.status",
      state: "connected",
      message: "Connected as user@example.com.",
      verificationUrl: null,
      userCode: null,
      expiresAtMs: null,
      pollAfterMs: null,
      profileId: "openai:user@example.com",
      email: "user@example.com",
      accountId: "acct-123",
      lastError: null,
    });

    const authProfiles = JSON.parse(await fs.readFile(path.join(tempDir, "auth-profiles.json"), "utf8")) as {
      version: number;
      profiles: Record<string, Record<string, unknown>>;
    };
    expect(authProfiles.version).toBe(1);
    expect(authProfiles.profiles["openai:user@example.com"]).toMatchObject({
      type: "oauth",
      provider: "openai",
      refresh: "refresh-token-123",
      email: "user@example.com",
      accountId: "acct-123",
      chatgptPlanType: "plus",
    });
    const agentAuthProfiles = JSON.parse(await fs.readFile(path.join(tempDir, "agents", "main", "agent", "auth-profiles.json"), "utf8")) as {
      version: number;
      profiles: Record<string, Record<string, unknown>>;
    };
    expect(agentAuthProfiles.version).toBe(1);
    expect(agentAuthProfiles.profiles["openai:user@example.com"]).toMatchObject({
      type: "oauth",
      provider: "openai",
      refresh: "refresh-token-123",
      email: "user@example.com",
      accountId: "acct-123",
      chatgptPlanType: "plus",
    });

    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      auth?: {
        profiles?: Record<string, unknown>;
        order?: Record<string, string[]>;
      };
      agents?: {
        defaults?: {
          models?: Record<string, unknown>;
        };
      };
    };
    expect(config.auth?.profiles?.["openai:user@example.com"]).toEqual({
      provider: "openai",
      mode: "oauth",
      email: "user@example.com",
    });
    expect(config.auth?.order?.openai).toEqual(["openai:user@example.com"]);
    expect(config.agents?.defaults?.models?.["openai/gpt-5.5"]).toBeUndefined();

    const runtimeAuth = await readAgentRuntimeAuthSqlite(path.join(tempDir, "agents", "main", "agent"));
    expect(runtimeAuth.store?.version).toBe(1);
    expect(runtimeAuth.store?.profiles?.["openai:user@example.com"]).toMatchObject({
      type: "oauth",
      provider: "openai",
      refresh: "refresh-token-123",
      email: "user@example.com",
      accountId: "acct-123",
      chatgptPlanType: "plus",
    });
    expect(runtimeAuth.state?.order?.openai).toEqual(["openai:user@example.com"]);
    expect(runtimeAuth.state?.lastGood?.openai).toBe("openai:user@example.com");

    const codexAuthJson = JSON.parse(await fs.readFile(path.join(codexHome, "auth.json"), "utf8")) as Record<string, unknown>;
    expect(codexAuthJson.auth_mode).toBe("chatgpt");
    expect(codexAuthJson.tokens).toEqual({
      id_token:
        "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIiwiY2hhdGdwdF9wbGFuX3R5cGUiOiJwbHVzIn19.signature",
      access_token:
        "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIiwiY2hhdGdwdF9wbGFuX3R5cGUiOiJwbHVzIn19.signature",
      refresh_token: "refresh-token-123",
      account_id: "acct-123",
    });

    await fs.rm(path.join(tempDir, "auth-profiles.json"));
    await fs.rm(path.join(tempDir, "agents", "main", "agent", "auth-profiles.json"));
    codexLoginTesting.resetCodexLoginState();
    const sqliteOnlyStatus = await executeAgentControl({
      action: { kind: "codex.login.status" },
      configPath,
      gateway: noopGateway,
    });
    expect(sqliteOnlyStatus).toMatchObject({
      kind: "codex.login.status",
      state: "connected",
      profileId: "openai:user@example.com",
      email: "user@example.com",
      accountId: "acct-123",
    });
  });

  it("reports connected Codex status when the OAuth profile only exists in the agent auth store", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-login-agent-store-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");
    await fs.mkdir(path.join(tempDir, "agents", "main", "agent"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(tempDir, "agents", "main", "agent", "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "openai-codex:user@example.com": {
              type: "oauth",
              provider: "openai-codex",
              access: "access-token",
              refresh: "refresh-token",
              expires: Date.now() + 60_000,
              email: "user@example.com",
              accountId: "acct-123",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const statusResult = await executeAgentControl({
      action: { kind: "codex.login.status" },
      configPath,
      gateway: noopGateway,
    });

    expect(statusResult).toMatchObject({
      kind: "codex.login.status",
      state: "connected",
      message: "Connected as user@example.com.",
      verificationUrl: null,
      userCode: null,
      expiresAtMs: expect.any(Number) as number,
      pollAfterMs: null,
      profileId: "openai-codex:user@example.com",
      email: "user@example.com",
      accountId: "acct-123",
      lastError: null,
    });
  });

  it("switches Codex login auth without keeping API key credentials in auth.json", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-set-login-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const codexHome = path.join(tempDir, ".codex");
    const gatewayUnitPath = path.join(tempDir, "openclaw-gateway.service");
    const gatewayDropInDir = `${gatewayUnitPath}.d`;
    process.env.OPENCLAW_GATEWAY_UNIT_PATH = gatewayUnitPath;
    process.env.OPENCLAW_GATEWAY_DROP_IN_DIR = gatewayDropInDir;
    process.env.CODEX_HOME = codexHome;
    process.env.OPENAI_API_KEY = "env-relay-token";
    await fs.mkdir(path.join(tempDir, "agents", "main", "agent"), {
      recursive: true,
    });
    const sessionsPath = path.join(tempDir, "agents", "main", "sessions", "sessions.json");
    await fs.mkdir(path.dirname(sessionsPath), { recursive: true });
    await fs.mkdir(codexHome, { recursive: true });
    await fs.mkdir(gatewayDropInDir, { recursive: true });
    await fs.writeFile(
      gatewayUnitPath,
      "[Service]\nEnvironment=OPENAI_API_KEY=legacy\nEnvironment=OPENAI_BASE_URL=http://legacy\nEnvironment=OPENAI_TTS_BASE_URL=http://keep\n",
      "utf8",
    );
    const legacyDropInPath = path.join(gatewayDropInDir, "20-openai-relay.conf");
    await fs.writeFile(
      legacyDropInPath,
      "[Service]\nEnvironmentFile=/root/.openclaw/openai-relay.env\nEnvironment=DISPLAY=:99\n",
      "utf8",
    );
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} }, env: { vars: { OPENAI_API_KEY: "legacy", OPENAI_BASE_URL: "https://old", OPENAI_TTS_BASE_URL: "keep" } }, models: { providers: { openai: { baseUrl: "https://old", models: [] } } } }, null, 2), "utf8");
    await fs.writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "stored-relay-token" }, null, 2), "utf8");
    await fs.writeFile(
      path.join(tempDir, "agents", "main", "agent", "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "openai:user@example.com": {
              type: "oauth",
              provider: "openai",
              access: "access-token",
              refresh: "refresh-token",
              expires: Date.now() + 60_000,
              email: "user@example.com",
              accountId: "acct-123",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await fs.writeFile(
      sessionsPath,
      JSON.stringify({
        "agent:main:telegram:group:-100": {
          authProfileOverride: "openai-codex:old@example.com",
          authProfileOverrideSource: "auto",
          authProfileOverrideCompactionCount: 2,
        },
      }),
      "utf8",
    );

    const result = await executeAgentControl({
      action: { kind: "codex.auth.set", mode: "openai_login" },
      configPath,
      gateway: noopGateway,
    });

    const authJson = JSON.parse(await fs.readFile(path.join(codexHome, "auth.json"), "utf8")) as Record<string, unknown>;
    expect(result).toMatchObject({
      kind: "codex.auth.set",
      mode: "openai_login",
      applied: true,
      authModes: {
        openaiLogin: { available: true, active: true },
        apiKey: { available: true, active: false },
      },
    });
    const cleaned = JSON.parse(await fs.readFile(configPath, "utf8")) as { env: { vars: Record<string, unknown> }; models: { providers: Record<string, unknown> } };
    expect(cleaned.env.vars).toEqual({ OPENAI_TTS_BASE_URL: "keep" });
    expect(cleaned.models.providers).not.toHaveProperty("openai");
    expect(authJson.auth_mode).toBe("chatgpt");
    expect(authJson.OPENAI_API_KEY).toBeUndefined();
    expect(authJson.tokens).toEqual({
      id_token: "access-token",
      access_token: "access-token",
      refresh_token: "refresh-token",
      account_id: "acct-123",
    });
    expect(typeof authJson.last_refresh).toBe("string");
    expect(await fs.readFile(gatewayUnitPath, "utf8")).toBe(
      "[Service]\nEnvironment=OPENAI_TTS_BASE_URL=http://keep\n",
    );
    expect(await fs.readFile(legacyDropInPath, "utf8")).toBe(
      "[Service]\nEnvironment=DISPLAY=:99\n",
    );
    const sessions = JSON.parse(await fs.readFile(sessionsPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(sessions["agent:main:telegram:group:-100"]).not.toHaveProperty("authProfileOverride");
    expect(sessions["agent:main:telegram:group:-100"]).not.toHaveProperty("authProfileOverrideSource");
    expect(sessions["agent:main:telegram:group:-100"]).not.toHaveProperty(
      "authProfileOverrideCompactionCount",
    );
    const systemctlCalls = (await fs.readFile(systemctlLogPath, "utf8")).trim().split("\n");
    expect(systemctlCalls.filter((call) => call === "--user stop openclaw-gateway.service")).toHaveLength(1);
    expect(systemctlCalls.filter((call) => call === "--user restart openclaw-gateway.service")).toHaveLength(1);
    expect(systemctlCalls.filter((call) => call === "--user daemon-reload")).toHaveLength(1);
  });

  it("imports a canonical Codex auth bundle into every runtime auth store", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-import-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const codexHome = path.join(tempDir, ".codex");
    process.env.CODEX_HOME = codexHome;
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");
    const accessToken =
      "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIiwia2hhdGdwdF9wbGFuX3R5cGUiOiJwbHVzIn19.signature";
    const bundle = {
      formatVersion: 1 as const,
      profileId: "openai:user@example.com",
      accessToken,
      refreshToken: "refresh-token-import",
      idToken: accessToken,
      expiresAtMs: 4_700_000_000_000,
      lastRefresh: "2026-07-29T07:35:00.000Z",
      email: "user@example.com",
      accountId: "acct-123",
      chatgptPlanType: null,
    };

    const result = await executeAgentControl({
      action: { kind: "codex.auth.import", bundle },
      configPath,
      gateway: noopGateway,
    });

    expect(result).toMatchObject({
      kind: "codex.auth.import",
      applied: true,
      profileId: "openai:user@example.com",
      email: "user@example.com",
      accountId: "acct-123",
      expiresAtMs: 4_700_000_000_000,
      authModes: {
        openaiLogin: { available: true, active: true },
      },
    });
    const codexAuthJson = JSON.parse(await fs.readFile(path.join(codexHome, "auth.json"), "utf8")) as {
      auth_mode?: string;
      tokens?: { refresh_token?: string };
      last_refresh?: string;
    };
    expect(codexAuthJson).toMatchObject({
      auth_mode: "chatgpt",
      tokens: { refresh_token: "refresh-token-import" },
      last_refresh: "2026-07-29T07:35:00.000Z",
    });
    const runtimeAuth = await readAgentRuntimeAuthSqlite(path.join(tempDir, "agents", "main", "agent"));
    expect(runtimeAuth.store?.profiles?.["openai:user@example.com"]).toMatchObject({
      type: "oauth",
      provider: "openai",
      refresh: "refresh-token-import",
      expires: 4_700_000_000_000,
    });
    const exported = await executeAgentControl({
      action: { kind: "codex.auth.export" },
      configPath,
      gateway: noopGateway,
    });
    expect(exported).toEqual({
      kind: "codex.auth.export",
      bundle,
    });
  });

  it("prefers the access-token email over a subject-only ID token when importing Codex auth", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-mixed-identity-"));
    const configPath = path.join(tempDir, "openclaw.json");
    process.env.CODEX_HOME = path.join(tempDir, ".codex");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");
    const encodeToken = (payload: Record<string, unknown>) =>
      [
        Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
        Buffer.from(JSON.stringify(payload)).toString("base64url"),
        "signature",
      ].join(".");
    const idToken = encodeToken({
      exp: 4_700_000_000,
      iss: "https://auth.openai.com",
      sub: "user-subject",
    });
    const accessToken = encodeToken({
      exp: 4_700_000_000,
      "https://api.openai.com/profile": { email: "user@example.com" },
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" },
    });

    const result = await executeAgentControl({
      action: {
        kind: "codex.auth.import",
        bundle: {
          formatVersion: 1,
          profileId: "openai:user@example.com",
          accessToken,
          refreshToken: "refresh-token-import",
          idToken,
          expiresAtMs: 4_700_000_000_000,
          lastRefresh: null,
          email: "user@example.com",
          accountId: "acct-123",
          chatgptPlanType: null,
        },
      },
      configPath,
      gateway: noopGateway,
    });

    expect(result).toMatchObject({
      kind: "codex.auth.import",
      applied: true,
      profileId: "openai:user@example.com",
      email: "user@example.com",
      accountId: "acct-123",
    });
  });

  it("does not restart the gateway when a Codex auth sync is rejected", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-rejected-"));
    const configPath = path.join(tempDir, "openclaw.json");
    process.env.CODEX_HOME = path.join(tempDir, ".codex");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");

    await expect(
      executeAgentControl({
        action: {
          kind: "codex.auth.sync",
          bundleVersion: 1,
          bundle: {
            formatVersion: 1,
            profileId: "openai:user@example.com",
            accessToken: "expired-access-token",
            refreshToken: "expired-refresh-token",
            idToken: "expired-id-token",
            expiresAtMs: 1,
            lastRefresh: null,
            email: "user@example.com",
            accountId: null,
            chatgptPlanType: null,
          },
        },
        configPath,
        gateway: noopGateway,
      }),
    ).rejects.toThrow("Cannot import an expired OpenAI auth bundle.");

    expect(await readSystemctlCalls(systemctlLogPath)).toEqual([]);
  });

  it.each([{ failRefresh: false, version: 3 }, { failRefresh: true, version: 3 }, { failRefresh: false, version: 4 }, { failRefresh: true, version: 4 }])("repairs ChatGPT routing transactionally: %j", async ({ failRefresh, version }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-chatgpt-route-"));
    const configPath = path.join(dir, "openclaw.json");
    process.env.CODEX_HOME = path.join(dir, "codex");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }));
    const token = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({
      exp: 4700000000,
      "https://api.openai.com/profile": { email: "route@example.com" },
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-route" },
    })).toString("base64url")}.signature`;
    const action = { kind: "codex.auth.sync" as const, bundleVersion: 3, bundle: {
      formatVersion: 1 as const, profileId: "openai:route@example.com", accessToken: token,
      idToken: token, refreshToken: "refresh", expiresAtMs: 4700000000000,
      lastRefresh: null, email: "route@example.com", accountId: "acct-route", chatgptPlanType: null,
    } };
    await executeAgentControl({ configPath, action, gateway: { request: () => Promise.resolve({}) } });
    const authBefore = await fs.readFile(path.join(process.env.CODEX_HOME, "auth.json"), "utf8");
    const dirty = {
      agents: { defaults: { model: { primary: "openai/gpt-6-astra", fallbacks: ["anthropic/keep"] }, models: { "openai/gpt-6-astra": { agentRuntime: { id: "codex" }, params: { fastMode: true } } }, compaction: { maxActiveTranscriptBytes: "7mb" }, thinkingDefault: "high" } },
      channels: { telegram: { enabled: true } }, tools: { deny: ["keep"] }, plugins: { entries: { codex: { enabled: false } } },
      env: { OPENAI_BASE_URL: "https://old", OPENAI_API_KEY: "old-key", vars: {
        OPENAI_API_KEY: "old-nested-key", OPENAI_BASE_URL: "https://old-nested",
        OPENAI_TTS_BASE_URL: "https://tts-keep", OTHER: "keep",
      } },
      models: { providers: {
        openai: { baseUrl: "https://old", apiKey: "old-key", models: [{ id: "gpt-6-astra", name: "Keep metadata" }] },
        anthropic: { baseUrl: "https://keep", apiKey: "keep" },
      } },
    };
    const dirtyText = JSON.stringify(dirty);
    await fs.writeFile(configPath, dirtyText);
    const unit = process.env.OPENCLAW_GATEWAY_UNIT_PATH!;
    const dirtyUnit = '[Service]\nEnvironment="OPENAI_API_KEY=old" "OPENAI_TTS_BASE_URL=keep" OTHER=keep\n';
    await fs.writeFile(unit, dirtyUnit);
    const gateway = { request: vi.fn(async () => {
      const config = JSON.parse(await fs.readFile(configPath, "utf8")) as { env: { vars: Record<string, unknown> }; models: { providers: Record<string, unknown> } };
      if (failRefresh && gateway.request.mock.calls.length === 1) {
        expect(config.env.vars).not.toHaveProperty("OPENAI_API_KEY");
        throw new Error("runtime refresh failed");
      }
      return {};
    }) };
    action.bundleVersion = version;
    const run = executeAgentControl({ configPath, action, gateway });
    if (failRefresh) {
      await expect(run).rejects.toThrow("runtime refresh failed");
      const expected = structuredClone(dirty);
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(expected);
      expect(await fs.readFile(unit, "utf8")).toBe(dirtyUnit);
      expect(gateway.request).toHaveBeenCalledTimes(2);
    } else {
      await expect(run).resolves.toMatchObject({ reason: version === 3 ? "up_to_date" : "applied", applied: version !== 3 });
      const config = JSON.parse(await fs.readFile(configPath, "utf8")) as { env: { vars: Record<string, unknown> }; models: { providers: Record<string, unknown> } };
      expect(config.env).toEqual({ vars: { OPENAI_TTS_BASE_URL: "https://tts-keep", OTHER: "keep" } });
      const actual = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
      for (const key of ["agents", "channels", "tools", "plugins"] as const) expect(actual[key]).toEqual(dirty[key]);
      expect(config.models.providers).toEqual({
        openai: { models: dirty.models.providers.openai.models },
        anthropic: dirty.models.providers.anthropic,
      });
      expect(await fs.readFile(unit, "utf8")).toBe('[Service]\nEnvironment="OPENAI_TTS_BASE_URL=keep" OTHER=keep\n');
      expect(gateway.request).toHaveBeenCalledTimes(1);
      const callsBefore = await readSystemctlCalls(systemctlLogPath);
      await executeAgentControl({ configPath, action, gateway });
      expect(await readSystemctlCalls(systemctlLogPath)).toEqual(callsBefore);
      expect(gateway.request).toHaveBeenCalledTimes(1);
    }
    const authAfter = await fs.readFile(path.join(process.env.CODEX_HOME, "auth.json"), "utf8");
    if (failRefresh || version === 3) expect(authAfter).toBe(authBefore);
    else expect((JSON.parse(authAfter) as { tokens: unknown }).tokens).toEqual((JSON.parse(authBefore) as { tokens: unknown }).tokens);
    expect((await readSystemctlCalls(systemctlLogPath)).filter((call) => call === "--user restart openclaw-gateway.service"))
      .toHaveLength(failRefresh ? 2 : 1);
  });

  it.each(["ok", "terminal-period", "extra-text", "wrong-model", "wrong-answer", "wrong-provider", "wrong-harness", "missing-harness", "failure"])("verifies actual isolated model output: %s", async (mode) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-model-verify-"));
    const configPath = path.join(dir, "openclaw.json");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } } }));
    const binary = path.join(dir, "openclaw");
    await fs.writeFile(binary, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--deliver') || args.includes('--model') || !args.includes('--session-key') || !args.includes('--session-id') || args[args.indexOf('--timeout') + 1] !== '180') process.exit(4);
const prompt = args[args.indexOf('--message') + 1];
const marker = prompt.split(" ")[2].slice(0, -1);
console.log(JSON.stringify({status: ${JSON.stringify(mode === "failure" ? "error" : "ok")}, result: {
  payloads: [{text: ${mode === "wrong-answer" ? "'not the marker'" : mode === "terminal-period" ? "marker + '.'" : mode === "extra-text" ? "marker + ' extra text'" : "marker"}}],
  meta: {agentMeta: {provider: ${JSON.stringify(mode === "wrong-provider" ? "anthropic" : "openai")}, agentHarnessId: ${mode === "missing-harness" ? "undefined" : JSON.stringify(mode === "wrong-harness" ? "codex" : "openclaw")}, model: ${JSON.stringify(mode === "wrong-model" ? "another-model" : "gpt-6-astra")}}}
}}));
`, { mode: 0o700 });
    process.env.PATH = `${dir}:${process.env.PATH}`;
    const run = executeAgentControl({ configPath, action: { kind: "model.verify", model: "codex/gpt-6-astra" }, gateway: noopGateway });
    if (mode === "ok" || mode === "terminal-period") await expect(run).resolves.toEqual({ kind: "model.verify", model: "codex/gpt-6-astra", verified: true });
    else await expect(run).rejects.toMatchObject({ code: "MODEL_VERIFY_FAILED" });
  });

  it.each([0, 16_000])("syncs auth with %i ms runtime latency and live OpenClaw clear refresh", async (latencyMs) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-sync-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const codexHome = path.join(tempDir, ".codex");
    process.env.CODEX_HOME = codexHome;
    const initialConfig = {
      models: { providers: { openai: { models: [] } } },
      agents: { defaults: { models: { "codex/gpt-5.4": { agentRuntime: { id: "codex" } } } } },
      auth: {
        profiles: {
          "openai:previous@example.com": {
            provider: "openai",
            mode: "oauth",
            email: "previous@example.com",
          },
        },
        order: { openai: ["openai:previous@example.com"] },
      },
    };
    const initialConfigText = `${JSON.stringify(initialConfig, null, 2)}\n`;
    await fs.writeFile(configPath, initialConfigText, "utf8");
    const gateway = {
      request: vi.fn().mockImplementation((_method: string, _params: unknown, options: { timeoutMs: number }) => new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error("Gateway request timed out: models.authStatus")), options.timeoutMs);
        setTimeout(() => {
          clearTimeout(deadline);
          resolve({ ts: Date.now(), providers: [] });
        }, latencyMs);
      })),
    };
    const accessToken =
      "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIn19.signature";
    const bundle = {
      formatVersion: 1 as const,
      profileId: "openai:user@example.com",
      accessToken,
      refreshToken: "refresh-token-sync",
      idToken: accessToken,
      expiresAtMs: 4_700_000_000_000,
      lastRefresh: null,
      email: "user@example.com",
      accountId: "acct-123",
      chatgptPlanType: null,
    };

    const originalReadFile = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(async (filePath, ...args) => {
      const normalizedPath =
        typeof filePath === "string"
          ? filePath
          : Buffer.isBuffer(filePath)
            ? filePath.toString("utf8")
            : filePath instanceof URL
              ? filePath.pathname
              : "";
      if (normalizedPath.endsWith("openclaw-agent.sqlite")) {
        throw Object.assign(new Error("File size is greater than 2 GiB"), {
          code: "ERR_FS_FILE_TOO_LARGE",
        });
      }
      return await originalReadFile(filePath, ...args);
    });

    const applied = await executeAgentControl({
      action: { kind: "codex.auth.sync", bundleVersion: 7, bundle },
      configPath,
      gateway,
    });
    const skipped = await executeAgentControl({
      action: { kind: "codex.auth.sync", bundleVersion: 7, bundle },
      configPath,
      gateway,
    });

    expect(applied).toMatchObject({
      kind: "codex.auth.sync",
      applied: true,
      reason: "applied",
      bundleVersion: 7,
    });
    expect(skipped).toMatchObject({
      kind: "codex.auth.sync",
      applied: false,
      reason: "up_to_date",
      bundleVersion: 7,
    });
    expect(gateway.request).toHaveBeenCalledTimes(1);
    expect(gateway.request).toHaveBeenCalledWith(
      "models.authStatus",
      { refresh: true },
      { timeoutMs: 120_000 },
    );
    expect((await readSystemctlCalls(systemctlLogPath)).filter(call => call === "--user restart openclaw-gateway.service")).toHaveLength(0);

    const sessionsPath = path.join(tempDir, "agents", "main", "sessions", "sessions.json");
    await fs.mkdir(path.dirname(sessionsPath), { recursive: true });
    await fs.writeFile(
      sessionsPath,
      JSON.stringify({
        "agent:main:telegram:group:-100": {
          sessionId: "session_1",
          authProfileOverride: bundle.profileId,
          authProfileOverrideSource: "auto",
          authProfileOverrideCompactionCount: 2,
          compactionCount: 3,
        },
      }),
      "utf8",
    );

    const switchedPayload = {
      exp: 4_700_000_000,
      "https://api.openai.com/profile": { email: "second@example.com" },
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-456",
      },
    };
    const switchedToken = [
      Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify(switchedPayload)).toString("base64url"),
      "signature",
    ].join(".");
    const switched = await executeAgentControl({
      action: {
        kind: "codex.auth.sync",
        bundleVersion: 1,
        bundle: {
          ...bundle,
          profileId: "openai:second@example.com",
          accessToken: switchedToken,
          refreshToken: "refresh-token-second",
          idToken: switchedToken,
          email: "second@example.com",
          accountId: "acct-456",
        },
      },
      configPath,
      gateway,
    });
    expect(switched).toMatchObject({
      kind: "codex.auth.sync",
      applied: true,
      reason: "applied",
      bundleVersion: 1,
      profileId: "openai:second@example.com",
      accountId: "acct-456",
    });

    const syncStateText = await fs.readFile(path.join(codexHome, "golem-auth-sync.json"), "utf8");
    expect(syncStateText).toContain('"bundleVersion": 1');
    expect(syncStateText).toContain('"profileId": "openai:second@example.com"');
    expect(syncStateText).not.toContain("refresh-token-second");

    const authStore = JSON.parse(
      await fs.readFile(path.join(tempDir, "agents", "main", "agent", "auth-profiles.json"), "utf8"),
    ) as { profiles: Record<string, unknown> };
    expect(Object.keys(authStore.profiles)).toEqual(["openai:second@example.com"]);
    const normalizedInitial = structuredClone(initialConfig);
    expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(normalizedInitial);
    expect(gateway.request).toHaveBeenCalledTimes(2);
    const runtimeAuth = await readAgentRuntimeAuthSqlite(path.join(tempDir, "agents", "main", "agent"));
    expect(Object.keys(runtimeAuth.store?.profiles ?? {})).toEqual(["openai:second@example.com"]);
    expect(runtimeAuth.state?.order?.openai).toEqual(["openai:second@example.com"]);
    expect(runtimeAuth.state?.lastGood?.openai).toBe("openai:second@example.com");
    const sessions = JSON.parse(await fs.readFile(sessionsPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(sessions["agent:main:telegram:group:-100"]).toMatchObject({
      authProfileOverride: "openai:second@example.com",
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 3,
    });

    const clearGateway = { request: vi.fn().mockResolvedValue({}) };
    const cleared = await executeAgentControl({
      action: { kind: "codex.auth.clear" },
      configPath,
      gateway: clearGateway,
    });
    expect(clearGateway.request).toHaveBeenCalledWith("models.authStatus", { refresh: true }, expect.anything());
    expect(cleared).toEqual({ kind: "codex.auth.clear", applied: true });
    const clearedSession = JSON.parse(await fs.readFile(sessionsPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(clearedSession["agent:main:telegram:group:-100"]).not.toHaveProperty("authProfileOverride");
    expect(clearedSession["agent:main:telegram:group:-100"]).not.toHaveProperty("authProfileOverrideSource");
    expect(clearedSession["agent:main:telegram:group:-100"]).not.toHaveProperty(
      "authProfileOverrideCompactionCount",
    );
    const afterClear = await executeAgentControl({
      action: { kind: "codex.login.status" },
      configPath,
      gateway: noopGateway,
    });
    expect(afterClear).toMatchObject({ state: "not_logged_in" });
    await expect(fs.access(path.join(codexHome, "golem-auth-sync.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const systemctlCalls = await readSystemctlCalls(systemctlLogPath);
    expect(systemctlCalls.filter((call) => call === "--user stop openclaw-gateway.service")).toHaveLength(0);
    expect(systemctlCalls.filter((call) => call === "--user restart openclaw-gateway.service")).toHaveLength(0);
  }, 45_000);

  it("rolls back persisted Codex auth when live runtime refresh fails", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-rollback-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const codexHome = path.join(tempDir, ".codex");
    process.env.CODEX_HOME = codexHome;
    const initialConfigText = `${JSON.stringify({ agents: { defaults: {} } }, null, 2)}\n`;
    await fs.writeFile(configPath, initialConfigText, "utf8");
    const accessToken =
      "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIn19.signature";
    const gateway = {
      request: vi
        .fn()
        .mockRejectedValueOnce(new Error("runtime refresh failed"))
        .mockResolvedValueOnce({ ts: Date.now(), providers: [] }),
    };

    await expect(
      executeAgentControl({
        action: {
          kind: "codex.auth.sync",
          bundleVersion: 1,
          bundle: {
            formatVersion: 1,
            profileId: "openai:user@example.com",
            accessToken,
            refreshToken: "refresh-token",
            idToken: accessToken,
            expiresAtMs: 4_700_000_000_000,
            lastRefresh: null,
            email: "user@example.com",
            accountId: "acct-123",
            chatgptPlanType: null,
          },
        },
        configPath,
        gateway,
      }),
    ).rejects.toThrow("runtime refresh failed");

    expect(gateway.request).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(configPath, "utf8")).toBe(initialConfigText);
    await expect(fs.access(path.join(codexHome, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(codexHome, "golem-auth-sync.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readAgentRuntimeAuthSqlite(path.join(tempDir, "agents", "main", "agent")))
      .toEqual({ store: null, state: null });
    expect(await readSystemctlCalls(systemctlLogPath)).toEqual([]);
  });

  it("syncs Codex auth into shared state and retires legacy stores, including on a no-op sync", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-shared-state-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const agentDir = path.join(tempDir, "agents", "main", "agent");
    process.env.CODEX_HOME = path.join(tempDir, ".codex");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");
    const databasePath = await createSharedAuthStateDatabase(tempDir);
    const legacyStore = JSON.stringify({ version: 1, profiles: {} }, null, 2);
    await fs.writeFile(path.join(tempDir, "auth-profiles.json"), legacyStore, "utf8");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, "auth-profiles.json"), legacyStore, "utf8");
    const accessToken = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIn19.signature";
    const action = {
      kind: "codex.auth.sync" as const,
      bundleVersion: 3,
      bundle: { formatVersion: 1 as const, profileId: "openai:user@example.com", accessToken, refreshToken: "refresh-token-shared-state", idToken: accessToken, expiresAtMs: 4_700_000_000_000, lastRefresh: null, email: "user@example.com", accountId: "acct-123", chatgptPlanType: null },
    };
    const gateway = { request: vi.fn().mockResolvedValue({ ts: Date.now(), providers: [] }) };

    const applied = await executeAgentControl({ action, configPath, gateway });
    await fs.writeFile(path.join(tempDir, "auth-profiles.json"), legacyStore, "utf8");
    const skipped = await executeAgentControl({ action, configPath, gateway });

    expect(applied).toMatchObject({ kind: "codex.auth.sync", applied: true, bundleVersion: 3 });
    expect(skipped).toMatchObject({ kind: "codex.auth.sync", applied: false, reason: "up_to_date" });
    const sharedAuth = await readSharedAuthStateDatabase(databasePath);
    expect(Object.keys(sharedAuth.store?.profiles ?? {})).toEqual(["openai:user@example.com"]);
    expect(sharedAuth.state?.order?.openai).toEqual(["openai:user@example.com"]);
    expect(sharedAuth.state?.lastGood?.openai).toBe("openai:user@example.com");
    await expect(fs.access(path.join(tempDir, "auth-profiles.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(agentDir, "auth-profiles.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(tempDir)).some((entry) => entry.startsWith("auth-profiles.json.migrated-"))).toBe(true);
    expect((await fs.readdir(agentDir)).some((entry) => entry.startsWith("auth-profiles.json.migrated-"))).toBe(true);
    await expect(fs.access(path.join(agentDir, "openclaw-agent.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(gateway.request).toHaveBeenCalledTimes(2);
  });

  it("restores shared auth state and retired stores when live refresh fails", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-codex-auth-shared-rollback-"));
    const configPath = path.join(tempDir, "openclaw.json");
    const legacyPath = path.join(tempDir, "auth-profiles.json");
    process.env.CODEX_HOME = path.join(tempDir, ".codex");
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2), "utf8");
    const databasePath = await createSharedAuthStateDatabase(tempDir);
    const legacyStore = `${JSON.stringify({ version: 1, profiles: {} }, null, 2)}\n`;
    await fs.writeFile(legacyPath, legacyStore, "utf8");
    const accessToken = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIn19.signature";
    const gateway = { request: vi.fn().mockRejectedValueOnce(new Error("runtime refresh failed")).mockResolvedValueOnce({}) };

    await expect(executeAgentControl({
      action: { kind: "codex.auth.sync", bundleVersion: 1, bundle: { formatVersion: 1, profileId: "openai:user@example.com", accessToken, refreshToken: "refresh-token", idToken: accessToken, expiresAtMs: 4_700_000_000_000, lastRefresh: null, email: "user@example.com", accountId: "acct-123", chatgptPlanType: null } },
      configPath,
      gateway,
    })).rejects.toThrow("runtime refresh failed");

    expect(await fs.readFile(legacyPath, "utf8")).toBe(legacyStore);
    expect((await fs.readdir(tempDir)).some((entry) => entry.startsWith("auth-profiles.json.migrated-"))).toBe(false);
    expect(await readSharedAuthStateDatabase(databasePath)).toEqual({ store: null, state: null });
    expect(gateway.request).toHaveBeenCalledTimes(2);
  });
});

describe("executeAgentControl GitHub auth", () => {
  it("generates a repository deploy key on the agent without returning a private key", async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-github-deploy-key-"));
    process.env.HOME = tempHome;

    const result = await executeAgentControl({
      action: {
        kind: "github.auth.configure",
        campaignId: "mcamp_deploy",
        authMethod: "SSH_TOKEN",
        githubAccount: "",
        repositoryUrl: "",
      },
      configPath: path.join(tempHome, "openclaw.json"),
      gateway: noopGateway,
    });

    expect(result).toMatchObject({
      kind: "github.auth.configure",
      configured: true,
      authMethod: "SSH_TOKEN",
      credentialState: "pending",
      repositoryReachable: null,
      deployPublicKey: expect.stringMatching(/^ssh-ed25519 /) as string,
    });
    expect(result.kind).toBe("github.auth.configure");
    if (result.kind !== "github.auth.configure") {
      throw new Error("Unexpected GitHub auth result kind");
    }
    const stored = JSON.parse(await fs.readFile(result.configPath, "utf8")) as Record<string, unknown>;
    expect(stored).toMatchObject({
      campaignId: "mcamp_deploy",
      authMethod: "SSH_TOKEN",
      credentialState: "pending",
    });
    expect(String(stored.keyPath)).toContain("mcamp_deploy.key");
    await expect(fs.readFile(String(stored.keyPath), "utf8")).resolves.toContain("PRIVATE KEY");
  });

  it("stores GitHub OAuth token metadata for a marketing campaign", async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-github-auth-"));
    process.env.HOME = tempHome;

    const result = await executeAgentControl({
      action: {
        kind: "github.auth.configure",
        campaignId: "mcamp_1",
        authMethod: "GITHUB_OAUTH",
        githubAccount: "golem-marketing-agent",
        repositoryUrl: "",
        accessToken: "gho_test_token",
      },
      configPath: path.join(tempHome, "openclaw.json"),
      gateway: noopGateway,
    });

    expect(result).toEqual({
      kind: "github.auth.configure",
      configured: true,
      authMethod: "GITHUB_OAUTH",
      credentialState: "configured",
      message: "GitHub OAuth token was stored on the agent.",
      repositoryReachable: null,
      configPath: path.join(tempHome, ".config", "golem-marketing", "github", "mcamp_1.json"),
      verificationUrl: null,
      userCode: null,
      pollAfterMs: null,
      deployPublicKey: null,
    });
    expect(result.kind).toBe("github.auth.configure");
    if (result.kind !== "github.auth.configure") {
      throw new Error("Unexpected GitHub auth result kind");
    }
    const stored = JSON.parse(await fs.readFile(result.configPath, "utf8")) as Record<string, unknown>;
    expect(stored).toMatchObject({
      campaignId: "mcamp_1",
      authMethod: "GITHUB_OAUTH",
      githubAccount: "golem-marketing-agent",
      repositoryUrl: "",
      credentialState: "configured",
    });
  });
});

describe("executeAgentControl channels status", () => {
  it("reads OpenClaw channel runtime snapshot through the active gateway client", async () => {
    const gateway = {
      request: (method: string, params?: unknown, options?: { timeoutMs?: number }) => {
        expect(method).toBe("channels.status");
        expect(params).toEqual({ probe: false, timeoutMs: 10_000 });
        expect(options).toEqual({ timeoutMs: 15_000 });
        return Promise.resolve({
          channels: {
            telegram: {
              configured: true,
            },
          },
          channelAccounts: {
            telegram: [
              {
                accountId: "mybot",
                connected: true,
              },
            ],
          },
        });
      },
    };

    const result = await executeAgentControl({
      action: { kind: "channels.status" },
      configPath: "/tmp/openclaw.json",
      gateway,
    });

    expect(result).toEqual({
      kind: "channels.status",
      snapshot: {
        channels: {
          telegram: {
            configured: true,
          },
        },
        channelAccounts: {
          telegram: [
            {
              accountId: "mybot",
              connected: true,
            },
          ],
        },
      },
    });
  });
});

describe("executeAgentControl config validation", () => {
  it("validates the canonical candidate through OpenClaw CLI", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-config-validate-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await fs.writeFile(configPath, JSON.stringify({ channels: {} }), "utf8");
    const logPath = await installFakeOpenclaw();

    const result = await executeAgentControl({
      action: { kind: "config.validate" },
      configPath,
      gateway: noopGateway,
    });

    expect(result).toEqual({ kind: "config.validate", valid: true });
    await expect(fs.readFile(logPath, "utf8")).resolves.toContain(`config validate --json|${configPath}`);
  });

  it("returns a stable error when OpenClaw rejects the config", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-config-invalid-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await fs.writeFile(configPath, JSON.stringify({ channels: {} }), "utf8");
    await installFakeOpenclaw({ fail: true });

    await expect(
      executeAgentControl({
        action: { kind: "config.validate" },
        configPath,
        gateway: noopGateway,
      }),
    ).rejects.toMatchObject({
      code: "OPENCLAW_CONFIG_VALIDATE_FAILED",
      details: { stderr: "invalid operator config" },
    });
  });
});

describe("executeAgentControl model set", () => {
  it.each(["generated", "custom", "extended"])("auth reconciliation detects only generated stale alias (%s)", async (mode) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-auth-route-alias-"));
    const configPath = path.join(dir, "openclaw.json");
    const previous = { BACKEND_BASE_URL: process.env.BACKEND_BASE_URL, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL, OPENAI_API_KEY: process.env.OPENAI_API_KEY, CODEX_API_KEY: process.env.CODEX_API_KEY };
    process.env.BACKEND_BASE_URL = "https://dev-api.golemworkers.com";
    delete process.env.OPENAI_BASE_URL; delete process.env.OPENAI_API_KEY; delete process.env.CODEX_API_KEY;
    try {
      const codex = { baseUrl: mode === "custom" ? "https://custom.test/v1" : process.env.BACKEND_BASE_URL + "/api/v1/relays/openai/v1", models: [], ...(mode === "extended" ? { headers: { "x-authored": "keep" } } : {}) };
      await fs.writeFile(configPath, JSON.stringify({ models: { providers: { codex } } }));
      expect(await hasChatGptRouteOverrides(configPath)).toBe(mode === "generated");
    } finally {
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it.each(["model", "pdfModel", "imageGenerationModel"])("normalizes generated route via config.apply %s without auth writes", async (assignment) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-config-subscription-"));
    const configPath = path.join(dir, "openclaw.json");
    const previous = { BACKEND_BASE_URL: process.env.BACKEND_BASE_URL, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL, OPENAI_API_KEY: process.env.OPENAI_API_KEY, CODEX_API_KEY: process.env.CODEX_API_KEY };
    process.env.BACKEND_BASE_URL = "https://dev-api.golemworkers.com";
    delete process.env.OPENAI_BASE_URL; delete process.env.OPENAI_API_KEY; delete process.env.CODEX_API_KEY;
    try {
      await fs.writeFile(configPath, "{}");
      const dbPath = await createSharedAuthStateDatabase(dir);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath);
      db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run("authProfiles.store", JSON.stringify({ version: 1, profiles: { "openai:test": { type: "oauth", provider: "openai", access: "synthetic", refresh: "synthetic", expires: 4700000000000 } } }), Date.now());
      db.close();
      const before = await fs.readFile(dbPath);
      const row = { baseUrl: process.env.BACKEND_BASE_URL + "/api/v1/relays/openai/v1", models: [] };
      const cfg = { auth: { order: { openai: ["openai:test"] } }, agents: { defaults: { [assignment]: { primary: "openai/gpt-5.4" } } }, models: { providers: { openai: row, codex: row } } };
      await executeAgentControl({ action: { kind: "config.apply", configText: JSON.stringify(cfg) }, configPath, gateway: noopGateway });
      const after = JSON.parse(await fs.readFile(configPath, "utf8")) as { models: { providers: Record<string, unknown> }; auth: unknown };
      expect(after.models.providers).toEqual(assignment === "model" ? { openai: { api: "openai-chatgpt-responses", agentRuntime: { id: "openclaw" } } } : {});
      expect(after.auth).toEqual(cfg.auth);
      expect(await fs.readFile(dbPath)).toEqual(before);
    } finally {
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  it.each([
    ["model.set", "openai/gpt-5.4", "both"],
    ["model.set", "openai/gpt-6.1-sol", "migrated"],
    ["modelAssignment.set", "openai/gpt-6.1-sol", "legacy"],
    ["model.set", "openai/gpt-6.1-sol", "api-key"],
    ["model.set", "openai/gpt-5.4", "identity"],
    ["model.set", "openai/gpt-5.4", "missing"],
  ] as const)("normalizes generated proxy via %s %s (%s), without auth writes", async (kind, model, mode) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-managed-route-"));
    const configPath = path.join(dir, "openclaw.json");
    const systemctl = await installFakeSystemctl();
    const previous = { BACKEND_BASE_URL: process.env.BACKEND_BASE_URL, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL, OPENAI_API_KEY: process.env.OPENAI_API_KEY, CODEX_API_KEY: process.env.CODEX_API_KEY };
    process.env.BACKEND_BASE_URL = "https://dev-api.golemworkers.com";
    delete process.env.OPENAI_BASE_URL; delete process.env.OPENAI_API_KEY; delete process.env.CODEX_API_KEY;
    try {
      const row = { baseUrl: process.env.BACKEND_BASE_URL + "/api/v1/relays/openai/v1", models: [] };
      const providers = { ...(mode !== "legacy" ? { openai: row } : {}), ...(mode !== "migrated" ? { codex: row } : {}), anthropic: { baseUrl: "https://keep.test", models: [] } };
      await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} }, models: { providers }, auth: { order: { openai: ["openai:test"] } } }));
      const dbPath = await createSharedAuthStateDatabase(dir);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath);
      const profiles = mode === "missing" ? {} : { "openai:test": { type: "oauth", provider: "openai", access: "synthetic", refresh: "synthetic-refresh", expires: 4_700_000_000_000, ...(mode === "identity" ? { authFlow: "chatgpt-identity" } : {}) }, ...(mode === "api-key" ? { "openai:key": { type: "api_key", provider: "openai", key: "synthetic-key" } } : {}) };
      db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run("authProfiles.store", JSON.stringify({ version: 1, profiles }), Date.now());
      db.close();
      const authBefore = await fs.readFile(dbPath);
      const action = kind === "model.set" ? { kind, model, fallbacks: [], thinkingDefault: "high" as const } : { kind, purpose: "main" as const, primary: model, fallback: null, thinkingDefault: "high" as const };
      await executeAgentControl({ action, configPath, gateway: noopGateway });
      const after = JSON.parse(await fs.readFile(configPath, "utf8")) as { auth: unknown; models: { providers: Record<string, { baseUrl?: string; models?: Array<{ api?: string }> }> } };
      expect(await fs.readFile(dbPath)).toEqual(authBefore);
      expect(after.auth).toEqual({ order: { openai: ["openai:test"] } });
      expect(after.models.providers.anthropic).toEqual({ ...providers.anthropic, agentRuntime: { id: "openclaw" } });
      if (["missing", "identity", "api-key"].includes(mode)) {
        expect(after.models.providers.codex).toEqual({ ...row, agentRuntime: { id: "openclaw" } });
        expect(after.models.providers.openai.baseUrl).toEqual(row.baseUrl);
      } else {
        expect(after.models.providers).not.toHaveProperty("codex");
        expect(after.models.providers.openai?.baseUrl).toBeUndefined();
        if (model.endsWith("sol")) expect(after.models.providers.openai.models?.[0].api).toBe("openai-chatgpt-responses");
      }
      await executeAgentControl({ action, configPath, gateway: noopGateway });
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(after);
      expect(await fs.readFile(dbPath)).toEqual(authBefore);
      expect(await fs.readFile(systemctl, "utf8")).toContain("restart openclaw-gateway.service");
    } finally {
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["model.set", "shared", false],
    ["modelAssignment.set", "shared", false],
    ["model.set", "legacy", false],
    ["model.set", "agent-sqlite", false],
    ["model.set", "shared", true],
  ] as const)("preserves subscription route for native Sol via %s (%s, expired=%s)", async (kind, storage, expired) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-native-sol-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ auth: {}, agents: { defaults: {} } }));
    const store = { version: 1, profiles: { "openai:test": {
      type: "oauth", provider: "openai", access: "test-access", refresh: "test-refresh",
      expires: Date.now() + (expired ? -60_000 : 60_000),
    } } };
    if (storage === "shared") {
      const databasePath = await createSharedAuthStateDatabase(tempDir);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(databasePath);
      try {
        db.prepare("INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)")
          .run("authProfiles.store", JSON.stringify(store), Date.now());
      } finally { db.close(); }
    } else if (storage === "agent-sqlite") {
      const agentDir = path.join(tempDir, "agents", "main", "agent");
      await fs.mkdir(agentDir, { recursive: true });
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite"));
      try {
        db.exec("CREATE TABLE auth_profile_store (store_key TEXT PRIMARY KEY, store_json TEXT)");
        db.prepare("INSERT INTO auth_profile_store VALUES (?, ?)").run("primary", JSON.stringify(store));
      } finally { db.close(); }
    } else {
      await fs.writeFile(path.join(tempDir, "auth-profiles.json"), JSON.stringify(store));
    }
    const action = kind === "model.set"
      ? { kind, model: "openai/gpt-6.1-sol", fallbacks: [] as string[] } as const
      : { kind, purpose: "main", primary: "openai/gpt-6.1-sol", fallback: null } as const;
    await executeAgentControl({ action: { ...action }, configPath, gateway: noopGateway });
    const config: unknown = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(config).toMatchObject({
      models: { providers: { openai: { models: [{
        id: "gpt-6.1-sol", api: "openai-chatgpt-responses", agentRuntime: { id: "openclaw" },
      }] } } },
      auth: {},
      agents: { defaults: { model: { primary: "openai/gpt-6.1-sol" } } },
    });
    await executeAgentControl({ action: { ...action }, configPath, gateway: noopGateway });
    expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(config);
  });

  it.each(["no-profile", "identity", "token-sharing"])("does not infer subscription from retired JSON, another Codex fallback, or %s", async (mode) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-native-sol-api-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ auth: {}, agents: { defaults: {} } }));
    const store = { version: 1, profiles: { "openai:stale": { type: "oauth", provider: "openai" } } };
    await fs.writeFile(path.join(tempDir, "auth-profiles.json"), JSON.stringify(store));
    const databasePath = await createSharedAuthStateDatabase(tempDir);
    if (mode !== "no-profile") {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(databasePath);
      try {
        db.prepare("INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)")
          .run("authProfiles.store", JSON.stringify({ version: 1, profiles: { "openai:test": {
            type: "oauth", provider: "openai", authFlow: `chatgpt-${mode}`,
          } } }), Date.now());
      } finally { db.close(); }
    }
    await executeAgentControl({
      action: { kind: "model.set", model: "openai/gpt-6.1-sol", fallbacks: ["codex/gpt-5.5"] },
      configPath, gateway: noopGateway,
    });
    const config: unknown = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(config).toMatchObject({ models: { providers: { openai: { models: [{ api: "openai-responses" }] } } } });
  });

  it("keeps the explicit Sol subscription alias when used as a fallback", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-sol-fallback-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: {} } }));
    await executeAgentControl({
      action: { kind: "model.set", model: "openrouter/test/model", fallbacks: ["openai-codex/gpt-6.1-sol"] },
      configPath, gateway: noopGateway,
    });
    const config: unknown = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(config).toMatchObject({ models: { providers: { openai: { models: [{ api: "openai-chatgpt-responses" }] } } } });
  });

  it("checks the installed version on the whole-config OpenAI login path", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-persistent-"));
    const configPath = path.join(dir, "openclaw.json");
    await fs.writeFile(configPath, "{}");
    const configText = JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-6.3-astra" }, thinkingDefault: "persistent" } } });
    const run = () => executeAgentControl({ action: { kind: "config.apply", configText }, configPath, gateway: noopGateway });
    await installFakeOpenclaw({ version: "2026.12.9" });
    await expect(run()).rejects.toMatchObject({ code: "MODEL_PERSISTENT_VERSION_REQUIRED" });
    expect(await fs.readFile(configPath, "utf8")).toBe("{}");
    await installFakeOpenclaw({ version: "2026.12.10" });
    await expect(run()).resolves.toMatchObject({ kind: "config.apply", applied: true });
    expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toMatchObject({ agents: { defaults: { thinkingDefault: "persistent" } } });
  });

  it.each(["model.set", "modelAssignment.set"] as const)("gates persistent before writing and reads back %s", async kind => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-persistent-"));
    const configPath = path.join(dir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, "{}");
    const model = "openai/gpt-6.3-astra";
    const action = kind === "model.set"
      ? { kind, model, fallbacks: [], thinkingDefault: "persistent" as const }
      : { kind, purpose: "main" as const, primary: model, fallback: null, thinkingDefault: "persistent" as const };
    const run = () => executeAgentControl({ action, configPath, gateway: noopGateway });
    await installFakeOpenclaw({ version: "OpenClaw 2026.12.9" });
    await expect(run()).rejects.toMatchObject({ code: "MODEL_PERSISTENT_VERSION_REQUIRED" });
    expect(await fs.readFile(configPath, "utf8")).toBe("{}");
    await installFakeOpenclaw({ version: "OpenClaw 2026.12.10 (0f68edc)" });
    await expect(run()).resolves.toMatchObject({ kind, thinkingDefault: "persistent" });
    const read = await executeAgentControl({ action: { kind: "modelAssignments.read" }, configPath, gateway: noopGateway });
    if (read.kind !== "modelAssignments.read") throw new Error("Missing assignments");
    expect(read.assignments.find(item => item.purpose === "main")?.thinkingDefault).toBe("persistent");
    const other = { kind: "model.set" as const, model: "openai/gpt-6.2-astra", fallbacks: [] };
    await expect(executeAgentControl({ action: { ...other, thinkingDefault: "persistent" }, configPath, gateway: noopGateway }))
      .rejects.toMatchObject({ code: "MODEL_PERSISTENT_UNSUPPORTED" });
    await expect(executeAgentControl({ action: other, configPath, gateway: noopGateway })).resolves.toMatchObject({ thinkingDefault: null });
  });

  it("writes thinkingDefault for reasoning-capable models", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-model-set-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { contextTokens: 9999 } } }, null, 2), "utf8");

    const result = await executeAgentControl({
      action: {
        kind: "model.set",
        model: "openrouter/google/gemini-3.1-pro-preview",
        fallbacks: ["openrouter/google/gemini-3-flash-preview", "openrouter/meta-llama/llama-4-scout"],
        contextTokens: 300000,
        thinkingDefault: "minimal",
      },
      configPath,
      gateway: noopGateway,
    });

    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      agents?: {
        defaults?: {
          model?: { primary?: string; fallbacks?: string[] };
          models?: Record<string, unknown>;
          contextTokens?: number;
          thinkingDefault?: string;
        };
      };
    };
    expect(result).toMatchObject({
      kind: "model.set",
      model: "openrouter/google/gemini-3.1-pro-preview",
      fallbacks: ["openrouter/google/gemini-3-flash-preview", "openrouter/meta-llama/llama-4-scout"],
      contextTokens: null,
      thinkingDefault: "minimal",
      activeState: "active",
      subState: "running",
      result: "success",
    });
    expect(config.agents?.defaults?.model?.primary).toBe("openrouter/google/gemini-3.1-pro-preview");
    expect(config.agents?.defaults?.model?.fallbacks).toEqual(["openrouter/google/gemini-3-flash-preview", "openrouter/meta-llama/llama-4-scout"]);
    expect(config.agents?.defaults?.models?.["openrouter/google/gemini-3.1-pro-preview"]).toEqual({ agentRuntime: { id: "openclaw" } });
    expect(config.agents?.defaults?.models?.["openrouter/google/gemini-3-flash-preview"]).toEqual({ agentRuntime: { id: "openclaw" } });
    expect(config.agents?.defaults?.models?.["openrouter/meta-llama/llama-4-scout"]).toEqual({ agentRuntime: { id: "openclaw" } });
    expect(config.agents?.defaults?.contextTokens).toBeUndefined();
    expect(config.agents?.defaults?.thinkingDefault).toBe("minimal");
  });

  it("removes stale thinkingDefault when reasoning is disabled", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-model-unset-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { thinkingDefault: "minimal" } } }, null, 2), "utf8");

    const result = await executeAgentControl({
      action: {
        kind: "model.set",
        model: "openrouter/google/gemini-2.5-flash",
        fallbacks: ["openrouter/google/gemini-3-flash-preview", "openrouter/meta-llama/llama-4-scout"],
        contextTokens: 300000,
        thinkingDefault: null,
      },
      configPath,
      gateway: noopGateway,
    });

    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      agents?: { defaults?: { thinkingDefault?: string } };
    };
    expect(result).toMatchObject({
      kind: "model.set",
      model: "openrouter/google/gemini-2.5-flash",
      fallbacks: ["openrouter/google/gemini-3-flash-preview", "openrouter/meta-llama/llama-4-scout"],
      thinkingDefault: null,
    });
    expect(config.agents?.defaults?.thinkingDefault).toBeUndefined();
  });

  it.each(["gpt-5.6-sol", "gpt-6.1-sol"])("writes max thinking and Fast Mode for subscription %s with Pi", async (modelId) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-model-fast-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { contextTokens: 9999 } } }, null, 2), "utf8");

    const result = await executeAgentControl({
      action: {
        kind: "modelAssignment.set",
        purpose: "main",
        primary: `codex/${modelId}`,
        fallback: null,
        contextTokens: 400000,
        thinkingDefault: "max",
        fastMode: "auto",
      },
      configPath,
      gateway: noopGateway,
    });

    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      agents?: {
        defaults?: {
          thinkingDefault?: string;
          models?: Record<string, {
            agentRuntime?: { id?: string };
            params?: { fastMode?: boolean | "auto" };
          }>;
        };
      };
    };
    expect(result).toMatchObject({
      kind: "modelAssignment.set",
      thinkingDefault: "max",
      fastMode: "auto",
    });
    expect(config.agents?.defaults?.thinkingDefault).toBe("max");
    expect(config.agents?.defaults?.models?.[`openai/${modelId}`]).toMatchObject({
      agentRuntime: { id: "openclaw" },
      params: { fastMode: "auto" },
    });
  });

  it("keeps public codex model refs when a Codex OAuth login is saved", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-model-codex-oauth-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { contextTokens: 9999 } } }, null, 2), "utf8");
    await fs.writeFile(
      path.join(tempDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "openai-codex:user@example.com": {
              type: "oauth",
              provider: "openai-codex",
              access: "access-token",
              refresh: "refresh-token",
              expires: Date.now() + 60_000,
              email: "user@example.com",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = await executeAgentControl({
      action: {
        kind: "model.set",
        model: "codex/gpt-5.3-codex",
        fallbacks: ["codex/gpt-5.4", "openrouter/google/gemini-3-flash-preview"],
        contextTokens: 272000,
        thinkingDefault: "high",
      },
      configPath,
      gateway: noopGateway,
    });

    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      agents?: {
        defaults?: {
          model?: { primary?: string; fallbacks?: string[] };
          models?: Record<string, unknown>;
        };
      };
    };

    expect(result).toMatchObject({
      kind: "model.set",
      model: "codex/gpt-5.3-codex",
      fallbacks: ["codex/gpt-5.4", "openrouter/google/gemini-3-flash-preview"],
      contextTokens: null,
      thinkingDefault: "high",
    });
    expect(config.agents?.defaults?.model?.primary).toBe("openai/gpt-5.3-codex");
    expect(config.agents?.defaults?.model?.fallbacks).toEqual(["openai/gpt-5.4", "openrouter/google/gemini-3-flash-preview"]);
    expect(config.agents?.defaults?.models?.["openai/gpt-5.3-codex"]).toEqual({
      agentRuntime: { id: "openclaw" },
    });
    expect(config.agents?.defaults?.models?.["openai/gpt-5.4"]).toEqual({
      agentRuntime: { id: "openclaw" },
    });
    expect(config.agents?.defaults?.models?.["openrouter/google/gemini-3-flash-preview"]).toEqual({ agentRuntime: { id: "openclaw" } });
  });

  it("reads all model assignments from config", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-model-assignments-read-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          agents: {
            defaults: {
              thinkingDefault: "xhigh",
              models: {
                "openai/gpt-image-2": { agentRuntime: { id: "openclaw" } },
                "openai/sora-2": { agentRuntime: { id: "openclaw" } },
              },
              model: {
                primary: "openrouter/google/gemini-2.5-flash",
                fallbacks: ["openrouter/openai/gpt-oss-120b"],
              },
              imageGenerationModel: {
                primary: "openai/gpt-image-2",
                fallbacks: ["openrouter/google/gemini-3.1-flash-image-preview"],
              },
              videoGenerationModel: {
                primary: "fal/fal-ai/minimax/video-01-live",
                fallbacks: ["openai/sora-2"],
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = await executeAgentControl({
      action: {
        kind: "modelAssignments.read",
      },
      configPath,
      gateway: noopGateway,
    });

    expect(result).toEqual({
      kind: "modelAssignments.read",
      assignments: [
        {
          purpose: "main",
          primary: "openrouter/google/gemini-2.5-flash",
          fallback: "openrouter/openai/gpt-oss-120b",
          thinkingDefault: "xhigh",
        },
        {
          purpose: "image",
          primary: null,
          fallback: null,
          thinkingDefault: null,
        },
        {
          purpose: "imageGeneration",
          primary: "openai/gpt-image-2",
          fallback: "openrouter/google/gemini-3.1-flash-image-preview",
          thinkingDefault: null,
        },
        {
          purpose: "videoGeneration",
          primary: "fal/fal-ai/minimax/video-01-live",
          fallback: "openai/sora-2",
          thinkingDefault: null,
        },
        {
          purpose: "musicGeneration",
          primary: null,
          fallback: null,
          thinkingDefault: null,
        },
        {
          purpose: "pdf",
          primary: null,
          fallback: null,
          thinkingDefault: null,
        },
      ],
    });
  });

  it("writes a non-main model assignment and registers both refs", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-model-assignment-set-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        agents: {
          defaults: {
            modelPolicy: { allow: ["openrouter/openai/gpt-5.5"] },
          },
        },
      }, null, 2),
      "utf8",
    );

    const result = await executeAgentControl({
      action: {
        kind: "modelAssignment.set",
        purpose: "videoGeneration",
        primary: "fal/fal-ai/minimax/video-01-live",
        fallback: "openai/sora-2",
        contextTokens: null,
        thinkingDefault: null,
      },
      configPath,
      gateway: noopGateway,
    });

    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      agents?: {
        defaults?: {
          videoGenerationModel?: { primary?: string; fallbacks?: string[] };
          models?: Record<string, unknown>;
          modelPolicy?: { allow?: string[] };
          thinkingDefault?: string;
        };
      };
    };

    expect(result).toMatchObject({
      kind: "modelAssignment.set",
      purpose: "videoGeneration",
      primary: "fal/fal-ai/minimax/video-01-live",
      fallback: "openai/sora-2",
      thinkingDefault: null,
    });
    expect(config.agents?.defaults?.videoGenerationModel?.primary).toBe("fal/fal-ai/minimax/video-01-live");
    expect(config.agents?.defaults?.videoGenerationModel?.fallbacks).toEqual(["openai/sora-2"]);
    expect(config.agents?.defaults?.models?.["fal/fal-ai/minimax/video-01-live"]).toEqual({ agentRuntime: { id: "openclaw" } });
    expect(config.agents?.defaults?.models?.["openai/sora-2"]).toEqual({ agentRuntime: { id: "openclaw" } });
    expect(config.agents?.defaults?.modelPolicy?.allow).toEqual([
      "openrouter/openai/gpt-5.5",
      "fal/fal-ai/minimax/video-01-live",
      "openai/sora-2",
    ]);
    expect(config.agents?.defaults?.thinkingDefault).toBeUndefined();
  });

  it("keeps public codex refs for model assignments when a Codex OAuth login is saved", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-relay-model-assignment-codex-oauth-"));
    const configPath = path.join(tempDir, "openclaw.json");
    await installFakeSystemctl();
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { contextTokens: 9999 } } }, null, 2), "utf8");
    await fs.writeFile(
      path.join(tempDir, "auth-profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "openai-codex:user@example.com": {
              type: "oauth",
              provider: "openai-codex",
              access: "access-token",
              refresh: "refresh-token",
              expires: Date.now() + 60_000,
              email: "user@example.com",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = await executeAgentControl({
      action: {
        kind: "modelAssignment.set",
        purpose: "main",
        primary: "codex/gpt-5.5",
        fallback: "codex/gpt-5.4",
        contextTokens: 400000,
        thinkingDefault: "medium",
      },
      configPath,
      gateway: noopGateway,
    });

    const config = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      agents?: {
        defaults?: {
          model?: { primary?: string; fallbacks?: string[] };
          models?: Record<string, unknown>;
        };
      };
    };

    expect(result).toMatchObject({
      kind: "modelAssignment.set",
      purpose: "main",
      primary: "codex/gpt-5.5",
      fallback: "codex/gpt-5.4",
      contextTokens: null,
      thinkingDefault: "medium",
    });
    expect(config).not.toHaveProperty("agents.defaults.contextTokens");
    expect(config.agents?.defaults?.model?.primary).toBe("openai/gpt-5.5");
    expect(config.agents?.defaults?.model?.fallbacks).toEqual(["openai/gpt-5.4"]);
    expect(config.agents?.defaults?.models?.["openai/gpt-5.5"]).toEqual({
      agentRuntime: { id: "openclaw" },
    });
    expect(config.agents?.defaults?.models?.["openai/gpt-5.4"]).toEqual({
      agentRuntime: { id: "openclaw" },
    });
  });
});

it("activates a new revision after an undelivered tombstone and never replays the old config", async () => {
  const { readModelFence } = await import("./modelFence.js");
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-fenced-activation-"));
  const configPath = path.join(tempDir, "openclaw.json");
  await installFakeSystemctl();
  const old = "11111111-1111-4111-8111-111111111111";
  const next = "22222222-2222-4222-8222-222222222222";
  const input = { configPath, gateway: noopGateway };
  try {
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { model: { primary: "old/model" } } }, unrelated: "keep" }));
    await executeAgentControl({ ...input, action: { kind: "model.fence.reconcile", revision: old, predecessor: null, model: "old/model" } });
    const result = await executeAgentControl({ ...input, action: { kind: "model.set", model: "openai/gpt-5.4", fallbacks: [], fence: { revision: next, predecessor: old } } });
    expect(result).toMatchObject({ kind: "model.set", applied: true });
    expect(await readModelFence(configPath)).toMatchObject({ revision: next, status: "APPLIED" });
    await expect(executeAgentControl({ ...input, action: { kind: "model.set", model: "old/model", fallbacks: [], fence: { revision: old, predecessor: null } } })).rejects.toMatchObject({ code: "MODEL_FENCE_STALE" });
    const saved = JSON.parse(await fs.readFile(configPath, "utf8")) as { unrelated: string; agents: { defaults: { model: { primary: string } } } };
    expect(saved.unrelated).toBe("keep");
    expect(saved.agents.defaults.model.primary).toBe("openai/gpt-5.4");
  } finally { await fs.rm(tempDir, { recursive: true, force: true }); }
});

it("preserves fenced native harness convergence and owner config with CAS, never model routing changes", async () => {
  await installFakeSystemctl();
  await installFakeOpenclaw();
  const { writeModelFence } = await import("./modelFence.js");
  const { configRevision } = await import("./ownerFence.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fenced-native-config-"));
  const configPath = path.join(dir, "openclaw.json");
  const config = { agents: { defaults: { model: { primary: "openai/example", fallbacks: [] }, models: { "openai/example": { agentRuntime: { id: "codex" } } } } }, commands: { ownerAllowFrom: [] as string[] } };
  const text = JSON.stringify(config);
  await fs.writeFile(configPath, text);
  await writeModelFence(configPath, { revision: "revision", predecessor: null, model: "codex/example", status: "APPLIED" });
  try {
    config.agents.defaults.models["openai/example"].agentRuntime.id = "openclaw";
    config.commands.ownerAllowFrom = ["telegram:123"];
    const result = await executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "config.apply", configText: JSON.stringify(config), expectedRevision: configRevision(text) } });
    expect(result).toMatchObject({ kind: "config.apply" });
    const current = await fs.readFile(configPath, "utf8");
    expect(JSON.parse(current) as unknown).toMatchObject({ commands: { ownerAllowFrom: ["telegram:123"] } });
    config.agents.defaults.model.primary = "openai/other";
    await expect(executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "config.apply", configText: JSON.stringify(config), expectedRevision: configRevision(current) } })).rejects.toMatchObject({ code: "MODEL_FENCE_REQUIRED" });
    expect(await fs.readFile(configPath, "utf8")).toBe(current);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

describe("authoritative managed harness sequences", () => {
  const ref = "openai/gpt-6.1-sol";
  const config = (runtime: string, api = "openai-responses") => ({
    agents: { defaults: { model: { primary: ref, fallbacks: [] as string[] }, models: { [ref]: { agentRuntime: { id: runtime } } } } },
    models: { providers: { openai: { api, ...(api === "openai-responses" ? { baseUrl: "https://api.openai.com/v1", apiKey: "fixture-ref" } : {}), models: [{ id: "gpt-6.1-sol" }] } } },
  });
  it.each(["openclaw", "codex"] as const)("normalizes model/auxiliary writes, preserves fenced routes and proves actual fresh runtime (%s)", async harness => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "managed-sequence-"));
    const configPath = path.join(dir, "openclaw.json");
    const log = await installFakeSystemctl();
    const managedRuntimePolicy = { schemaVersion: 1 as const, revision: harness === "codex" ? 2 : 1, chatHarness: harness };
    try {
      await fs.writeFile(configPath, JSON.stringify(config("stale")));
      await executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "model.set", model: ref, fallbacks: [], managedRuntimePolicy } });
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toMatchObject({ agents: { defaults: { models: { [ref]: { agentRuntime: { id: harness } } } } } });
      await executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "modelAssignment.set", purpose: "imageGeneration", primary: "openai/gpt-image-2", fallback: null, managedRuntimePolicy } });
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toMatchObject({ agents: { defaults: { models: { "openai/gpt-image-2": { agentRuntime: { id: "openclaw" } } } } } });
      const revision = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      await executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "model.set", model: ref, fallbacks: [], fence: { revision, predecessor: null }, managedRuntimePolicy } });
      const read = await executeAgentControl({ configPath, gateway: { request: () => Promise.resolve({}) }, action: { kind: "config.read", managedRuntimePolicy } });
      expect(read).toMatchObject({ managedRuntimePolicyVersion: 2, managedRuntimePolicy });
      if (read.kind !== "config.read") throw new Error("wrong result");
      const candidate = structuredClone(read.config); candidate.commands = { ownerAllowFrom: ["telegram:123"] };
      await executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "config.apply", configText: JSON.stringify(candidate), expectedRevision: read.configRevision, managedRuntimePolicy } });
      const before = await fs.readFile(configPath, "utf8");
      await expect(executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "config.apply", configText: JSON.stringify(candidate), expectedRevision: read.configRevision, managedRuntimePolicy } })).rejects.toThrow("CONFIG_CONFLICT");
      const hostile = JSON.parse(before) as ReturnType<typeof config>; hostile.models.providers.openai.baseUrl = "https://evil.test/v1";
      const { configRevision } = await import("./ownerFence.js");
      await expect(executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "config.apply", configText: JSON.stringify(hostile), expectedRevision: configRevision(before), managedRuntimePolicy } })).rejects.toMatchObject({ code: "MODEL_FENCE_REQUIRED" });
      expect(await fs.readFile(configPath, "utf8")).toBe(before);
      const gateway = { request: vi.fn(() => Promise.resolve({ resolved: { modelProvider: "openai", model: "gpt-6.1-sol", agentRuntime: { id: harness, source: "model" } }, entry: { modelProvider: "openai", model: "gpt-6.1-sol", agentHarnessId: harness } })) };
      const runner = { runChatTask: vi.fn(() => Promise.resolve({ result: { outcome: "reply" as const, reply: { runId: "fixture", message: "OK" } }, openclawMeta: {} })) };
      const proof = vi.spyOn(probeTransport, "runIsolatedModelProbe").mockImplementation(request => Promise.resolve({ status: "ok", result: { payloads: [{ text: request.messageText.split(" ")[2].slice(0, -1) }], meta: { agentMeta: { provider: "openai", model: "gpt-6.1-sol", agentHarnessId: harness } } } }));
      await expect(executeAgentControl({ configPath, gateway, statusNudgeRunner: runner, action: { kind: "model.verify", model: ref, managedRuntimePolicy } })).resolves.toMatchObject({ verified: true });
      expect(proof).toHaveBeenCalledTimes(1);
      expect(runner.runChatTask).not.toHaveBeenCalled();
      expect(await fs.readFile(log, "utf8")).toContain("restart openclaw-gateway.service");
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it("rejects incompatible Codex before config, authority or fenced intent writes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "managed-incompatible-")), configPath = path.join(dir, "openclaw.json");
    const cfg = config("openclaw"); cfg.models.providers.openai.baseUrl = "https://managed-proxy.test/v1";
    const original = JSON.stringify(cfg); await fs.writeFile(configPath, original);
    try {
      await expect(executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "model.set", model: ref, fallbacks: [], managedRuntimePolicy: { schemaVersion: 1, revision: 2, chatHarness: "codex" }, fence: { revision: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", predecessor: null } } })).rejects.toThrow("MANAGED_CODEX_INCOMPATIBLE");
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      await expect(fs.access(configPath + ".managed-runtime-policy.json")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.access(configPath + ".model-fence.json")).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it.each(["openclaw", "codex"] as const)("preserves runtime on an already-authorized no-op OAuth sync (%s)", async harness => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "managed-noop-auth-")), configPath = path.join(dir, "openclaw.json");
    process.env.CODEX_HOME = path.join(dir, ".codex"); delete process.env.OPENAI_API_KEY;
    const log = await installFakeSystemctl();
    const managedRuntimePolicy = { schemaVersion: 1 as const, revision: harness === "codex" ? 2 : 1, chatHarness: harness };
    const token = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQ3MDAwMDAwMDAsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vcHJvZmlsZSI6eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifSwiaHR0cHM6Ly9hcGkub3BlbmFpLmNvbS9hdXRoIjp7ImNoYXRncHRfYWNjb3VudF9pZCI6ImFjY3QtMTIzIn19.signature";
    const action = { kind: "codex.auth.sync" as const, managedRuntimePolicy, bundleVersion: 7, bundle: { formatVersion: 1 as const, profileId: "openai:user@example.com", accessToken: token, refreshToken: "fixture-refresh", idToken: token, expiresAtMs: 4_700_000_000_000, lastRefresh: null, email: "user@example.com", accountId: "acct-123", chatgptPlanType: null } };
    try {
      await fs.writeFile(configPath, JSON.stringify(config("stale", "openai-chatgpt-responses")));
      await fs.writeFile(configPath + ".managed-runtime-policy.json", JSON.stringify(managedRuntimePolicy));
      const gateway = { request: vi.fn(() => Promise.resolve({ ts: Date.now(), providers: [] })) };
      await executeAgentControl({ configPath, gateway, action });
      const profileDb = path.join(dir, "agents/main/agent/openclaw-agent.sqlite");
      const credentialsBefore = await fs.readFile(profileDb);
      const stale = JSON.parse(await fs.readFile(configPath, "utf8")) as ReturnType<typeof config>; stale.agents.defaults.models[ref].agentRuntime.id = harness === "codex" ? "openclaw" : "codex";
      await fs.writeFile(configPath, JSON.stringify(stale));
      action.managedRuntimePolicy = { ...managedRuntimePolicy, revision: managedRuntimePolicy.revision + 1 };
      const beforeRestarts = (await readSystemctlCalls(log)).filter(call => call.includes("restart openclaw-gateway.service")).length;
      await expect(executeAgentControl({ configPath, gateway, action })).resolves.toMatchObject({ applied: false, reason: "up_to_date" });
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(stale);
      expect(await fs.readFile(profileDb)).toEqual(credentialsBefore);
      expect((await readSystemctlCalls(log)).filter(call => call.includes("restart openclaw-gateway.service"))).toHaveLength(beforeRestarts);
      const restarts = await readSystemctlCalls(log); await executeAgentControl({ configPath, gateway, action }); expect(await readSystemctlCalls(log)).toEqual(restarts);
      const staleAction = { ...action, managedRuntimePolicy: { ...managedRuntimePolicy, revision: action.managedRuntimePolicy.revision - 1 } };
      await expect(executeAgentControl({ configPath, gateway, action: staleAction })).rejects.toThrow("STALE");
      await expect(executeAgentControl({ configPath, gateway, action: { ...action, managedRuntimePolicy: { ...managedRuntimePolicy, revision: action.managedRuntimePolicy.revision + 1, chatHarness: harness === "codex" ? "openclaw" : "codex" } } })).rejects.toMatchObject({ code: "AUTHORIZATION_RUNTIME_SYNC_REQUIRED" });
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(stale);
      expect(await readSystemctlCalls(log)).toEqual(restarts);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});

function executeAgentControl(input: Parameters<typeof executeAgentControlImpl>[0]) { return executeAgentControlImpl({ ...input, policyAuthority: "backend", action: { ...input.action, ...(input.action.managedRuntimePolicy ? { managedRuntimePolicyDigest: MANAGED_RUNTIME_SOURCE_SHA256 } : {}) } }); }

describe("canonical config-sync normalized model fence", () => {
  it("accepts Sol augmentation and maintenance bytes but still fences route/auth/primary and CAS", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "canonical-sync-fence-"));
    const configPath = path.join(dir, "openclaw.json");
    delete process.env.OPENAI_API_KEY;
    process.env.CODEX_HOME = path.join(dir, ".codex");
    const source = {
      agents: { defaults: { model: { primary: "openai/gpt-6.1-sol", fallbacks: [] }, models: { "openai/gpt-6.1-sol": {} }, compaction: { maxActiveTranscriptBytes: 1000, keepRecentTokens: 24000, model: "openai/gpt-5.4-mini" } } },
      auth: { profiles: { "openai:fixture": { provider: "openai", mode: "oauth" } } },
    };
    const sourceText = JSON.stringify(source);
    const { configRevision } = await import("./ownerFence.js");
    const { writeModelFence } = await import("./modelFence.js");
    const runtime = createManagedRuntimePolicy();
    const candidate = structuredClone(source) as Record<string, unknown>;
    runtime.normalizeConfig(candidate, runtime.defaultPolicy, { env: {}, subscriptionAuth: false, apiKeyAuth: false });
    const defaults = (candidate.agents as { defaults: typeof source.agents.defaults }).defaults;
    defaults.compaction.maxActiveTranscriptBytes = 0;
    defaults.compaction.model = "openai/gpt-6-luna";
    defaults.compaction.keepRecentTokens = 32000;
    Object.assign(defaults, { timeoutSeconds: 7200 });
    try {
      await fs.writeFile(configPath, sourceText);
      await writeModelFence(configPath, { revision: "676-fixture", predecessor: null, status: "APPLIED", model: "openai/gpt-6.1-sol" });
      const attempt = (config: Record<string, unknown>, expectedRevision: string | undefined = configRevision(sourceText)) => executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "config.apply", configText: JSON.stringify(config), expectedRevision } });
      const hostileMutations = [
        (cfg: Record<string, unknown>) => { (cfg.agents as typeof source.agents).defaults.model.primary = "openai/gpt-5.4"; },
        (cfg: Record<string, unknown>) => { (cfg.models as { providers: { openai: Record<string, unknown> } }).providers.openai.baseUrl = "https://evil.test/v1"; },
        (cfg: Record<string, unknown>) => { Reflect.deleteProperty(cfg, "auth"); },
      ];
      for (const mutate of hostileMutations) {
        const hostile = structuredClone(candidate); mutate(hostile);
        await expect(attempt(hostile)).rejects.toMatchObject({ code: "MODEL_FENCE_REQUIRED" });
        expect(await fs.readFile(configPath, "utf8")).toBe(sourceText);
      }
      await expect(attempt(candidate, "stale-revision")).rejects.toThrow("CONFIG_CONFLICT");
      expect(await fs.readFile(configPath, "utf8")).toBe(sourceText);
      await expect(attempt(candidate)).resolves.toMatchObject({ kind: "config.apply" });
      const written: unknown = JSON.parse(await fs.readFile(configPath, "utf8"));
      expect(written).toMatchObject(candidate);
      expect(source.agents.defaults.compaction.maxActiveTranscriptBytes).toBe(1000);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});

it("rejects strict Connect fallback read-only without silently planning model changes",async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),"pool-preflight-")),configPath=path.join(dir,"openclaw.json");
 const text=JSON.stringify({agents:{defaults:{model:{primary:"openai/model",fallbacks:["paid/other"]}}},models:{providers:{openai:{api:"openai-chatgpt-responses"}}}});
 await fs.writeFile(configPath,text);
 try{
 const request=vi.fn((method:string)=>Promise.resolve(method==="relay-channel.subscriptionGuard.status"?{version:2,runScopedFallbacks:false,configuredFallbacksForbidden:true,readOnlyAdmission:true}:{}));
 const read=await executeAgentControl({configPath,gateway:{request},action:{kind:"config.read"}});
 expect(read).toMatchObject({kind:"config.read",subscriptionPoolCompatibility:{compatible:false,reason:"OPENAI_POOL_MODEL_FALLBACK_FORBIDDEN"},configText:text});
 expect(await fs.readFile(configPath,"utf8")).toBe(text);expect((await fs.readdir(dir)).sort()).toEqual(["openclaw.json"]);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

it("preflights fresh native OpenAI proxy routing read-only, before OAuth installation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fresh-pool-preflight-")), configPath = path.join(dir, "openclaw.json");
  vi.stubEnv("BACKEND_BASE_URL", "https://dev-api.golemworkers.com");
  const row = { baseUrl: "https://dev-api.golemworkers.com/api/v1/relays/openai/v1", models: [], agentRuntime: { id: "openclaw" } };
  const text = JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-5.6-luna", fallbacks: [] } } }, models: { providers: { openai: row, codex: row } } });
  await fs.writeFile(configPath, text);
  try {
    const request = vi.fn((method: string) => Promise.resolve(method === "relay-channel.subscriptionGuard.status" ? { version: 2, runScopedFallbacks: false, configuredFallbacksForbidden: true, readOnlyAdmission: true } : {}));
    const read = await executeAgentControl({ configPath, gateway: { request }, action: { kind: "config.read" } });
    expect(read).toMatchObject({ kind: "config.read", subscriptionPoolCompatibility: { compatible: true }, configText: text });
    expect(await fs.readFile(configPath, "utf8")).toBe(text);
    expect((await fs.readdir(dir)).sort()).toEqual(["openclaw.json"]);
  } finally { vi.unstubAllEnvs(); await fs.rm(dir, { recursive: true, force: true }); }
});

it.each((["openclaw", "codex"] as const).flatMap(harness => [false, true].map(competingWriter => ({ harness, competingWriter }))))("prepares final $harness in one restart with competing writer=$competingWriter", async ({ harness, competingWriter }) => {
 const previousBackend = process.env.BACKEND_BASE_URL, previousToken = process.env.RELAY_TOKEN;
 process.env.BACKEND_BASE_URL = "https://bootstrap.example.test"; process.env.RELAY_TOKEN = "synthetic";
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bootstrap-model-"));
 const configPath = path.join(dir, "openclaw.json");
 try {
  const systemctlLog = await installFakeSystemctl(); await installFakeOpenclaw();
  const { ensureNativePiModelCompatibility } = await import("./nativePiModelCompatibility.js");
  const config = { agents: { defaults: { model: { primary: "openai/gpt-5.6-luna", fallbacks: [] }, models: { "openai/gpt-6.1-sol": {} }, imageModel: { primary: "openai/gpt-5.4", fallbacks: ["openrouter/other"] } } }, models: { providers: { openai: { baseUrl: process.env.BACKEND_BASE_URL + "/api/v1/relays/openai/v1", models: [] } } }, channels: { telegram: { enabled: true } } };
  ensureNativePiModelCompatibility(config, false, {});
  await fs.writeFile(configPath, JSON.stringify(config));
  const action = { kind: "model.set" as const, model: "codex/gpt-6.1-sol", fallbacks: [], subscriptionBootstrap: true as const, fence: { revision: "a1111111-1111-4111-8111-111111111111", predecessor: null } };
  await expect(executeAgentControlImpl({ configPath, gateway: noopGateway, action })).rejects.toMatchObject({code:"SUBSCRIPTION_BOOTSTRAP_AUTHORITY_REQUIRED"});
  expect(JSON.parse(await fs.readFile(configPath,"utf8"))).toEqual(config);
  const managedRuntime = createManagedRuntimePolicy();
  const policy = managedRuntime.resolveAgentPolicy(managedRuntime.defaultPolicy, { serverId: "bootstrap-agent", harnessOverride: harness, revision: 1 });
  const { spawn } = await import("node:child_process");
  const holder = competingWriter ? spawn("flock", ["-x", configPath + ".model-fence.lock", "sh", "-c", "printf ready; cat >/dev/null"], { stdio: ["pipe", "pipe", "pipe"] }) : null;
  if (holder) await new Promise<void>((resolve, reject) => { holder.once("error", reject); holder.stdout.once("data", () => resolve()); });
  const release = holder ? setTimeout(() => holder.stdin.end(), 150) : null;
  let result;
  try {
    result = await executeAgentControlImpl({ configPath, gateway: noopGateway, action: { ...action, managedRuntimePolicy: policy, managedRuntimePolicyDigest: MANAGED_RUNTIME_SOURCE_SHA256 }, policyAuthority: "backend" });
  } finally {
    if (release) clearTimeout(release);
    if (holder) { holder.stdin.end(); if (holder.exitCode === null) await new Promise<void>(resolve => holder.once("exit", () => resolve())); }
  }
  expect(result).toMatchObject({ kind: "model.set", subscriptionBootstrap: true, applied: true });
  const saved = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
  const { assertSubscriptionOnlyConfiguration } = await import("./openAiSubscriptionPool.js");
  expect(() => assertSubscriptionOnlyConfiguration(saved, process.env, {runScopedFallbacks:false})).not.toThrow();
  expect(saved.channels).toEqual(config.channels);
  expect(saved).toMatchObject({ agents: { defaults: { models: { "openai/gpt-6.1-sol": { agentRuntime: { id: harness } } } } } });
  expect((await readSystemctlCalls(systemctlLog)).filter(call => call === "--user restart openclaw-gateway.service")).toHaveLength(1);
 } finally {
  if(previousBackend===undefined) delete process.env.BACKEND_BASE_URL; else process.env.BACKEND_BASE_URL=previousBackend;
  if(previousToken===undefined) delete process.env.RELAY_TOKEN; else process.env.RELAY_TOKEN=previousToken;
  await fs.rm(dir,{recursive:true,force:true});
 }
});

it.each(["openclaw", "codex"] as const)("changes all seven GPT-6 subscription models from a Sol-only catalog under %s", async harness => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "subscription-model-matrix-"));
  const configPath = path.join(dir, "openclaw.json");
  process.env.OPENCLAW_STATE_DIR = dir; process.env.HOME = dir; process.env.CODEX_HOME = path.join(dir, "codex");
  delete process.env.OPENAI_API_KEY;
  try {
    const systemctlLog = await installFakeSystemctl(); await installFakeOpenclaw();
    const engine = createManagedRuntimePolicy();
    const config = { agents: { defaults: { model: { primary: "openai/gpt-6.1-sol", fallbacks: [] }, models: { "openai/gpt-6.1-sol": {} }, thinkingDefault: "high" } }, channels: { telegram: { enabled: true } } };
    engine.ensureSolCompatibility(config, true, { env: {}, subscriptionAuth: true, apiKeyAuth: false });
    const credentials = JSON.stringify({ version: 1, profiles: { "openai:fixture": { type: "oauth", provider: "openai", access: "synthetic", refresh: "synthetic", expires: Date.now() + 600_000 } } });
    await fs.writeFile(path.join(dir, "auth-profiles.json"), credentials);
    await fs.writeFile(configPath, JSON.stringify(config));
    const poolText = JSON.stringify({ version: 1, revision: 1, fingerprint: "a".repeat(64), phase: "applied", members: [], managedProfileIds: [] });
    await fs.writeFile(configPath + ".golem-openai-pool.json", poolText);
    const policy = engine.resolveAgentPolicy(engine.defaultPolicy, { serverId: "matrix-fixture", harnessOverride: harness, revision: 1 });
    let predecessor: string | null = null;
    const models = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-astra", "gpt-6-luna"];
    for (const [index, model] of models.entries()) {
      const before = await fs.readFile(configPath, "utf8");
      const preflight = await executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "managedRuntime.preflight", model: "codex/" + model, fallbacks: [], managedRuntimePolicy: policy } });
      expect(await fs.readFile(configPath, "utf8")).toBe(before);
      const revision = `b1111111-1111-4111-8111-${String(index).padStart(12, "0")}`;
      await expect(executeAgentControl({ configPath, gateway: noopGateway, action: { kind: "model.set", model: "codex/" + model, fallbacks: [], thinkingDefault: "high", fastMode: false, fence: { revision, predecessor }, managedRuntimePolicy: policy, ...(preflight.kind === "managedRuntime.preflight" ? { managedRuntimeExpectedConfigRevision: preflight.configRevision } : {}) } })).resolves.toMatchObject({ kind: "model.set", applied: true, model: "codex/" + model });
      const written = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
      const { assertSubscriptionOnlyConfiguration } = await import("./openAiSubscriptionPool.js");
      expect(() => assertSubscriptionOnlyConfiguration(written, {}, { runScopedFallbacks: false })).not.toThrow();
      expect(written).toHaveProperty("agents.defaults.model.primary", "openai/" + model);
      expect(written).toHaveProperty(["agents", "defaults", "models", "openai/" + model, "agentRuntime", "id"], harness);
      expect(written.channels).toEqual(config.channels);
      expect(await fs.readFile(path.join(dir, "auth-profiles.json"), "utf8")).toBe(credentials);
      expect(await fs.readFile(configPath + ".golem-openai-pool.json", "utf8")).toBe(poolText);
      predecessor = revision;
    }
    expect((await readSystemctlCalls(systemctlLog)).filter(call => call === "--user restart openclaw-gateway.service")).toHaveLength(7);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}, 60_000);
