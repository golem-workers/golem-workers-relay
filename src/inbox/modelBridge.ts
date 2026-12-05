import http from "node:http";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { randomUUID } from "node:crypto";
// Only model inference. Never proxy a caller-supplied path, headers, model or other relay tools.
export async function withInboxModelBridge<T>(
  model: string,
  operation: (socket: string) => Promise<T>,
  post: typeof fetch = fetch,
) {
  const dir = await mkdtemp(join(tmpdir(), "gw-inbox-"));
  const socket = join(dir, "model.sock");
  let used = false;
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const b of req) {
        const buf = Buffer.from(b as Uint8Array);
        bytes += buf.length;
        if (bytes > 262144) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(buf);
      }
      const raw = JSON.parse(Buffer.concat(chunks).toString()) as Record<
        string,
        unknown
      >;
      if (raw.model !== model || !Array.isArray(raw.messages)) {
        res.writeHead(400).end();
        return;
      }
      if (used) {
        res.writeHead(409).end();
        return;
      }
      used = true;
      // OpenClaw advertises catalog meta-tools even with tools.deny=["*"]. Do not
      // forward tool schemas or caller parameters. Return *only* validated plain text.
      const resp = await post(
        "http://127.0.0.1:18080/provider-proxy/openrouter/api/v1/chat/completions",
        {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            // The local provider proxy strips one transport prefix before metering.
            // Preserve the full upstream slug, including OpenRouter-owned slugs.
            model: "openrouter/" + model,
            messages: raw.messages,
            stream: false,
            max_tokens: 2048,
          }),
          signal: AbortSignal.timeout(90000),
        },
      );
      if (!resp.ok || !resp.body) {
        await resp.body?.cancel();
        res.writeHead(502).end();
        return;
      }
      const reader = resp.body.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const frame: { done: boolean; value?: Uint8Array } =
            await reader.read();
          const { value, done } = frame;
          if (done) break;
          if (!value) throw Error("Incomplete completion");
          size += value.byteLength;
          if (size > 262144) {
            await reader.cancel();
            throw Error("Oversized completion");
          }
          parts.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const c = z
        .object({
          choices: z.tuple([
            z.object({
              finish_reason: z.literal("stop"),
              message: z.object({
                role: z.literal("assistant"),
                content: z.string().min(1),
                tool_calls: z.never().optional(),
                function_call: z.never().optional(),
              }),
            }),
          ]),
        })
        .parse(JSON.parse(Buffer.concat(parts).toString()));
      const content = c.choices[0].message.content;
      if (Buffer.byteLength(content) > 65536) throw Error("Oversized answer");
      const common = {
        id: "inbox-" + randomUUID(),
        model,
        created: Math.floor(Date.now() / 1000),
      };
      if (raw.stream !== true) {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              ...common,
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: { role: "assistant", content },
                },
              ],
            }),
          );
        return;
      }
      const frame = (
        delta: Record<string, string>,
        finish_reason: string | null = null,
      ) =>
        "data: " +
        JSON.stringify({
          ...common,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n";
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(
          frame({ role: "assistant", content }) +
            frame({}, "stop") +
            "data: [DONE]\n\n",
        );
    })().catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });
  try {
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(socket, ok);
    });
    // Parent directory is 0700. Only this one socket inode is mounted in the container.
    await chmod(socket, 0o666);
    return await operation(socket);
  } finally {
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((ok) => server.close(() => ok()));
    await rm(dir, { recursive: true, force: true });
  }
}
