import { createHash } from "node:crypto";
import { setSubscriptionObservationEnabled } from "./subscriptionWindows.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ sdk: "", native: false }));
vi.mock("../agentControl/runtimeAuthWriter.js", () => ({
  usesNativeAuthCli: () => Promise.resolve(mock.native),
  resolveRuntimeAuthSdk: () => Promise.resolve(mock.sdk),
}));
import { createSubscriptionUsageCollector, type SubscriptionUsageEvent } from "./subscriptionUsage.js";
import { readSubscriptionInventory, subscriptionInventoryProgram } from "./subscriptionInventory.js";
import { readSubscriptionRuntime } from "./subscriptionRuntime.js";
let root: string;
let configPath: string;
const a = "openai:golem-a";
const b = "openai:golem-b";
const state = () => ({
  entry: {
    sessionId: "same-session",
    updatedAt: 123,
    authProfileOverride: a,
    authProfileOverrideSource: "auto",
  },
  stats: {} as Record<string, unknown>,
  profiles: { [a]: { type: "oauth", provider: "openai", access: "never-report-this" }, [b]: { type: "oauth", provider: "openai", access: "never-report-this" } },
  race: false,
});
async function write(value: unknown) {
  await fs.writeFile(path.join(root, "fixture.json"), JSON.stringify(value));
}
async function read() {
  return JSON.parse(await fs.readFile(path.join(root, "fixture.json"), "utf8")) as {entry: Record<string, unknown>; writes?: number};
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "subscription-preflight-"));
  configPath = path.join(root, "openclaw.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      agents: { defaults: { model: { primary: "openai/test" } } },
    }),
  );
  await fs.writeFile(
    configPath + ".golem-openai-pool.json",
    JSON.stringify({
      version: 1,
      revision: 2,
      phase: "applied",
      fingerprint: "a".repeat(64),
      managedProfileIds: [a, b],
      members: [a, b].map((profileId, i) => ({
        accountId: i ? "b" : "a",
        profileId,
        enabled: true,
        credentialVersion: 1,
        credentialDigest: "a".repeat(64),
      })),
    }),
  );
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "openclaw",
      type: "module",
      exports: {
        "./plugin-sdk/provider-auth": "./auth.mjs",
        "./plugin-sdk/session-store-runtime": "./session.mjs",
        "./plugin-sdk/runtime-config-snapshot": "./config.mjs",
      },
    }),
  );
  mock.sdk = path.join(root, "auth.mjs");
  await fs.writeFile(
    mock.sdk,
    `import fs from 'node:fs';const file=()=>process.env.OPENCLAW_STATE_DIR+'/fixture.json';export async function ensureAuthProfileStoreAsync(){const s=JSON.parse(fs.readFileSync(file()));return {profiles:s.profiles,usageStats:s.stats};}`,
  );
  await fs.writeFile(
    path.join(root, "session.mjs"),
    `import fs from 'node:fs';const file=()=>process.env.OPENCLAW_STATE_DIR+'/fixture.json';const read=()=>JSON.parse(fs.readFileSync(file()));export async function getSessionEntryAsync(){return read().entry;}export async function patchSessionEntry(p){const s=read();if(s.race)s.entry.authProfileOverride='openai:golem-b';const patch=p.update(s.entry);if(patch){s.entry={...s.entry,...patch};s.writes=(s.writes??0)+1;}fs.writeFileSync(file(),JSON.stringify(s));}export function loadTranscriptEventsSync(){return [{type:'message',id:'event-1',timestamp:'2026-11-09T00:00:00.000Z',message:{role:'assistant',provider:'openai',model:'test',stopReason:'stop',content:'private prompt',usage:{input:10,output:2,totalTokens:12}}}];}`,
  );
  await fs.writeFile(
    path.join(root, "config.mjs"),
    "export function setRuntimeConfigSnapshot(){}",
  );
  await write(state());
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
it("clears only a cooldowned auto pin without resetting history or activity", async () => {
  const s = state();
  s.stats[a] = { cooldownUntil: Date.now() + 60000 };
  await write(s);
  const result = await readSubscriptionRuntime({
    configPath,
    sessionKey: "agent:main:original",
    prepare: true,
  });
  expect(result).toMatchObject({
    sessionId: "same-session",
    clearedAutoPin: true,
    rows: [],
  });
  expect(
    (
      await readSubscriptionRuntime({
        configPath,
        sessionKey: "agent:main:original",
      })
    )?.rows,
  ).toMatchObject([{ messageId: "event-1", total: 12 }]);
  const after = await read();
  expect(after.entry).toEqual({ sessionId: "same-session", updatedAt: 123 });
  expect(JSON.stringify(result)).not.toMatch(
    /never-report-this|private prompt|access/,
  );
});
it.each(["user", "manual"])(
  "does not override explicit %s selection",
  async (source) => {
    const s = state();
    s.entry.authProfileOverrideSource = source;
    s.stats[a] = { cooldownUntil: Date.now() + 60000 };
    await write(s);
    expect(
      (
        await readSubscriptionRuntime({
          configPath,
          sessionKey: "agent:main:x",
          prepare: true,
        })
      )?.clearedAutoPin,
    ).toBe(false);
    expect((await read()).writes).toBeUndefined();
  },
);
it("retains healthy, expired-cooldown, and other-model pins", async () => {
  for (const stats of [
    {},
    { cooldownUntil: Date.now() - 1 },
    {
      cooldownUntil: Date.now() + 60000,
      cooldownModel: "another",
      cooldownReason: "rate_limit",
    },
  ]) {
    const s = state();
    s.stats[a] = stats;
    await write(s);
    expect(
      (
        await readSubscriptionRuntime({
          configPath,
          sessionKey: "agent:main:x",
          prepare: true,
        })
      )?.profileId,
    ).toBe(a);
    expect((await read()).writes).toBeUndefined();
  }
});
it("does not clear a concurrent newer selection", async () => {
  const s = state();
  s.race = true;
  s.stats[a] = { disabledUntil: Date.now() + 60000 };
  await write(s);
  expect(
    (
      await readSubscriptionRuntime({
        configPath,
        sessionKey: "agent:main:x",
        prepare: true,
      })
    )?.profileId,
  ).toBe(b);
  expect((await read()).writes).toBeUndefined();
});
it("does not mutate foreign profiles or nested-agent stores", async () => {
  const s = state();
  s.entry.authProfileOverride = "anthropic:other";
  await write(s);
  expect(
    (
      await readSubscriptionRuntime({
        configPath,
        sessionKey: "agent:main:x",
        prepare: true,
      })
    )?.clearedAutoPin,
  ).toBe(false);
  expect(
    await readSubscriptionRuntime({
      configPath,
      sessionKey: "agent:other:x",
      prepare: true,
    }),
  ).toBeNull();
});
it("does not touch legacy agents without a pool", async () => {
  await fs.rm(configPath + ".golem-openai-pool.json");
  expect(
    await readSubscriptionRuntime({
      configPath,
      sessionKey: "x",
      prepare: true,
    }),
  ).toBeNull();
});

it("refuses all-exhausted dispatch even if an API profile exists, without changing the session", async () => {
  const s = state(); s.stats[a] = {cooldownUntil: Date.now()+60000}; s.stats[b] = {disabledUntil: Date.now()+60000};
  await write({...s, profiles: {...s.profiles, "openai:api": {type:"api_key",provider:"openai",key:"synthetic"}}});
  await expect(readSubscriptionRuntime({configPath,sessionKey:"agent:main:x",prepare:true})).rejects.toThrow("OPENAI_SUBSCRIPTIONS_EXHAUSTED");
  expect((await read()).writes).toBeUndefined();
});
it("refuses an API credential substituted into a managed profile", async () => {
  const s=state();await write({...s,profiles:{[a]:{type:"api_key",provider:"openai",key:"synthetic"}}});
  await expect(readSubscriptionRuntime({configPath,sessionKey:"agent:main:x",prepare:true})).rejects.toThrow("OPENAI_SUBSCRIPTIONS_EXHAUSTED");
});

it("reads configured-agent settled transcript inventory via public async APIs, without using pins or disclosing content", async () => {
  await fs.writeFile(configPath, JSON.stringify({ agents: { list: [{id:"worker"}] } }));
  const now = Date.now();
  const fixture = { ...state(), inventory: [
    { agentId: "main", sessionKey: "agent:main:cron:job", entry: {sessionId:"cron",updatedAt:now} },
    { agentId: "worker", sessionKey: "agent:worker:subagent:x", entry: {sessionId:"nested",updatedAt:now} },
    { agentId: "main", sessionKey: "active", entry: {sessionId:"busy",updatedAt:now,activeWriterRunId:"live"} },
    { agentId: "main", sessionKey: "old", entry: {sessionId:"old",updatedAt:now-60000} },
    { agentId: "main", sessionKey: "race", entry: {sessionId:"race",updatedAt:now} },
  ] };
  await write(fixture);
  await fs.writeFile(path.join(root,"session.mjs"), `import fs from 'node:fs';const read=()=>JSON.parse(fs.readFileSync(process.env.OPENCLAW_STATE_DIR+'/fixture.json'));
  export async function listSessionEntriesAsync({agentId}){return read().inventory.filter(e=>e.agentId===agentId);}
  export async function getSessionEntryAsync({sessionKey}){const e=read().inventory.find(e=>e.sessionKey===sessionKey)?.entry;return sessionKey==='race'?{...e,updatedAt:e.updatedAt+1}:e;}
  export async function loadTranscriptEvents(){return [{id:'observed',timestamp:new Date(${now}).toISOString(),message:{role:'assistant',provider:'openai',model:'test',content:'private prompt never report',usage:{input:10,output:2,totalTokens:12}}}];}`);
  const result = await readSubscriptionInventory({configPath,sinceMs:now-1000});
  expect(result.map(r=>r.sessionKey)).toEqual(["agent:main:cron:job","agent:worker:subagent:x"]);
  expect(result.every(r=>!r.snapshot.profileId&&r.snapshot.rows[0].total===12)).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/private prompt|never-report-this|authProfileOverride|access/);
});
it("leaves legacy non-pool agents untouched by inventory", async () => {
  await fs.rm(configPath + ".golem-openai-pool.json");
  expect(await readSubscriptionInventory({configPath,sinceMs:Date.now()})).toEqual([]);
});

it("uses a per-session cursor so delivered history does not permanently saturate the scan bound", async () => {
  const now = Date.now();
  await fs.writeFile(path.join(root, "session.mjs"), `
    const entry={sessionId:'long-lived',updatedAt:${now}};
    export async function listSessionEntriesAsync(){return [{sessionKey:'agent:main:native',entry}];}
    export async function getSessionEntryAsync(){return entry;}
    export async function loadTranscriptEvents(){return Array.from({length:2001},(_,i)=>({id:'m-'+i,timestamp:new Date(${now}-((i===2000)?0:60000)).toISOString(),message:{role:'assistant',provider:'openai',model:'test',usage:{input:1,output:1,totalTokens:2}}}));}
  `);
  const page = await readSubscriptionInventory({configPath,sinceMs:now-120000});
  expect(page[0].partial).toBe(true);
  expect(page[0].snapshot.rows).toHaveLength(2000);
  const next = await readSubscriptionInventory({configPath,sinceMs:now-120000,after:{'session:long-lived':now-1000}});
  expect(next[0].snapshot.rows).toMatchObject([{messageId:'m-2000',total:2}]);
  expect(next[0].snapshot.rows).toHaveLength(1);
});

it("pages a large settled session after excluding old entries and survives a restart at a tied boundary", async () => {
  const now = Date.now();
  await fs.writeFile(path.join(root, "session.mjs"), `
    const entry={sessionId:'busy-history',updatedAt:${now},authProfileOverride:'not-proof'};
    export async function listSessionEntriesAsync(){return [
      ...Array.from({length:706},(_,i)=>({sessionKey:'old'+i,entry:{sessionId:'old'+i,updatedAt:1}})),
      {sessionKey:'agent:main:telegram:group',entry}
    ];}
    export async function getSessionEntryAsync(){return entry;}
    export async function loadTranscriptEvents(){return Array.from({length:4001},(_,i)=>({
      id:'m-'+i,timestamp:new Date(${now}-(i<2?1000:0)).toISOString(),
      message:{role:'assistant',provider:'openai',model:'test',usage:{input:1,output:1,totalTokens:2}}
    }));}
  `);
  const statePath = path.join(root, 'outbox');
  await fs.writeFile(statePath, JSON.stringify({
    version: 1, pending: [], events: [], observingSince: new Date(now - 10000).toISOString(),
  }));
  const received: SubscriptionUsageEvent[] = [];
  const collector = () => createSubscriptionUsageCollector({
    statePath,
    inventory: input => readSubscriptionInventory({ ...input, configPath }),
    backend: { submitSubscriptionUsageEvents: ({events}) => { received.push(...events); return Promise.resolve({}); } },
  });
  for (const count of [2000, 4000, 4001, 4001]) {
    await collector().flush();
    expect(received).toHaveLength(count);
    const saved = JSON.parse(await fs.readFile(statePath,'utf8')) as { sessionCursors: Record<string,number> };
    expect(saved.sessionCursors['session:busy-history']).toBe(count < 4001 ? undefined : now);
  }
  expect(new Set(received.map(e => e.eventId)).size).toBe(4001);
  expect(received.every(e => e.basis === 'UNKNOWN' && !e.profileId)).toBe(true);
});

it("joins only Codex mirror run IDs, keeps A/B tool steps separate and retries unfinished rows across restart", async () => {
  const statePath = path.join(root, "usage.json");
  const file = path.join(root, "golem-subscription-windows-v1.json");
  await setSubscriptionObservationEnabled(true, root);
  expect(await fs.readFile(file + ".enabled", "utf8")).toBe("1");
  const now = Date.now(), startedAtMs = now - 60_000, completedAtMs = now - 40_000;
  const key = (run: string) => createHash("sha256").update("same-session\0" + run).digest("hex");
  await fs.writeFile(statePath, JSON.stringify({
    version: 1, observingSince: new Date(startedAtMs - 1000).toISOString(), pending: [], events: [],
  }));
  function record(run: string, profileId: string) {
    return { key: key(run), startedAtMs, completedAtMs, revision: 1, status: "settled", profileId, model: "test" };
  }
  const windows = [record("private-a", a), record("private-b", b)];
  await fs.writeFile(file, JSON.stringify([...windows, { key: key("private-c"), startedAtMs, status: "pending" }]));
  await fs.writeFile(path.join(root, "session.mjs"), `
    const entry = { sessionId:"same-session", updatedAt:${now}, authProfileOverride:"${b}" };
    export async function listSessionEntriesAsync(){return [{sessionKey:'agent:main:telegram:group:test',entry}];}
    export async function getSessionEntryAsync(){return entry;}
    export async function loadTranscriptEvents() {
      const row = (id,runId,totalTokens,extra={},ms=${now}-50000) => ({
        id,timestamp:new Date(ms).toISOString(),message:{
          role:'assistant',provider:'openai',model:'test',content:'private prompt',
          __openclaw:{mirrorOrigin:'codex-app-server',runId},usage:{totalTokens},...extra
        }
      });
      return [
        row('early','private-a',1,{},${startedAtMs}-1),
        row('tool','private-a',10,{stopReason:'toolUse'}),
        row('answer','private-a',20),row('other','private-b',50),row('later','private-c',60),
        row('unbound','none',2),row('wrong-model','private-b',3,{model:'other'}),
        row('forged','private-b',4,{__openclaw:{runId:'private-b'},runId:'private-b'}),
        row('late','private-b',5,{},${completedAtMs}+1)
      ];
    }`);
  const calls: SubscriptionUsageEvent[] = [];
  const collector = () => createSubscriptionUsageCollector({
    statePath, backend: { submitSubscriptionUsageEvents(body) { calls.push(...body.events); return Promise.resolve(); } },
    inventory: input => readSubscriptionInventory({ ...input, configPath }),
  });
  await collector().flush();
  expect(calls.filter(e => e.profileId === a).map(e => e.total)).toEqual([10, 20]);
  expect(calls.filter(e => e.profileId === b).map(e => e.total)).toEqual([50]);
  expect(calls.filter(e => e.basis === "UNKNOWN").map(e => e.total)).toEqual([1, 2, 3, 4, 5]);
  expect(calls[1]).toMatchObject({ basis: "SESSION_WINDOW", requestId: key("private-a") });
  expect(JSON.stringify(calls)).not.toMatch(/private|windowKey|sessionKey":|__openclaw/);
  expect(JSON.parse(await fs.readFile(statePath, "utf8"))).toMatchObject({ sessionCursors: {} });
  await fs.writeFile(file, JSON.stringify([...windows, record("private-c", a)]));
  await collector().flush();
  await collector().flush();
  expect(calls.at(-1)).toMatchObject({ profileId: a, messageId: "later", total: 60 });
  expect(calls).toHaveLength(9);
  expect(new Set(calls.map(e => e.eventId)).size).toBe(9);
  await setSubscriptionObservationEnabled(false, root);
  await expect(fs.stat(file + ".enabled")).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not commit UNKNOWN on a corrupt or conflicting native receipt journal", async () => {
  const statePath = path.join(root, "usage.json");
  const file = path.join(root, "golem-subscription-windows-v1.json");
  const pending = { key: "a".repeat(64), status: "pending", startedAtMs: Date.now() };
  const submitSubscriptionUsageEvents = vi.fn();
  const c = createSubscriptionUsageCollector({ statePath, backend: { submitSubscriptionUsageEvents }, inventory: () => Promise.resolve([]) });
  for (const data of ["{", JSON.stringify([pending,pending]), JSON.stringify([{...pending, profileId:a}])]) {
    await fs.writeFile(file, data);
    await expect(c.flush()).rejects.toThrow("SUBSCRIPTION_WINDOWS_READ_FAILED");
  }
  expect(submitSubscriptionUsageEvents).not.toHaveBeenCalled();
});
it("uses the host-owned PostgreSQL session store without exporting trajectories or passing database config", async () => {
  const saved = process.env.PATH;
  const now = Date.now();
  await fs.writeFile(configPath, JSON.stringify({ database: { engine: "postgres", postgres: { connection: "private-db" } } }));
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw", type: "module", exports: {
    "./plugin-sdk/session-store-runtime": "./session.mjs",
  } }));
  await fs.writeFile(path.join(root, "session.mjs"), `
    const entry={sessionId:"same",updatedAt:${now}};
    export async function listSessionEntriesAsync(){return [{sessionKey:'agent:main:telegram:direct:probe',entry}];}
    export async function getSessionEntryAsync(){return entry;}
    export async function loadTranscriptEvents(){return [{id:'probe',timestamp:new Date(${now}).toISOString(),
      message:{role:'assistant',provider:'openai',model:'test',usage:{totalTokens:15},__openclaw:{mirrorOrigin:'codex-app-server',runId:'probe-run'}}}];}
  `);
  await fs.writeFile(path.join(root, "openclaw"), `#!${process.execPath}
    if(process.argv.slice(2).join(' ')!=='golem-runtime-auth subscription-inventory'||!process.env.OPENCLAW_AGENT_DIR)process.exit(2);
    const api={config:{}};
    async function run(){${subscriptionInventoryProgram(true).replace("const input=JSON.parse(raw);", "const input=JSON.parse(raw);if(input.config||raw.includes('private-db'))throw Error();")}}
    await run();
  `, { mode: 0o700 });
  try {
    mock.native = true;
    process.env.PATH = root + path.delimiter + saved;
    const result = await readSubscriptionInventory({ configPath, sinceMs: now - 1000 });
    expect(result[0].snapshot.rows[0]).toMatchObject({ messageId: "probe", total: 15,
      windowKey: createHash("sha256").update("same\0probe-run").digest("hex") });
  } finally { mock.native = false; process.env.PATH = saved; }
});
