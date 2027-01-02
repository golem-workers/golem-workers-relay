import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeRuntimeAuthPool, writeRuntimeAuth, readNativeAuthFacts } from '../../dist/agentControl/runtimeAuthWriter.js';
import { prepareSubscriptionPool } from '../../dist/agentControl/openAiSubscriptionPool.js';
import { writeSubscriptionPoolState } from '../../dist/agentControl/subscriptionPoolManager.js';
import { readSubscriptionRuntime } from '../../dist/openclaw/subscriptionRuntime.js';

const configPath = process.env.OPENCLAW_CONFIG_PATH;
const sessionKey = 'agent:main:pg-proof';
const member = { accountId: 'fixture', credentialVersion: 14, enabled: true, credential: {
  type: 'oauth', provider: 'openai', access: 'synthetic-v14', refresh: 'synthetic-refresh',
  accountId: 'fixture-account', expires: 4700000000000,
} };
await writeRuntimeAuth({ configPath, clearOAuth: true });
const before = prepareSubscriptionPool(null, 1, [member]);
await writeRuntimeAuthPool({ configPath, state: before, members: [member] });
await writeRuntimeAuthPool({ configPath, state: before, members: [member], reconcileOnly: true });
await writeSubscriptionPoolState(configPath, { ...before, phase: 'applied' });
assert.equal((await readSubscriptionRuntime({ configPath, sessionKey, prepare: true })).revision, 1);
console.log('PASS existing-session subscription preflight');

const rotated = { ...member, credentialVersion: 15, credential: { ...member.credential, access: 'synthetic-v15' } };
const after = prepareSubscriptionPool(before, 2, [rotated]);
await writeRuntimeAuthPool({ configPath, state: after, members: [rotated] });
await writeRuntimeAuthPool({ configPath, state: after, members: [rotated], reconcileOnly: true });
await writeSubscriptionPoolState(configPath, { ...after, phase: 'applied' });
assert.deepEqual(await readNativeAuthFacts(configPath), { subscription:true, apiKey:false, usableApiKey:false });
assert.equal((await readSubscriptionRuntime({ configPath, sessionKey:'agent:main:'+randomUUID(), prepare:true })).revision, 2);
const settled = await readSubscriptionRuntime({ configPath, sessionKey });
assert.equal(settled.sessionId, 'b80b417f-dd64-44e1-a35e-0b394438d8da');
assert(settled.rows.some(row => row.model === 'fixture-model' && row.total === 3));
assert(!JSON.stringify(settled).includes('synthetic-private-message'));
console.log('PASS v15 readback, fresh session and sanitized settled transcript');

const empty = prepareSubscriptionPool(after, 3, []);
await writeRuntimeAuthPool({ configPath, state: empty, members: [] });
await writeRuntimeAuthPool({ configPath, state: empty, members: [], reconcileOnly: true });
await writeSubscriptionPoolState(configPath, { ...empty, phase:'applied' });
await assert.rejects(readSubscriptionRuntime({configPath, sessionKey, prepare:true}), /OPENAI_SUBSCRIPTIONS_EXHAUSTED/);
console.log('PASS empty pool refuses before dispatch');
