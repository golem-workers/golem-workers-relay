import fs from 'node:fs/promises';
import {nativeAuthPluginPrograms} from '../dist/agentControl/runtimeAuthWriter.js';
import {subscriptionInventoryProgram} from '../dist/openclaw/subscriptionInventory.js';
import {subscriptionReaderProgram} from '../dist/openclaw/subscriptionRuntime.js';
const p=await nativeAuthPluginPrograms();
const src=`// Generated from runtimeAuthWriter; no runtime source evaluation.\nexport default {id:"golem-runtime-auth",name:"Golem managed authentication",register(api){api.registerCli(({program})=>{program.command("golem-runtime-auth <mode>").action(async mode=>{if(typeof process.getuid!=="function" || process.getuid()!==0 || !process.env.OPENCLAW_STATE_DIR || !process.env.OPENCLAW_AGENT_DIR || !process.env.OPENCLAW_CONFIG_PATH)process.exit(2);if(mode==="subscription-session"){
${subscriptionReaderProgram(true)}
}if(mode==="subscription-inventory"){
${subscriptionInventoryProgram(true)}
}if(mode==="reply"){
  let raw=""; for await(const chunk of process.stdin){raw+=chunk;if(raw.length>8192)throw Error("Invalid transcript selector");}
  const {sessionKey,runId,eventId}=JSON.parse(raw);
  if(typeof sessionKey!=="string"||!sessionKey.startsWith("agent:main:")||![runId,eventId].every(v=>typeof v==="string"&&v.length>0&&v.length<=512))throw Error("Invalid transcript selector");
  const sdk=await import("openclaw/plugin-sdk/session-transcript-runtime");
  const scope={agentId:"main",sessionKey,env:process.env};
  const store=await import("openclaw/plugin-sdk/session-store-runtime");
  const entry=(await store.listSessionEntriesAsync({agentId:"main",env:process.env})).find(e=>e.sessionKey===sessionKey)?.entry;
  if(!entry?.sessionId)throw Error("Session not found");
  const rows=await sdk.readSessionTranscriptEvents({...scope,sessionId:entry.sessionId,maxEventBytes:4194304});
  const matches=rows.map(row=>row.event??row).filter(e=>e.id===eventId);
  const msg=matches[0]?.message;
  if(matches.length!==1||msg?.role!=="assistant"||msg.__openclaw?.runId!==runId)throw Error("Transcript identity mismatch");
  console.log("GOLEM_REPLY:"+JSON.stringify(msg.openclawDelivery??null));return;
}if(mode==="facts"){
  const sdk=await import("openclaw/plugin-sdk/provider-auth");
  const store=await sdk.ensureAuthProfileStoreAsync(process.env.OPENCLAW_AGENT_DIR,{readOnly:true,syncExternalCli:false,allowKeychainPrompt:false,config:api.config});
  const profiles=Object.values(store.profiles),keys=profiles.filter(c=>c.type==="api_key" && ["codex","openai","openai-codex"].includes(c.provider));
  const sub=profiles.some(c=>c.type==="oauth" && ["openai","openai-codex"].includes(c.provider) && !["chatgpt-identity","chatgpt-token-sharing"].includes(c.authFlow));
  console.log("GOLEM_AUTH_FACTS:"+Number(sub)+Number(keys.length>0)+Number(keys.some(c=>typeof c.key==="string" && c.key.trim().length>0)));return;
}if(mode==="pool"){\n${p.pool}\n}else if(mode==="single"){\n${p.single}\n}else process.exit(2);});},{descriptors:[{name:"golem-runtime-auth",description:"Apply a managed credential operation from stdin",hasSubcommands:false}]});}};\n`;
await fs.writeFile(new URL('../tools/pg-auth-cli/index.js',import.meta.url),src);
