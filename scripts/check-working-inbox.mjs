// Attended offline acceptance. Supply a test installation (not a running gateway).
// A real OpenClaw agent, its read tool and session store execute in a disposable
// home. The loopback model chooses its tool arguments from the conversation.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { sessionRunner } from "../dist/inbox/run.js";
import { inboxReceipt, inboxRequest } from "../dist/inbox/receipt.js";

const cli = process.argv[2];
if (!cli || !cli.startsWith("/"))
  throw Error("Supply the absolute test installation's openclaw.mjs");
const home = await mkdtemp(join(tmpdir(), "working-inbox-"));
const workspace = join(home, "workspace"),
  state = join(home, "state"),
  config = join(home, "config.json");
const report = "report-" + randomUUID() + ".txt",
  total = String(100000 + Math.floor(Math.random() * 800000));
const token = randomUUID() + randomUUID(),
  receipts = join(home, "receipts");
process.env.OPENCLAW_STATE_DIR = state;
let reads = 0,
  questions = 0;
const model = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  try {
    let buf = "";
    for await (const chunk of req) buf += chunk;
    const input = JSON.parse(buf),
      turns = input.messages,
      findName = JSON.stringify(turns.filter((x) => x.role === "user")).match(
        /report-[0-9a-f-]+\.txt/,
      )?.[0];
    const latest = JSON.stringify(
      turns.filter((x) => x.role === "user").at(-1),
    );
    let delta,
      finish = "stop";
    if (latest.includes("Remember the current report"))
      delta = { content: "Noted." };
    else {
      questions++;
      assert.equal(findName, report, "missing history");
      const result = turns.filter((x) => x.role === "tool").at(-1),
        extracted = JSON.stringify(result ?? {}).match(/TOTAL=(\d+)/)?.[1];
      if (extracted) delta = { content: extracted };
      else {
        assert.ok(
          input.tools.some((t) => t.function.name === "read"),
          "missing read tool",
        );
        reads++;
        finish = "tool_calls";
        delta = {
          tool_calls: [
            {
              index: 0,
              id: "read_report",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({ path: findName }),
              },
            },
          ],
        };
      }
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [d, f] of [
      [{ role: "assistant", ...delta }, null],
      [{}, finish],
    ])
      res.write(
        "data: " +
          JSON.stringify({
            id: "chatcmpl-demo",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta: d, finish_reason: f }],
          }) +
          "\n\n",
      );
    res.end("data: [DONE]\n\n");
  } catch (e) {
    console.error("fixture model:", e.message);
    res.writeHead(500).end();
  }
});
let child, exit;
try {
  await mkdir(workspace);
  await writeFile(join(workspace, report), "TOTAL=" + total);
  await new Promise((ok) => model.listen(0, "127.0.0.1", ok));
  const portProbe = createServer();
  await new Promise((ok) => portProbe.listen(0, "127.0.0.1", ok));
  const port = portProbe.address().port;
  await new Promise((ok) => portProbe.close(ok));
  await writeFile(
    config,
    JSON.stringify({
      gateway: {
        mode: "local",
        bind: "loopback",
        port,
        auth: { mode: "token", token },
      },
      agents: {
        defaults: {
          workspace,
          skipBootstrap: true,
          model: { primary: "fixture/fixture" },
        },
      },
      tools: { allow: ["read"], fs: { workspaceOnly: true } },
      models: {
        providers: {
          fixture: {
            api: "openai-completions",
            apiKey: "offline",
            baseUrl: "http://127.0.0.1:" + model.address().port + "/v1",
            models: [
              {
                id: "fixture",
                name: "fixture",
                contextWindow: 128000,
                maxTokens: 2048,
              },
            ],
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  child = spawn(process.execPath, [resolve(cli), "gateway", "run"], {
    cwd: home,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: config,
      OPENCLAW_HOME: home,
      OPENCLAW_NO_BANNER: "1",
      TMPDIR: home,
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  exit = once(child, "exit");
  let ready = false;
  for (let i = 0; i < 120 && !ready && child.exitCode === null; i++) {
    await sleep(500);
    try {
      ready = (await fetch("http://127.0.0.1:" + port + "/readyz")).ok;
    } catch {}
  }
  assert.ok(ready, "disposable gateway not ready");
  const runner = sessionRunner(
    { url: "ws://127.0.0.1:" + port, token },
    "agent:main:main",
  );
  await runner("Remember the current report: " + report, "seed");
  const query = inboxRequest.parse({
    messageId: "ask",
    input: {
      kind: "inbox",
      mode: "submit",
      execution: "agent-session-v1",
      text: "What is the total in the current report?",
    },
  });
  const receipt = await inboxReceipt(query, receipts, runner);
  assert.equal(receipt.state, "answered");
  assert.equal(receipt.answer, total);
  const completedCalls = questions;
  assert.ok(completedCalls >= 2);
  assert.equal(reads, 1);
  let repeats = 0;
  assert.deepEqual(
    await inboxReceipt(query, receipts, async (...args) => {
      repeats++;
      return runner(...args);
    }),
    receipt,
  );
  assert.equal(repeats, 0);
  assert.equal(reads, 1);
  assert.equal(questions, completedCalls);
  console.log(
    "PASS: fixed working session recalled the random filename; real read returned the unknown total; repeated request did not execute again. Model: offline fixture. No VM wake or Telegram.",
  );
} finally {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    await exit;
    clearTimeout(timer);
  }
  model.closeAllConnections();
  await new Promise((ok) => model.close(ok));
  await rm(home, { recursive: true, force: true });
}
