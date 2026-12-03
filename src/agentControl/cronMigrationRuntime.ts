import fs from "node:fs/promises";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {pathToFileURL} from "node:url";
import {z} from "zod";
import {resolveRuntimeAuthSdk} from "./runtimeAuthWriter.js";
import {subscriptionProfileId} from "./openAiSubscriptionPool.js";
import {readBoundCronIds} from "./cronStoredAccount.js";
import {applyReplacementCronEdits} from "./cronAccountTransition.js";
export type Transition={migrationId:string;sourceAccountId:string;destinationAccountId:string};
type Request=(method:string,params:Record<string,unknown>)=>Promise<unknown>;
const saved=z.object({migration:z.string(),source:z.string(),destination:z.string(),jobs:z.array(z.object({id:z.string(),revision:z.string(),model:z.string(),inherited:z.boolean().optional()}))});
const view=z.object({id:z.string(),enabled:z.boolean(),configRevision:z.string().min(1),sessionTarget:z.string().optional(),sessionKey:z.string().optional(),payload:z.object({kind:z.string(),model:z.string().optional()})});
const migrationConfig = z.object({
 cron: z.object({store: z.unknown().optional()}).optional(),
 agents: z.object({
   entries: z.record(z.string(), z.unknown()).optional(),
   list: z.array(z.object({id: z.string()})).optional(),
 }).optional(),
});
async function grant(configPath:string,profile:string){
 const sdk=await resolveRuntimeAuthSdk(),root=path.dirname(configPath);
 const {stdout}=await promisify(execFile)(process.execPath,["--input-type=module","-e",`
 const fs=await import("node:fs/promises");const cfg=JSON.parse(await fs.readFile(process.env.OPENCLAW_CONFIG_PATH,"utf8"));
 const {t:capture}=await import(new URL("../authorization-DHoFdkD3.mjs",process.argv[1]));
 const g=await capture({profileId:process.argv[2],agentDir:process.env.OPENCLAW_AGENT_DIR,cfg,assertCurrent(){}});try{console.log(g.authorizationId)}finally{g.dispose()}`,pathToFileURL(sdk).href,profile],{timeout:30000,env:{...process.env,OPENCLAW_CONFIG_PATH:configPath,OPENCLAW_STATE_DIR:root,OPENCLAW_AGENT_DIR:path.join(root,"agents/main/agent")}}).catch(()=>{throw Error("CRON_ACTIVE_GRANT_UNCONFIRMED")});
 return z.string().regex(/^[a-f0-9]{64}$/).parse(stdout.trim());
}
async function effectiveModel(configPath:string,current:z.infer<typeof view>){
 if(current.payload.model)return current.payload.model;
 if(current.sessionTarget!=="isolated" || current.sessionKey || current.payload.kind!=="agentTurn")throw Error("CRON_MODEL_CONTEXT_UNSUPPORTED");
 const root=path.dirname(configPath),sdk=await resolveRuntimeAuthSdk();
 const {stdout}=await promisify(execFile)(process.execPath,["--input-type=module","-e",`
 const fs=await import("node:fs/promises"),cfg=JSON.parse(await fs.readFile(process.env.OPENCLAW_CONFIG_PATH,"utf8"));
 const {t:resolve}=await import(new URL("../model-selection-CvHmQSc1.mjs",process.argv[1]));
 const r=await resolve({cfg,agentId:"main",agentDir:process.env.OPENCLAW_AGENT_DIR,agentConfigOverride:cfg.agents?.entries?.main,sessionEntry:{},payloadKind:"agentTurn"});
 if(!r.ok||r.provider!=="openai")process.exit(2);console.log(r.provider+"/"+r.model);`,pathToFileURL(sdk).href],{timeout:60000,env:{...process.env,OPENCLAW_CONFIG_PATH:configPath,OPENCLAW_STATE_DIR:root,OPENCLAW_AGENT_DIR:path.join(root,"agents/main/agent")}}).catch(()=>{throw Error("CRON_MODEL_RESOLUTION_FAILED")});
 return z.string().regex(/^openai\/[A-Za-z0-9._-]+$/).parse(stdout.trim());
}
export async function prepareCronMigration(configPath:string,transition:Transition|{migrationId:string;sourceProfile:string;destinationProfile:string},request:Request,readOnly=false,existingOnly=false){
 const id=z.string().uuid().parse(transition.migrationId),root=path.dirname(configPath);
 const source="sourceProfile" in transition?transition.sourceProfile:subscriptionProfileId(transition.sourceAccountId),destination="destinationProfile" in transition?transition.destinationProfile:subscriptionProfileId(transition.destinationAccountId);
 if(!source.startsWith("openai:")||!destination.startsWith("openai:"))throw Error("CRON_UNSUPPORTED_PROVIDER");
 if(source===destination)throw Error("CRON_ACCOUNT_UNCHANGED");
 const journal=path.join(root,"state","cron-subscription-"+id+".json");
 const db=path.join(root,"state/openclaw.sqlite"), cfg=migrationConfig.parse(JSON.parse(await fs.readFile(configPath,"utf8")));
 if(cfg.cron?.store || (cfg.agents?.entries && Object.keys(cfg.agents.entries).some(k=>k!=="main")) || cfg.agents?.list?.some((a:{id:string})=>a.id!=="main"))throw Error("CRON_NONDEFAULT_STORE_REQUIRES_QUALIFICATION");
 const storeKey=path.join(root,"cron/jobs.json");
 const read=(profileId:string,authorizationId:string)=>readBoundCronIds(db,storeKey,{provider:"openai",profileId,authorizationId});
 let manifest:z.infer<typeof saved>;
 try{manifest=saved.parse(JSON.parse(await fs.readFile(journal,"utf8")));}
 catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT" || readOnly || existingOnly)throw e;
 const active=await grant(configPath,source);const jobs=[];
 for(const job of read(source,active).filter(j=>j.enabled)){
   const current=view.parse(await request("cron.get",{id:job.id}));
   if(current.id!==job.id || !current.enabled || current.payload.model!==job.model)throw Error("CRON_MODEL_OR_REVISION_UNRESOLVED");
   if(!read(source,active).some(j=>j.id===job.id&&j.enabled&&j.model===job.model))throw Error("CRON_SNAPSHOT_CONFLICT");
   jobs.push({id:job.id,revision:current.configRevision,model:await effectiveModel(configPath,current),...(!job.model?{inherited:true}:{})});
 }
 manifest={migration:id,source,destination,jobs};
 const handle=await fs.open(journal,"wx",0o600);try{await handle.writeFile(JSON.stringify(manifest));await handle.sync();}finally{await handle.close()}
 const dir=await fs.open(path.dirname(journal),"r");try{await dir.sync()}finally{await dir.close()}
 }
 if(manifest.migration!==id||manifest.source!==source||manifest.destination!==destination)throw Error("CRON_MIGRATION_ID_CONFLICT");
 return async()=>{
 const active=await grant(configPath,destination);
 for(const job of manifest.jobs){
   const current=view.parse(await request("cron.get",{id:job.id}));
   if(current.id!==job.id)throw Error("CRON_IDENTITY_MISMATCH");
   if(!current.enabled)continue; // never enable an operator-disabled job
   if(read(destination,active).some(j=>j.id===job.id))continue; // reconciles a lost update receipt
   if(readOnly)throw Error("CRON_REBIND_REQUIRES_EXPLICIT_RESUME");
   const old={...job,enabled:true,profile:source};
   await applyReplacementCronEdits(source,destination,[old],[{...old,revision:current.configRevision,model:await effectiveModel(configPath,current)}],request);
   if(!read(destination,active).some(j=>j.id===job.id))throw Error("CRON_REBIND_READBACK_FAILED");
 }
 };
}

export async function resumeLegacyCronMigration(configPath:string,id:string,destination:string,request:Request){
 const migration=z.string().uuid().parse(id);const manifest=saved.parse(JSON.parse(await fs.readFile(path.join(path.dirname(configPath),"state","cron-subscription-"+migration+".json"),"utf8")));
 return prepareCronMigration(configPath,{migrationId:migration,sourceProfile:manifest.source,destinationProfile:destination},request,false,true);
}
