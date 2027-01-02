import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { hasPersistedChatGptSubscription } from "./codexLogin.js";
it("does not interpret a PostgreSQL anchor as an absent subscription or trust stale fallback files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "relay-engine-anchor-"));
  try {
    await mkdir(path.join(root, "state"));
    const dir = path.join(root, "agents/main/agent");
    await mkdir(dir, {recursive:true});
    await writeFile(path.join(dir, "auth-profiles.json"), JSON.stringify({version:1,profiles:{"openai:old":{type:"oauth",provider:"openai",access:"fixture"}}}));
    const db = new DatabaseSync(path.join(root,"state/openclaw.sqlite"));
    try { db.exec("CREATE TABLE openclaw_engine_anchor(id INTEGER PRIMARY KEY)"); } finally { db.close(); }
    await expect(hasPersistedChatGptSubscription(path.join(root,"openclaw.json"))).rejects.toThrow("OPENCLAW_ENGINE_OWNED_AUTH_STORE");
  } finally { await rm(root,{recursive:true,force:true}); }
});
