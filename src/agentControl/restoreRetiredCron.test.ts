import { beforeEach, describe, expect, it, vi } from "vitest";
import { restoreRetiredCron } from "./restoreRetiredCron.js";
const pool = vi.hoisted(() => vi.fn());
vi.mock("./subscriptionPoolManager.js", () => ({
  readSubscriptionPoolState: pool,
}));
const action = {
  kind: "cron.account.restore" as const,
  jobId: "job",
  expectedRevision: "rev",
  createdAtMs: 1,
  disabledAtMs: 20,
  poolRevision: 4,
  accountId: "new",
  credentialVersion: 3,
};
const old = {
  id: "job",
  createdAtMs: 1,
  updatedAtMs: 20,
  enabled: false,
  reauthorizationRequired: true,
  configRevision: "rev",
  schedule: { kind: "cron", tz: "UTC" },
  sessionTarget: "isolated",
  payload: {
    kind: "agentTurn",
    model: "openai/model@openai:golem-old",
    message: "task",
  },
  delivery: { channel: "telegram" },
  state: { autoDisabled: { reason: "account-unavailable", atMs: 20 } },
};
describe("restore an account-retired job", () => {
  beforeEach(() =>
    pool.mockResolvedValue({
      phase: "applied",
      revision: 4,
      members: [
        {
          enabled: true,
          accountId: "new",
          profileId: "openai:golem-new",
          credentialVersion: 3,
        },
      ],
    }),
  );
  it("rebinds to an authorized replacement in one conditional edit and verifies the future schedule", async () => {
    const restored = {
      ...old,
      reauthorizationRequired: false,
      enabled: true,
      payload: { ...old.payload, model: "openai/model@openai:golem-new" },
      state: { nextRunAtMs: Date.now() + 60000 },
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(old)
      .mockResolvedValueOnce({})
      .mockResolvedValue(restored);
    expect(
      (await restoreRetiredCron(action, "unused", { request })).status,
    ).toBe("restored");
    expect(request.mock.calls[1]).toEqual([
      "cron.update",
      {
        id: "job",
        expectedConfigRevision: "rev",
        patch: {
          enabled: true,
          payload: { kind: "agentTurn", model: restored.payload.model },
        },
      },
    ]);
    expect(
      (await restoreRetiredCron(action, "unused", { request })).status,
    ).toBe("unchanged");
    expect(
      request.mock.calls.filter(([m]) => m === "cron.update"),
    ).toHaveLength(1);
  });
  it.each([
    { configRevision: "operator-edit" },
    { updatedAtMs: 21 },
    { state: {} },
    { enabled: true },
    { deleteAfterRun: true },
    { createdAtMs: 2 },
  ])("preserves manual change or obsolete identity %o", async (change) => {
    const request = vi.fn().mockResolvedValue({ ...old, ...change });
    expect(
      (await restoreRetiredCron(action, "unused", { request })).status,
    ).toBe("unchanged");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("refuses a stale pool revision", async () => {
    pool.mockResolvedValue(null);
    const request = vi.fn().mockResolvedValue(old);
    await expect(
      restoreRetiredCron(action, "unused", { request }),
    ).rejects.toThrow("ASSIGNMENT_CHANGED");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("never reports success without readback", async () => {
    const request = vi.fn().mockResolvedValue(old);
    await expect(
      restoreRetiredCron(action, "unused", { request }),
    ).rejects.toThrow("READBACK_FAILED");
  });
});
