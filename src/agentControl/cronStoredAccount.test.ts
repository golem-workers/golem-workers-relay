import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {it,expect} from "vitest";
import {readBoundCronIds} from "./cronStoredAccount.js";
it("matches exact store, profile and grant, even without explicit payload model",()=>{
 const dir=mkdtempSync(join(tmpdir(),"cron-bound-")); const path=join(dir,"db");
 const b={provider:"openai",profileId:"p",authorizationId:"a".repeat(64)};
 try{
 const db=new DatabaseSync(path);db.exec("create table cron_jobs(store_key text,job_id text,job_json text)");
 for(const [id,store,grant,enabled] of [["off","s",b,false],["on","s",b,true],["stale","s",{...b,authorizationId:"b".repeat(64)},true],["other","t",b,true]] as const)
 db.prepare("insert into cron_jobs values(?,?,?)").run(store,id,JSON.stringify({id,enabled,inferenceBinding:grant,payload:{kind:"agentTurn"}}));
 db.close();expect(readBoundCronIds(path,"s",b)).toEqual([{id:"off",enabled:false},{id:"on",enabled:true}]);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
