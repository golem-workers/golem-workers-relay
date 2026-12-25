// Generated from runtimeAuthWriter; no runtime source evaluation.
export default {id:"golem-runtime-auth",name:"Golem managed authentication",register(api){api.registerCli(({program})=>{program.command("golem-runtime-auth <mode>").action(async mode=>{if(typeof process.getuid!=="function" || process.getuid()!==0 || !process.env.OPENCLAW_STATE_DIR || !process.env.OPENCLAW_AGENT_DIR || !process.env.OPENCLAW_CONFIG_PATH)process.exit(2);if(mode==="subscription-session"){

let stage="input";
try {
 let raw=""; for await(const chunk of process.stdin) { if(raw.length+chunk.length>4194304)throw Error(); raw+=chunk; }
 const input=JSON.parse(raw);
 input.config=api.config; const auth=await import("openclaw/plugin-sdk/provider-auth"); const sdk=await import("openclaw/plugin-sdk/session-store-runtime");
 const scope={agentId:"main",env:process.env,sessionKey:input.sessionKey,readConsistency:"latest"};
 const read=()=>sdk.getSessionEntryAsync ? sdk.getSessionEntryAsync(scope) : sdk.getSessionEntry(scope);
 stage="session-read"; let entry=await read(); let clearedAutoPin=false;
 if(input.prepare) {
  stage="auth-read"; const store=auth.ensureAuthProfileStoreAsync
   ? await auth.ensureAuthProfileStoreAsync(process.env.OPENCLAW_AGENT_DIR,{readOnly:true,syncExternalCli:false,allowKeychainPrompt:false})
   : auth.ensureAuthProfileStore(process.env.OPENCLAW_AGENT_DIR,{readOnly:true,syncExternalCli:false,allowKeychainPrompt:false});
  const now=Date.now();
  const model=entry?.modelOverride??entry?.model??String(input.config.agents?.defaults?.model?.primary??"").split("/").slice(1).join("/");
  const blocked=id=>{
   const stats=store.usageStats?.[id];
   const otherModel=stats?.cooldownModel && stats.cooldownModel!==model && ["rate_limit","timeout"].includes(stats.cooldownReason);
   return stats?.blockedUntil>now || stats?.disabledUntil>now || (!otherModel && stats?.cooldownUntil>now);
  };
  const eligible=input.pool.members.some(m=>m.enabled && store.profiles[m.profileId]?.type==="oauth" &&
   ["openai","openai-codex"].includes(store.profiles[m.profileId]?.provider) && !blocked(m.profileId));
  // OpenClaw can probe the least-cooled profile when all candidates are blocked.
  // Pool policy deliberately refuses that probe instead of forwarding the request.
  if(!eligible) { stage="all-exhausted"; throw new Error(); }
  const id=entry?.authProfileOverride;
  const member=input.pool.members.find(m=>m.profileId===id);
  const managed=input.pool.managedProfileIds.includes(id);
  if(entry?.authProfileOverrideSource==="auto" && managed && (!member?.enabled || !store.profiles[id] || blocked(id))) {
   const expected=entry;
   stage="session-patch"; await sdk.patchSessionEntry({...scope,preserveActivity:true,requireWriteSuccess:true,update:current=>
    current.sessionId===expected.sessionId && current.authProfileOverride===id && current.authProfileOverrideSource==="auto"
     ? {authProfileOverride:undefined,authProfileOverrideSource:undefined,authProfileOverrideCompactionCount:undefined} : null});
   entry=await read(); clearedAutoPin=entry?.authProfileOverride!==id;
  }
 }
 stage="transcript"; const events=!input.prepare && entry?.sessionId ? (await (await import("openclaw/plugin-sdk/session-transcript-runtime")).readSessionTranscriptEvents({...scope,sessionId:entry.sessionId,maxEventBytes:4194304})).map(row=>row.event??row) : [];

 const {createHash}=await import('node:crypto');
 function mirrorKey(sessionId,m){
   const run=m.__openclaw;
   return m.provider==='openai'&&run?.mirrorOrigin==='codex-app-server'&&typeof run.runId==='string'&&run.runId
     ? createHash('sha256').update(sessionId+'\0'+run.runId).digest('hex') : undefined;
 }

 const rows=[];
 for(const e of events) {
  const m=e.message; const u=m?.usage;
  if(m?.role!=="assistant" || !["openai","openai-codex","codex","codex-cli"].includes(m.provider) || !u || !e.id || u.usageReport?.state==="unavailable" || typeof u.totalTokens!=="number") continue;
  rows.push({windowKey:mirrorKey(entry.sessionId,m),messageId:e.id,at:e.timestamp,model:m.model??"unknown",input:u.input??u.inputTokens??0,output:u.output??u.outputTokens??0,
   cacheRead:u.cacheRead??u.cacheReadTokens??0,cacheWrite:u.cacheWrite??u.cacheWriteTokens??0,total:u.totalTokens,stopReason:m.stopReason});
 }
 if(rows.length>2000) throw new Error("SUBSCRIPTION_TRANSCRIPT_LIMIT");
 const profileId=input.pool.managedProfileIds.includes(entry?.authProfileOverride) ? entry.authProfileOverride : undefined;
 console.log("SUBSCRIPTION_SNAPSHOT "+JSON.stringify({observedAtMs:Date.now(),sessionId:entry?.sessionId,profileId,source:entry?.authProfileOverrideSource,
  activeRunId:entry?.activeWriterRunId,clearedAutoPin,revision:input.pool.revision,rows}));
 return;
} catch { console.log("SUBSCRIPTION_SNAPSHOT "+JSON.stringify({stage})); process.exit(1); }

}if(mode==="subscription-inventory"){

try {
 let raw='';for await(const chunk of process.stdin){raw+=chunk;if(raw.length>16777216)throw Error();}
 const input=JSON.parse(raw);
 input.config=api.config;const sdk=await import("openclaw/plugin-sdk/session-store-runtime");
 const ids=new Set(['main',...(input.config.agents?.list??[]).map(a=>a.id).filter(id=>typeof id==='string'&&/^[a-zA-Z0-9_-]+$/.test(id))]);

 const {createHash}=await import('node:crypto');
 function mirrorKey(sessionId,m){
   const run=m.__openclaw;
   return m.provider==='openai'&&run?.mirrorOrigin==='codex-app-server'&&typeof run.runId==='string'&&run.runId
     ? createHash('sha256').update(sessionId+'\0'+run.runId).digest('hex') : undefined;
 }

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
 return;
}catch{process.exit(1);}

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
}if(mode==="pool"){

let failureExit = 4;
try {
 let raw = ""; for await (const chunk of process.stdin) { if (raw.length + chunk.length > 4194304) process.exit(2); raw += chunk; }
 const input = JSON.parse(raw); input.runtimeConfig = api.config;
 const { isDeepStrictEqual } = await import("node:util");
 const { updateAuthProfileStoreWithLock, ensureAuthProfileStoreAsync, ensureAuthProfileStore } = await import("openclaw/plugin-sdk/provider-auth");
 failureExit = 5;
 const { listSessionEntries, patchSessionEntry } = await import("openclaw/plugin-sdk/session-store-runtime");
 failureExit = 6;
 const { setRuntimeConfigSnapshot } = await import("openclaw/plugin-sdk/runtime-config-snapshot");
 failureExit = 7;
 const { listAgentIds, resolveAgentDir } = await import("openclaw/plugin-sdk/agent-scope-runtime");
 failureExit = 10;
 // Native OpenClaw CLI already owns the admitted runtime snapshot.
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
  (function updateSubscriptionPoolStore(store, state, members) {
    // Eliminate aliases of an explicitly adopted account: an old profile must
    // not retain refresh custody or become selectable through a session pin.
    // Unknown subscription profiles are not silently deleted or imported.
    const aliases = [];
    for (const [id, value] of Object.entries(store.profiles)) {
        const credential = value;
        // The runtime accepts token profiles on the ChatGPT route too. Preserve
        // them, but refuse activating a pool beside an unowned subscription source:
        // a stale-order repair or explicit pin must not select an unassigned account.
        if (credential?.type === "token" && ["openai", "openai-codex"].includes(credential.provider ?? ""))
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly remove or migrate OpenAI token profiles before enabling the pool.");
        if (state.managedProfileIds.includes(id) ||
            credential?.type !== "oauth" ||
            !["openai", "openai-codex"].includes(credential.provider ?? ""))
            continue;
        const index = members.findIndex((m) => Boolean(m.credential.accountId) &&
            m.credential.accountId === credential.accountId);
        if (index < 0)
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly adopt existing subscription profiles before enabling the pool.");
        aliases.push([id, state.members[index].profileId]);
    }
    for (const [alias, target] of aliases) {
        if (store.usageStats?.[alias] && !store.usageStats[target])
            store.usageStats[target] = store.usageStats[alias];
        if (store.lastGood?.openai === alias)
            store.lastGood.openai = target;
        delete store.profiles[alias];
        if (store.usageStats)
            delete store.usageStats[alias];
    }
    const retained = new Set(state.members.filter((m) => m.enabled).map((m) => m.profileId));
    for (const id of state.managedProfileIds)
        if (!retained.has(id)) {
            delete store.profiles[id];
            if (store.usageStats)
                delete store.usageStats[id];
        }
    // Refresh custody belongs to the backend's per-account lease. Distributing a
    // rotating refresh token to N machines lets one machine invalidate every
    // other copy. Access-only OAuth remains an OAuth subscription route; once it
    // expires the runtime fails closed until the next acknowledged refresh.
    // The shared machine store is inherited even by the main agent. Access-only
    // profiles must be portable or a fresh native agent sees no subscription.
    // No refresh custody is inherited; removal stays authoritative in this store.
    for (const [index, member] of members.entries()) {
        if (member.enabled)
            store.profiles[state.members[index].profileId] = {
                ...member.credential,
                refresh: "",
                copyToAgents: true,
            };
    }
    const enabled = state.members
        .filter((m) => m.enabled)
        .map((m) => m.profileId);
    store.order = { ...store.order, openai: enabled };
    if (store.lastGood?.openai && !enabled.includes(store.lastGood.openai))
        delete store.lastGood.openai;
})(structuredClone(store), input.state, input.members);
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
    (function updateSubscriptionPoolStore(store, state, members) {
    // Eliminate aliases of an explicitly adopted account: an old profile must
    // not retain refresh custody or become selectable through a session pin.
    // Unknown subscription profiles are not silently deleted or imported.
    const aliases = [];
    for (const [id, value] of Object.entries(store.profiles)) {
        const credential = value;
        // The runtime accepts token profiles on the ChatGPT route too. Preserve
        // them, but refuse activating a pool beside an unowned subscription source:
        // a stale-order repair or explicit pin must not select an unassigned account.
        if (credential?.type === "token" && ["openai", "openai-codex"].includes(credential.provider ?? ""))
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly remove or migrate OpenAI token profiles before enabling the pool.");
        if (state.managedProfileIds.includes(id) ||
            credential?.type !== "oauth" ||
            !["openai", "openai-codex"].includes(credential.provider ?? ""))
            continue;
        const index = members.findIndex((m) => Boolean(m.credential.accountId) &&
            m.credential.accountId === credential.accountId);
        if (index < 0)
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly adopt existing subscription profiles before enabling the pool.");
        aliases.push([id, state.members[index].profileId]);
    }
    for (const [alias, target] of aliases) {
        if (store.usageStats?.[alias] && !store.usageStats[target])
            store.usageStats[target] = store.usageStats[alias];
        if (store.lastGood?.openai === alias)
            store.lastGood.openai = target;
        delete store.profiles[alias];
        if (store.usageStats)
            delete store.usageStats[alias];
    }
    const retained = new Set(state.members.filter((m) => m.enabled).map((m) => m.profileId));
    for (const id of state.managedProfileIds)
        if (!retained.has(id)) {
            delete store.profiles[id];
            if (store.usageStats)
                delete store.usageStats[id];
        }
    // Refresh custody belongs to the backend's per-account lease. Distributing a
    // rotating refresh token to N machines lets one machine invalidate every
    // other copy. Access-only OAuth remains an OAuth subscription route; once it
    // expires the runtime fails closed until the next acknowledged refresh.
    // The shared machine store is inherited even by the main agent. Access-only
    // profiles must be portable or a fresh native agent sees no subscription.
    // No refresh custody is inherited; removal stays authoritative in this store.
    for (const [index, member] of members.entries()) {
        if (member.enabled)
            store.profiles[state.members[index].profileId] = {
                ...member.credential,
                refresh: "",
                copyToAgents: true,
            };
    }
    const enabled = state.members
        .filter((m) => m.enabled)
        .map((m) => m.profileId);
    store.order = { ...store.order, openai: enabled };
    if (store.lastGood?.openai && !enabled.includes(store.lastGood.openai))
        delete store.lastGood.openai;
})(expected, input.state, input.members);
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
   (function updateSubscriptionPoolStore(store, state, members) {
    // Eliminate aliases of an explicitly adopted account: an old profile must
    // not retain refresh custody or become selectable through a session pin.
    // Unknown subscription profiles are not silently deleted or imported.
    const aliases = [];
    for (const [id, value] of Object.entries(store.profiles)) {
        const credential = value;
        // The runtime accepts token profiles on the ChatGPT route too. Preserve
        // them, but refuse activating a pool beside an unowned subscription source:
        // a stale-order repair or explicit pin must not select an unassigned account.
        if (credential?.type === "token" && ["openai", "openai-codex"].includes(credential.provider ?? ""))
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly remove or migrate OpenAI token profiles before enabling the pool.");
        if (state.managedProfileIds.includes(id) ||
            credential?.type !== "oauth" ||
            !["openai", "openai-codex"].includes(credential.provider ?? ""))
            continue;
        const index = members.findIndex((m) => Boolean(m.credential.accountId) &&
            m.credential.accountId === credential.accountId);
        if (index < 0)
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly adopt existing subscription profiles before enabling the pool.");
        aliases.push([id, state.members[index].profileId]);
    }
    for (const [alias, target] of aliases) {
        if (store.usageStats?.[alias] && !store.usageStats[target])
            store.usageStats[target] = store.usageStats[alias];
        if (store.lastGood?.openai === alias)
            store.lastGood.openai = target;
        delete store.profiles[alias];
        if (store.usageStats)
            delete store.usageStats[alias];
    }
    const retained = new Set(state.members.filter((m) => m.enabled).map((m) => m.profileId));
    for (const id of state.managedProfileIds)
        if (!retained.has(id)) {
            delete store.profiles[id];
            if (store.usageStats)
                delete store.usageStats[id];
        }
    // Refresh custody belongs to the backend's per-account lease. Distributing a
    // rotating refresh token to N machines lets one machine invalidate every
    // other copy. Access-only OAuth remains an OAuth subscription route; once it
    // expires the runtime fails closed until the next acknowledged refresh.
    // The shared machine store is inherited even by the main agent. Access-only
    // profiles must be portable or a fresh native agent sees no subscription.
    // No refresh custody is inherited; removal stays authoritative in this store.
    for (const [index, member] of members.entries()) {
        if (member.enabled)
            store.profiles[state.members[index].profileId] = {
                ...member.credential,
                refresh: "",
                copyToAgents: true,
            };
    }
    const enabled = state.members
        .filter((m) => m.enabled)
        .map((m) => m.profileId);
    store.order = { ...store.order, openai: enabled };
    if (store.lastGood?.openai && !enabled.includes(store.lastGood.openai))
        delete store.lastGood.openai;
})(store, input.state, input.members);
   return true;
  },
 });
 if (!updated) process.exit(3);
 failureExit = 18;
 for (const agentDir of agentDirs) {
  const actual = await readStore(agentDir, readOptions), expected = structuredClone(actual);
  (function updateSubscriptionPoolStore(store, state, members) {
    // Eliminate aliases of an explicitly adopted account: an old profile must
    // not retain refresh custody or become selectable through a session pin.
    // Unknown subscription profiles are not silently deleted or imported.
    const aliases = [];
    for (const [id, value] of Object.entries(store.profiles)) {
        const credential = value;
        // The runtime accepts token profiles on the ChatGPT route too. Preserve
        // them, but refuse activating a pool beside an unowned subscription source:
        // a stale-order repair or explicit pin must not select an unassigned account.
        if (credential?.type === "token" && ["openai", "openai-codex"].includes(credential.provider ?? ""))
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly remove or migrate OpenAI token profiles before enabling the pool.");
        if (state.managedProfileIds.includes(id) ||
            credential?.type !== "oauth" ||
            !["openai", "openai-codex"].includes(credential.provider ?? ""))
            continue;
        const index = members.findIndex((m) => Boolean(m.credential.accountId) &&
            m.credential.accountId === credential.accountId);
        if (index < 0)
            throw new Error("OPENAI_POOL_UNMANAGED_SUBSCRIPTION: explicitly adopt existing subscription profiles before enabling the pool.");
        aliases.push([id, state.members[index].profileId]);
    }
    for (const [alias, target] of aliases) {
        if (store.usageStats?.[alias] && !store.usageStats[target])
            store.usageStats[target] = store.usageStats[alias];
        if (store.lastGood?.openai === alias)
            store.lastGood.openai = target;
        delete store.profiles[alias];
        if (store.usageStats)
            delete store.usageStats[alias];
    }
    const retained = new Set(state.members.filter((m) => m.enabled).map((m) => m.profileId));
    for (const id of state.managedProfileIds)
        if (!retained.has(id)) {
            delete store.profiles[id];
            if (store.usageStats)
                delete store.usageStats[id];
        }
    // Refresh custody belongs to the backend's per-account lease. Distributing a
    // rotating refresh token to N machines lets one machine invalidate every
    // other copy. Access-only OAuth remains an OAuth subscription route; once it
    // expires the runtime fails closed until the next acknowledged refresh.
    // The shared machine store is inherited even by the main agent. Access-only
    // profiles must be portable or a fresh native agent sees no subscription.
    // No refresh custody is inherited; removal stays authoritative in this store.
    for (const [index, member] of members.entries()) {
        if (member.enabled)
            store.profiles[state.members[index].profileId] = {
                ...member.credential,
                refresh: "",
                copyToAgents: true,
            };
    }
    const enabled = state.members
        .filter((m) => m.enabled)
        .map((m) => m.profileId);
    store.order = { ...store.order, openai: enabled };
    if (store.lastGood?.openai && !enabled.includes(store.lastGood.openai))
        delete store.lastGood.openai;
})(expected, input.state, input.members);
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
 process.stdout.write('GOLEM_AUTH_APPLIED:'+input.ack+'\n'); return;
} catch (error) {
  const known = { SQLITE_BUSY: 11, SQLITE_LOCKED: 12, AUTH_PROFILE_MIGRATION_REQUIRED: 13, AUTH_PROFILE_STORE_UNREADABLE: 14, INVALID_SHARED_AUTH_STORE_OWNERSHIP: 15 };
  const code = error && typeof error === "object" && typeof error.code === "string" && Object.hasOwn(known, error.code) ? known[error.code] : failureExit;
  process.exit(code);
}

}else if(mode==="single"){

let failureExit = 4;
try {
  let raw = "";
  for await (const chunk of process.stdin) { if (raw.length + chunk.length > 4194304) process.exit(2); raw += chunk; }
  const input = JSON.parse(raw); input.runtimeConfig = api.config;
  const { updateAuthProfileStoreWithLock } = await import("openclaw/plugin-sdk/provider-auth");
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
  if (!updated) process.exit(3); process.stdout.write('GOLEM_AUTH_APPLIED:'+input.ack+'\n'); return;
} catch (error) {
  const known = { SQLITE_BUSY: 11, SQLITE_LOCKED: 12, AUTH_PROFILE_MIGRATION_REQUIRED: 13, AUTH_PROFILE_STORE_UNREADABLE: 14, INVALID_SHARED_AUTH_STORE_OWNERSHIP: 15 };
  const code = error && typeof error === "object" && typeof error.code === "string" && Object.hasOwn(known, error.code) ? known[error.code] : failureExit;
  process.exit(code);
}

}else process.exit(2);});},{descriptors:[{name:"golem-runtime-auth",description:"Apply a managed credential operation from stdin",hasSubcommands:false}]});}};
