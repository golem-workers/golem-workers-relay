import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const inboxRequest = z
  .object({
    messageId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    sentAtMs: z.number().int().optional(),
    input: z.discriminatedUnion("mode", [
      z
        .object({ kind: z.literal("inbox"), mode: z.literal("status") })
        .strict(),
      z
        .object({
          kind: z.literal("inbox"),
          mode: z.literal("submit"),
          execution: z.literal("agent-session-v1"),
          text: z
            .string()
            .min(1)
            .refine((t) => !!t.trim() && Buffer.byteLength(t) <= 8192),
        })
        .strict(),
    ]),
  })
  .strict();
type Req = z.infer<typeof inboxRequest>;
export async function inboxReceipt(
  req: Req,
  dir = "/var/lib/golem-inbox/receipts",
  run?: (t: string, id: string) => Promise<string>,
) {
  const { messageId, input } = req;
  const key = createHash("sha256").update(messageId).digest("hex");
  const file = join(dir, key);
  const read = async () => {
    try {
      return z
        .object({
          messageId: z.literal(messageId),
          state: z.literal("answered"),
          answer: z.string().min(1),
        })
        .strict()
        .parse(JSON.parse(await readFile(file + ".answer", "utf8")));
    } catch {
      return { messageId, state: "unknown" as const };
    }
  };
  if (input.mode === "status") return read();
  if (!run) throw Error("INBOX_RUNTIME_UNAVAILABLE");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // A durable exclusive marker precedes *any* model turn. Never replay a partial run.
  const digest = createHash("sha256").update(input.text).digest("hex");
  try {
    const marker = await open(file, "wx", 0o600);
    try {
      await marker.writeFile(digest);
      await marker.sync();
    } finally {
      await marker.close();
    }
    const parent = await open(dir, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    if ((await readFile(file, "utf8")) !== digest)
      return { messageId, state: "unknown" as const };
    return read();
  }
  try {
    const answer = await run(input.text, messageId);
    const result = { messageId, state: "answered" as const, answer };
    const h = await open(file + ".tmp", "wx", 0o600);
    try {
      await h.writeFile(JSON.stringify(result));
      await h.sync();
    } finally {
      await h.close();
    }
    await rename(file + ".tmp", file + ".answer");
    return result;
  } catch {
    return { messageId, state: "unknown" as const };
  }
}
