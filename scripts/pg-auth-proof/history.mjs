// Run with the isolated environment and the projection returned by its Gateway.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {restoreReplyDeliveryMetadata} from '../../dist/openclaw/replyDeliveryMetadata.js';
import {readNewCompactionNoticeCandidates,markCompactionNoticeCandidatesDelivered} from '../../dist/openclaw/compactionNoticeScanner.js';
const history=JSON.parse(await fs.readFile(process.argv[2],'utf8'));
const msg=history.messages.find(m=>m.__openclaw?.runId==='proof-run');
assert.ok(msg);assert.equal(msg.openclawDelivery,undefined);
const selector={message:msg,sessionKey:'pg-proof',runId:'proof-run'};
assert.deepEqual((await restoreReplyDeliveryMetadata(selector)).openclawDelivery,{mediaUrls:['/synthetic/proof.md']});
await assert.rejects(restoreReplyDeliveryMetadata({...selector,runId:'wrong',message:{...msg,__openclaw:{...msg.__openclaw,runId:'wrong'}}}));
const scan={sessionKey:selector.sessionKey,scanStart:{sessionFile:null,lineCount:0,gatewayStartMs:msg.timestamp},history:async()=>history};
const notices=await readNewCompactionNoticeCandidates(scan);
assert.equal(notices.length,1);assert.equal(notices[0].text,'Session was just compacted.');
await markCompactionNoticeCandidatesDelivered({candidates:notices});
assert.deepEqual(await readNewCompactionNoticeCandidates(scan),[]);
console.log('PostgreSQL transcript metadata and compaction notice proof passed');
