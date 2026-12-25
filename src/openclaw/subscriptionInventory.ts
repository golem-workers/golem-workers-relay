import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { resolveOpenclawConfigPath } from '../common/utils/paths.js';
import { resolveRuntimeAuthSdk, usesNativeAuthCli } from '../agentControl/runtimeAuthWriter.js';
import { readSubscriptionPoolState } from '../agentControl/subscriptionPoolManager.js';
import { mirrorKeyReader, subscriptionSnapshotSchema } from './subscriptionRuntime.js';

export const subscriptionInventorySchema = z.array(z.object({
  sessionKey: z.string(), snapshot: subscriptionSnapshotSchema,
  partial: z.boolean().optional(),
  scannedThrough: z.number().int().nonnegative().safe().optional(),
})).max(500);
export type SubscriptionInventory = z.infer<typeof subscriptionInventorySchema>;

// Only public, read-only SDK APIs. Prompts, configuration and credentials never
// leave the child. Session pins are intentionally not used for native attribution.
export function subscriptionInventoryProgram(native: boolean): string {
  return String.raw`
try {
 let raw='';for await(const chunk of process.stdin){raw+=chunk;if(raw.length>16777216)throw Error();}
 const input=JSON.parse(raw);
 ${native
    ? 'input.config=api.config;const sdk=await import("openclaw/plugin-sdk/session-store-runtime");'
    : 'const sdk=await import(process.argv[1]);const {setRuntimeConfigSnapshot}=await import(process.argv[2]);setRuntimeConfigSnapshot(input.config);'}
 const ids=new Set(['main',...(input.config.agents?.list??[]).map(a=>a.id).filter(id=>typeof id==='string'&&/^[a-zA-Z0-9_-]+$/.test(id))]);
${mirrorKeyReader}
 const seen=new Set(input.observedEventIds??[]);
 const result=[];let eligible=0,totalRows=0;
 for(const agentId of ids){
  const scope={agentId,env:process.env,readConsistency:'latest'};
  const entries=await sdk.listSessionEntriesAsync(scope);
  for(const {sessionKey,entry} of entries){
   if(totalRows===2000)break;
   if(!entry?.sessionId||entry.activeWriterRunId)continue;
   const sinceMs=Math.max(input.sinceMs,input.after?.["session:"+entry.sessionId]??input.sinceMs);
   if(entry.updatedAt<sinceMs)continue;
   if(++eligible>500)throw Error();
   // readSessionTranscriptEvents is a bounded trajectory export on newer PG
   // hosts. The session-store SDK reads usage rows without that export cap.
   const events=await sdk.loadTranscriptEvents({...scope,sessionKey,sessionId:entry.sessionId});
   const after=await sdk.getSessionEntryAsync({...scope,sessionKey});
   if(!after||after.activeWriterRunId||after.sessionId!==entry.sessionId||after.updatedAt!==entry.updatedAt)continue;
   // Prefer recent activity while working through the backlog. A partial page
   // never advances the timestamp cursor. Durable message IDs handle ties and restarts.
   const rows=[];let partial=false,scannedThrough=sinceMs;
   for(let i=events.length-1;i>=0;i--){
    const e=events[i];
    const m=e.message,u=m?.usage;
    if(m?.role!=='assistant'||!['openai','openai-codex','codex','codex-cli'].includes(m.provider)||!u||!e.id||u.usageReport?.state==='unavailable'||typeof u.totalTokens!=='number'||Date.parse(e.timestamp)<sinceMs)continue;
    scannedThrough=Math.max(scannedThrough,Date.parse(e.timestamp));
    const key=createHash('sha256').update(entry.sessionId+'\0'+e.id).digest('hex');
    if(seen.has(key))continue;
    if(totalRows+rows.length>=2000){partial=true;break;}
    rows.push({windowKey:mirrorKey(entry.sessionId,m),messageId:e.id,at:e.timestamp,model:m.model??'unknown',input:u.input??u.inputTokens??0,output:u.output??u.outputTokens??0,cacheRead:u.cacheRead??u.cacheReadTokens??0,cacheWrite:u.cacheWrite??u.cacheWriteTokens??0,total:u.totalTokens,stopReason:m.stopReason});
   }
   totalRows+=rows.length;rows.reverse();
   if(rows.length||scannedThrough>sinceMs)result.push({sessionKey,partial,scannedThrough,snapshot:{observedAtMs:Date.now(),sessionId:entry.sessionId,clearedAutoPin:false,revision:input.revision,rows}});
  }
 }
 await new Promise(resolve=>process.stdout.write('SUBSCRIPTION_INVENTORY '+JSON.stringify(result)+'\n',resolve));
 ${native ? 'return;' : 'process.exit(0);'}
}catch{process.exit(1);}
`;
}

/** Settled transcripts since collector activation, including non-Relay entry points.
 * This is message observation, never dispatch-attempt or account proof. */
export async function readSubscriptionInventory(input: {
  sinceMs: number; configPath?: string; after?: Record<string, number>; observedEventIds?: string[];
}): Promise<SubscriptionInventory> {
  const configPath = input.configPath ?? resolveOpenclawConfigPath();
  const pool = await readSubscriptionPoolState(configPath);
  if (!pool || pool.phase === "exited") return [];
  const native = await usesNativeAuthCli(configPath);
  let args = ['golem-runtime-auth', 'subscription-inventory'];
  let config: unknown;
  if (!native) {
    const require = createRequire(await resolveRuntimeAuthSdk());
    const sdk = require.resolve('openclaw/plugin-sdk/session-store-runtime');
    const configSdk = require.resolve('openclaw/plugin-sdk/runtime-config-snapshot');
    args = ['--input-type=module', '-e', subscriptionInventoryProgram(false),
      pathToFileURL(sdk).href, pathToFileURL(configSdk).href];
    const { default: JSON5 } = await import('json5');
    config = JSON5.parse(await fs.readFile(configPath, 'utf8'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(native ? 'openclaw' : process.execPath, args, {
      env: { ...process.env, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_STATE_DIR: path.dirname(configPath),
        OPENCLAW_AGENT_DIR: path.join(path.dirname(configPath), 'agents/main/agent') },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), native ? 60_000 : 30_000);
    child.stdout.on('data', chunk => { output += String(chunk); if (output.length > 2_000_000) child.kill('SIGKILL'); });
    child.once('error', () => { clearTimeout(timer); reject(new Error('SUBSCRIPTION_INVENTORY_READ_FAILED')); });
    child.once('close', code => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error();
        const line = output.split('\n').find(line => line.startsWith('SUBSCRIPTION_INVENTORY '));
        resolve(subscriptionInventorySchema.parse(JSON.parse(line?.slice(23) ?? '')));
      } catch { reject(new Error('SUBSCRIPTION_INVENTORY_READ_FAILED')); }
    });
    child.stdin.on('error', () => { /* sanitized close owns failure */ });
    child.stdin.end(JSON.stringify({ ...input, revision: pool.revision, config }));
  });
}
