import http from "node:http";
import { expect, it } from "vitest";
import { withInboxModelBridge } from "./modelBridge.js";

const model = "openrouter/free";
function ask(socketPath: string, body: unknown, path = "/v1/chat/completions") {
  return new Promise<{ status?: number; body: string }>((ok, fail) => {
    const req = http.request({ socketPath, path, method: "POST" }, (res) => {
      res.setEncoding("utf8");
      let data = "";
      res.on("data", (s: string) => {
        data += s;
      });
      res.on("end", () => ok({ status: res.statusCode, body: data }));
    });
    req.on("error", fail);
    req.end(JSON.stringify(body));
  });
}
it("pins the model, exposes no tools or arbitrary target, budgets one call, and only returns text", async () => {
  let calls = 0;
  const post: typeof fetch = (url, req) => {
    calls++;
    expect(url).toBe(
      "http://127.0.0.1:18080/provider-proxy/openrouter/api/v1/chat/completions",
    );
    if (typeof req?.body !== "string") throw Error("expected JSON request");
    expect(JSON.parse(req.body)).toEqual({
      model: "openrouter/openrouter/free",
      messages: [],
      stream: false,
      max_tokens: 2048,
    });
    return Promise.resolve(
      Response.json({
        choices: [
          {
            message: { role: "assistant", content: "answer" },
            finish_reason: "stop",
          },
        ],
      }),
    );
  };
  await withInboxModelBridge(
    model,
    async (sock) => {
      expect((await ask(sock, {}, "/elsewhere")).status).toBe(404);
      expect((await ask(sock, { model: "wrong", messages: [] })).status).toBe(
        400,
      );
      const r = await ask(sock, {
        model,
        messages: [],
        stream: true,
        tools: [{ function: { name: "ignored" } }],
      });
      expect(r.status).toBe(200);
      expect(r.body).toContain("answer");
      expect((await ask(sock, { model, messages: [] })).status).toBe(409);
    },
    post,
  );
  expect(calls).toBe(1);
});
it("never delivers a model tool-call as an answer", async () => {
  await withInboxModelBridge(
    model,
    async (sock) => {
      expect((await ask(sock, { model, messages: [] })).status).toBe(502);
    },
    () =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              message: { role: "assistant", content: "x", tool_calls: [{}] },
              finish_reason: "stop",
            },
          ],
        }),
      ),
  );
});
