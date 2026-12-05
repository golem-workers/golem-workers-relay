import { it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inboxReceipt, inboxRequest } from "./receipt.js";
it("runs one admitted turn, reconciles by ID and never replays uncertainty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inbox-"));
  let calls = 0;
  const run = async (t: string) => {
    await Promise.resolve();
    calls++;
    if (t === "uncertain") throw Error();
    return "ok";
  };
  const submit = (id: string, t: string) =>
    inboxReceipt(
      inboxRequest.parse({
        messageId: id,
        input: {
          kind: "inbox",
          mode: "submit",
          execution: "agent-session-v1",
          text: t,
        },
      }),
      dir,
      run,
    );
  const status = (id: string) =>
    inboxReceipt(
      inboxRequest.parse({
        messageId: id,
        input: { kind: "inbox", mode: "status" },
      }),
      dir,
      run,
    );
  try {
    await Promise.all([submit("a", "hello"), submit("a", "hello")]);
    expect(await status("a")).toEqual({
      messageId: "a",
      state: "answered",
      answer: "ok",
    });
    expect((await submit("a", "changed")).state).toBe("unknown");
    await submit("b", "uncertain");
    expect((await submit("b", "uncertain")).state).toBe("unknown");
    expect(calls).toBe(2);
    expect(
      inboxRequest.safeParse({
        messageId: "x",
        input: {
          kind: "inbox",
          mode: "submit",
          execution: "agent-session-v1",
          text: "hello",
          sessionKey: "main",
        },
      }).success,
    ).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
