// Real OpenClaw process, synthetic model frames: no paid LLM, primary agent or customer traffic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { runInbox } from "../dist/inbox/run.js";
import { inboxReceipt } from "../dist/inbox/receipt.js";
const marker = "inbox-" + randomUUID(),
  id = randomUUID();
let calls = 0;
process.env.GOLEM_INBOX_MODEL = "fixture/chat";
const model = async (url, request) => {
  assert.equal(
    url,
    "http://127.0.0.1:18080/provider-proxy/openrouter/api/v1/chat/completions",
  );
  const body = JSON.parse(request.body);
  assert.equal(body.model, "openrouter/fixture/chat");
  assert.equal(body.tools, undefined);
  assert.ok(JSON.stringify(body.messages).includes(marker));
  calls++;
  const text = "confirmed " + marker;
  const common = {
    id: "completion-fixture",
    created: Math.floor(Date.now() / 1000),
    model: "fixture/chat",
  };
  if (!body.stream)
    return Response.json({
      ...common,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
    });
  const frame = (delta, finish_reason = null) =>
    "data: " +
    JSON.stringify({
      ...common,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    "\n\n";
  return new Response(
    frame({ role: "assistant", content: text }) +
      frame({}, "stop") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
};
const dir = await mkdtemp(join(tmpdir(), "inbox-receipt-"));
try {
  const req = {
    messageId: id,
    input: { kind: "inbox", mode: "submit", text: "Respond with " + marker },
  };
  const output = await inboxReceipt(req, dir, (t) => runInbox(t, model));
  assert.equal(
    output.state,
    "answered",
    "agent did not produce confirmed output; model calls=" + calls,
  );
  assert.equal(output.answer, "confirmed " + marker);
  assert.deepEqual(
    await inboxReceipt(req, dir, (t) => runInbox(t, model)),
    output,
  );
  assert.equal(calls, 1);
  console.log(
    "PASS isolated OpenClaw CLI: fixture model received one inference request, no tools, marker returned, duplicate resolved from receipt",
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
