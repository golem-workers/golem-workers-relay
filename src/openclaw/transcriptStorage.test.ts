import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { transcriptInPostgres } from "./transcriptStorage.js";
import { readNewCompactionNoticeCandidates, markCompactionNoticeCandidatesDelivered } from "./compactionNoticeScanner.js";

it("honors agent family overrides independently of state", async () => {
  const d = await mkdtemp(path.join(os.tmpdir(),"relay-family-"));
  try {
    const p = path.join(d,"openclaw.json");
    for (const [engine, agent, expected] of [["postgres","sqlite",false],["sqlite","postgres",true]] as const) {
      await writeFile(p, JSON.stringify({ database: {engine,families:{agent:{engine:agent}}} }));
      expect(transcriptInPostgres(p)).toBe(expected);
    }
  } finally { await rm(d,{recursive:true,force:true}); }
});

it("only recovers new system markers, once, without session files", async () => {
  const d = await mkdtemp(path.join(os.tmpdir(),"relay-notices-"));
  try {
    const marker = {role:"system", timestamp:11, content:"Session was just compacted.",__openclaw:{id:"n1"}};
    const input = {stateDir:d,sessionKey:"main",scanStart:{sessionFile:null,lineCount:0,gatewayStartMs:10},
      history:()=>Promise.resolve({messages:[{...marker,role:"user"},{...marker,timestamp:9},marker,marker]})};
    const result = await readNewCompactionNoticeCandidates(input);
    expect(result).toHaveLength(1);
    await markCompactionNoticeCandidatesDelivered({stateDir:d,candidates:result});
    expect(await readNewCompactionNoticeCandidates(input)).toEqual([]);
  } finally {await rm(d,{recursive:true,force:true});}
});
