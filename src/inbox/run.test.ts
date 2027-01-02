import { expect, it, vi } from "vitest";
import { sessionRunner } from "./run.js";
const response = {
  status: "ok",
  runId: "golem-inbox:one",
  result: { payloads: [{ text: "report: 37" }] },
};
function fixture(scopes = ["operator.write"], result: unknown = response) {
  const request = vi.fn().mockResolvedValue(result),
    stop = vi.fn();
  const connect = vi.fn(() => ({
    start: vi.fn(),
    stop,
    request,
    getHello: () => ({
      type: "hello-ok" as const,
      protocol: 4,
      policy: { tickIntervalMs: 1000 },
      auth: { role: "operator", scopes },
    }),
  }));
  return {
    request,
    stop,
    connect,
    run: sessionRunner({ url: "ws://localhost" }, "agent:main:main", connect),
  };
}
it("sends one non-owner turn to the pinned working session and consumes its correlated final only", async () => {
  const f = fixture();
  expect(await f.run("summarize the report", "one")).toBe("report: 37");
  expect(f.connect).toHaveBeenCalledWith(
    expect.objectContaining({ scopes: ["operator.write"] }),
  );
  expect(f.request).toHaveBeenCalledExactlyOnceWith(
    "agent",
    {
      sessionKey: "agent:main:main",
      message: "summarize the report",
      deliver: false,
      idempotencyKey: "golem-inbox:one",
      timeout: 90,
    },
    expect.objectContaining({ waitForFinal: true }),
  );
  expect(f.stop).toHaveBeenCalledOnce();
});
it("fails closed on scope expansion, wrong correlation, or an invalid local destination", async () => {
  const f = fixture(["operator.admin"]);
  await expect(f.run("hello", "one")).rejects.toThrow();
  expect(f.request).not.toHaveBeenCalled();
  await expect(
    fixture(undefined, { ...response, runId: "other" }).run("hello", "one"),
  ).rejects.toThrow();
  await expect(
    sessionRunner(
      { url: "ws://localhost" },
      "invalid",
      f.connect,
    )("hello", "one"),
  ).rejects.toThrow();
});
it.each([undefined, ""])(
  "uses a separate Inbox session without an override (%s)",
  async (key) => {
    const f = fixture();
    await sessionRunner(
      { url: "ws://localhost" },
      key,
      f.connect,
    )("hello", "one");
    expect(f.request).toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({
        sessionKey: "agent:main:inbox",
        timeout: 600,
        deliver: false,
      }),
      expect.anything(),
    );
  },
);
it("allows a late correlated maintenance answer without a second turn", async () => {
  const f = fixture();
  const run = sessionRunner({ url: "ws://localhost" }, "agent:main:checker-maintenance", f.connect);
  await expect(run("audit", "one")).resolves.toBe("report: 37");
  expect(f.request).toHaveBeenCalledExactlyOnceWith(
    "agent", expect.objectContaining({ timeout: 600, deliver: false }),
    { timeoutMs: 615000, waitForFinal: true },
  );
});
