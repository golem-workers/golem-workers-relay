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
      (
        await restoreRetiredCron(action, "unused", {
          request,
          getHello: () => ({ server: { version: "2026.11.12" } }),
        })
      ).status,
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
      (
        await restoreRetiredCron(action, "unused", {
          request,
          getHello: () => ({ server: { version: "2026.11.12" } }),
        })
      ).status,
    ).toBe("unchanged");
    expect(
      request.mock.calls.filter(([m]) => m === "cron.update"),
    ).toHaveLength(1);
  });
  it.each(["2026.12.6", "2026.11.12"])(
    "restores inherited-model isolated job on %s",
    async (version) => {
      const job = {
        ...old,
        payload: { kind: "agentTurn", message: "task" },
        state: {
          autoDisabled: { reason: "consecutive-failures", atMs: 20 },
          lastRunStatus: "error",
          lastError: "CRON_INFERENCE_ACCOUNT_RETIRED",
        },
      };
      const legacy = version === "2026.11.12";
      const payload = legacy
        ? { ...job.payload, model: "openai/example@openai:golem-new" }
        : job.payload;
      const request = vi.fn().mockResolvedValueOnce(job);
      if (legacy)
        request.mockResolvedValueOnce({
          defaultId: "main",
          agents: [{ id: "main", model: { primary: "openai/example" } }],
        });
      request.mockResolvedValueOnce({}).mockResolvedValueOnce({
        ...job,
        payload,
        enabled: true,
        reauthorizationRequired: false,
        state: { nextRunAtMs: Date.now() + 60000 },
      });
      expect(
        await restoreRetiredCron(action, "unused", {
          request,
          getHello: () => ({ server: { version } }),
        }),
      ).toMatchObject({ status: "restored" });
      expect(request).toHaveBeenCalledWith("cron.update", {
        id: "job",
        expectedConfigRevision: "rev",
        patch: {
          enabled: true,
          ...(legacy
            ? {
                payload: {
                  kind: "agentTurn",
                  model: "openai/example@openai:golem-new",
                },
              }
            : {}),
        },
      });
    },
  );
  it("does not revive unrelated consecutive failures", async () => {
    const request = vi.fn().mockResolvedValue({
      ...old,
      state: {
        autoDisabled: { reason: "consecutive-failures", atMs: 20 },
        lastRunStatus: "error",
        lastError: "network timeout",
      },
    });
    expect(
      await restoreRetiredCron(action, "unused", {
        request,
        getHello: () => ({ server: { version: "2026.12.6" } }),
      }),
    ).toMatchObject({ status: "unchanged" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("cron.get", { id: "job" });
  });
  it("does not edit on an unknown Gateway build", async () => {
    const request = vi.fn().mockResolvedValue(old);
    await expect(
      restoreRetiredCron(action, "unused", { request }),
    ).rejects.toThrow("VERSION_UNKNOWN");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("cron.get", { id: "job" });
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
      (
        await restoreRetiredCron(action, "unused", {
          request,
          getHello: () => ({ server: { version: "2026.11.12" } }),
        })
      ).status,
    ).toBe("unchanged");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("refuses a stale pool revision", async () => {
    pool.mockResolvedValue(null);
    const request = vi.fn().mockResolvedValue(old);
    await expect(
      restoreRetiredCron(action, "unused", {
        request,
        getHello: () => ({ server: { version: "2026.11.12" } }),
      }),
    ).rejects.toThrow("ASSIGNMENT_CHANGED");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("never reports success without readback", async () => {
    const request = vi.fn().mockResolvedValue(old);
    await expect(
      restoreRetiredCron(action, "unused", {
        request,
        getHello: () => ({ server: { version: "2026.11.12" } }),
      }),
    ).rejects.toThrow("READBACK_FAILED");
  });
});

it("replaces a removed quota pin without toggling or running the job", async () => {
  const job = {
    ...old,
    enabled: true,
    reauthorizationRequired: false,
    state: {
      lastErrorReason: "rate_limit",
      lastRunStatus: "error",
      lastRunAtMs: 15,
      lastDurationMs: 5,
      nextRunAtMs: Date.now() + 60000,
    },
  };
  const payload = { ...job.payload, model: "openai/model@openai:golem-new" };
  const request = vi
    .fn()
    .mockResolvedValueOnce(job)
    .mockResolvedValueOnce({})
    .mockResolvedValue({ ...job, payload });
  const gw = {
    request,
    getHello: () => ({ server: { version: "2026.12.10" } }),
  };
  const member = {
    enabled: true,
    accountId: "new",
    profileId: "openai:golem-new",
    credentialVersion: 3,
  };
  pool.mockResolvedValue({ phase: "applied", revision: 4, members: [member] });
  expect((await restoreRetiredCron(action, "unused", gw)).status).toBe(
    "restored",
  );
  expect(request.mock.calls[1]).toEqual([
    "cron.update",
    {
      id: "job",
      expectedConfigRevision: "rev",
      patch: { payload: { kind: "agentTurn", model: payload.model } },
    },
  ]);
  request.mockClear().mockResolvedValue(job);
  pool.mockResolvedValue({
    phase: "applied",
    revision: 4,
    members: [member, { enabled: true, profileId: "openai:golem-old" }],
  });
  expect((await restoreRetiredCron(action, "unused", gw)).status).toBe(
    "unchanged",
  );
  expect(request).toHaveBeenCalledTimes(1);
});
