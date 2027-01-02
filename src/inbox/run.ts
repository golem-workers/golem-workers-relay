import { z } from "zod";
import {
  GatewayClient,
  type GatewayClientOptions,
} from "../openclaw/gatewayClient.js";

const session = z
  .string()
  .max(200)
  .regex(/^agent:[a-z0-9_-]+:[a-z0-9:_-]+$/);
type Client = Pick<GatewayClient, "start" | "stop" | "getHello" | "request">;
type Auth = Pick<GatewayClientOptions, "url" | "token" | "password">;

// Only the local operator can select the session. A sender supplies neither a
// route nor an owner identity. Never fall back to the relay's administrative
// gateway connection, a local model, another session, or a chat-history read.
export function sessionRunner(
  auth: Auth,
  configuredKey: string | undefined,
  connect: (options: GatewayClientOptions) => Client = (o) =>
    new GatewayClient(o),
) {
  return async (text: string, messageId: string): Promise<string> => {
    const sessionKey = session.parse(configuredKey || "agent:main:inbox");
    const budget = ["agent:main:inbox", "agent:main:checker-maintenance"].includes(sessionKey) ? 600 : 90;
    const client = connect({
      ...auth,
      role: "operator",
      scopes: ["operator.write"],
      startupMaxAttempts: 1,
      connectReadyTimeoutMs: 5000,
    });
    const runId = "golem-inbox:" + messageId;
    try {
      await client.start();
      const grants = client.getHello()?.auth;
      if (
        grants?.role !== "operator" ||
        grants.scopes.length !== 1 ||
        grants.scopes[0] !== "operator.write"
      )
        throw Error("INBOX_GATEWAY_SCOPE_MISMATCH");
      const result = await client.request(
        "agent",
        {
          sessionKey,
          message: text,
          deliver: false,
          idempotencyKey: runId,
          timeout: budget,
        },
        { timeoutMs: budget * 1000 + 15000, waitForFinal: true },
      );
      const reply = z
        .object({
          status: z.literal("ok"),
          runId: z.literal(runId),
          result: z.object({
            meta: z.object({ aborted: z.boolean().optional() }).optional(),
            payloads: z.array(
              z.object({
                text: z.string().optional(),
                isError: z.boolean().optional(),
              }),
            ),
          }),
        })
        .parse(result).result;
      if (reply.meta?.aborted || reply.payloads.some((p) => p.isError))
        throw Error("INBOX_AGENT_ERROR");
      const answer = reply.payloads
        .map((p) => p.text)
        .filter(Boolean)
        .join("\n");
      if (!answer.trim() || Buffer.byteLength(answer) > 65536)
        throw Error("INBOX_ANSWER_INVALID");
      return answer;
    } finally {
      client.stop();
    }
  };
}
