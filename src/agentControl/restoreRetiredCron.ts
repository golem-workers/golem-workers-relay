import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AgentControlAction } from "./protocol.js";
import { readSubscriptionPoolState } from "./subscriptionPoolManager.js";
import { subscriptionProfileId } from "./openAiSubscriptionPool.js";

type Action = Extract<AgentControlAction, { kind: "cron.account.restore" }>;
const view = z.object({
  id: z.string(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
  enabled: z.boolean(),
  reauthorizationRequired: z.boolean(),
  failureAlert: z.unknown().optional(),
  configRevision: z.string().min(1),
  deleteAfterRun: z.boolean().optional(),
  schedule: z.object({ kind: z.string() }).passthrough(),
  sessionTarget: z.string(),
  delivery: z.unknown().optional(),
  payload: z
    .object({ kind: z.string(), model: z.string().optional() })
    .passthrough(),
  state: z.object({
    autoDisabled: z.object({ reason: z.string(), atMs: z.number() }).nullish(),
    nextRunAtMs: z.number().nullish(),
  }),
});
export async function restoreRetiredCron(
  a: Action,
  configPath: string,
  gateway: { request(method: string, params: unknown): Promise<unknown> },
) {
  const result = (status: "restored" | "unchanged") => ({
    kind: "cron.account.restore" as const,
    status,
  });
  const get = async () =>
    view.parse(await gateway.request("cron.get", { id: a.jobId }));
  const old = await get();
  if (
    old.id !== a.jobId ||
    old.configRevision !== a.expectedRevision ||
    old.createdAtMs !== a.createdAtMs ||
    old.enabled ||
    old.deleteAfterRun ||
    !["cron", "every"].includes(old.schedule.kind) ||
    old.updatedAtMs !== a.disabledAtMs ||
    old.state.autoDisabled?.atMs !== a.disabledAtMs ||
    old.state.autoDisabled.reason !== "account-unavailable"
  )
    return result("unchanged");
  const base = old.payload.model?.match(
    /^(openai\/[a-zA-Z0-9._-]+)@openai:golem-[a-zA-Z0-9_-]+$/,
  )?.[1];
  if (!base || old.payload.kind !== "agentTurn")
    throw Error("CRON_RESTORE_MODEL_UNRESOLVED");
  const pool = await readSubscriptionPoolState(configPath);
  const target = subscriptionProfileId(a.accountId);
  if (
    pool?.phase !== "applied" ||
    pool.revision !== a.poolRevision ||
    !pool.members.some(
      (m) =>
        m.enabled &&
        m.accountId === a.accountId &&
        m.profileId === target &&
        m.credentialVersion === a.credentialVersion,
    )
  )
    throw Error("CRON_RESTORE_ASSIGNMENT_CHANGED");
  const model = base + "@" + target;
  await gateway.request("cron.update", {
    id: a.jobId,
    expectedConfigRevision: old.configRevision,
    patch: { enabled: true, payload: { kind: "agentTurn", model } },
  });
  const current = await get();
  if (
    !current.enabled ||
    current.id !== old.id ||
    current.createdAtMs !== old.createdAtMs ||
    current.reauthorizationRequired ||
    !isDeepStrictEqual(current.failureAlert, old.failureAlert) ||
    current.state.autoDisabled ||
    !(current.state.nextRunAtMs && current.state.nextRunAtMs > Date.now()) ||
    current.sessionTarget !== old.sessionTarget ||
    !isDeepStrictEqual(current.schedule, old.schedule) ||
    !isDeepStrictEqual(current.delivery, old.delivery) ||
    !isDeepStrictEqual(current.payload, { ...old.payload, model })
  )
    throw Error("CRON_RESTORE_READBACK_FAILED");
  return result("restored");
}
