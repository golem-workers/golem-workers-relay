import {writeRuntimeAuthPool,writeRuntimeAuth} from '../../dist/agentControl/runtimeAuthWriter.js';import {prepareSubscriptionPool} from '../../dist/agentControl/openAiSubscriptionPool.js';
const configPath=process.env.OPENCLAW_CONFIG_PATH;
const m={accountId:'fixture',credentialVersion:1,enabled:true,credential:{type:'oauth',provider:'openai',access:'synthetic-refresh-v1',refresh:'not-for-distribution',accountId:'fixture-account',expires:4700000000000}};
await writeRuntimeAuth({configPath,clearOAuth:true});console.log('single-clear ok');
const st=prepareSubscriptionPool(null,1,[m]);await writeRuntimeAuthPool({configPath,state:st,members:[m]});console.log('pool-write ok');await writeRuntimeAuthPool({configPath,state:st,members:[m],reconcileOnly:true});console.log('pool-readback ok');
const empty=prepareSubscriptionPool(st,2,[]);await writeRuntimeAuthPool({configPath,state:empty,members:[]});console.log('remove ok');await writeRuntimeAuthPool({configPath,state:empty,members:[],reconcileOnly:true});console.log('remove-readback ok');
