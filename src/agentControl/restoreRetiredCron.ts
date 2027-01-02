import { isRetiredBindingError } from "../cronInventory/retiredBinding.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AgentControlAction } from "./protocol.js";
import { readSubscriptionPoolState } from "./subscriptionPoolManager.js";
import { subscriptionProfileId } from "./openAiSubscriptionPool.js";

type Action = Extract<AgentControlAction, { kind: "cron.account.restore" }>;
const view = z.object({
  id: z.string(),
  agentId: z.string().optional(),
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
    lastErrorReason: z.string().nullish(),
    runningAtMs: z.number().nullish(),
    lastRunAtMs: z.number().nullish(),
    lastDurationMs: z.number().nullish(),
    lastError: z.string().optional(),
    lastRunStatus: z.string().optional(),
    nextRunAtMs: z.number().nullish(),
  }),
});
export async function restoreRetiredCron(
  a: Action,
  configPath: string,
  gateway: {
    getHello?(): { server?: { version: string } } | null;
    request(method: string, params: unknown): Promise<unknown>;
  },
) {
  const result = (status: "restored" | "unchanged") => ({
    kind: "cron.account.restore" as const,
    status,
  });
  const get = async () =>
    view.parse(await gateway.request("cron.get", { id: a.jobId }));
  const old = await get();
  const pin = old.payload.model?.match(
    /^openai\/[\w.-]+@(openai:golem-[\w-]+)$/,
  )?.[1];
  const quota =
    old.enabled &&
    pin &&
    !old.reauthorizationRequired &&
    !old.state.autoDisabled &&
    old.state.runningAtMs == null &&
    old.state.lastRunStatus === "error" &&
    old.state.lastErrorReason === "rate_limit" &&
    old.state.lastRunAtMs != null &&
    old.state.lastDurationMs != null &&
    old.state.lastRunAtMs + old.state.lastDurationMs === old.updatedAtMs &&
    (old.state.nextRunAtMs ?? 0) > Date.now() + 30000;
  if (
    old.id !== a.jobId ||
    old.configRevision !== a.expectedRevision ||
    old.createdAtMs !== a.createdAtMs ||
    old.deleteAfterRun ||
    !["cron", "every"].includes(old.schedule.kind) ||
    old.updatedAtMs !== a.disabledAtMs ||
    (!quota &&
      (old.enabled ||
        old.state.autoDisabled?.atMs !== a.disabledAtMs ||
        (old.state.autoDisabled.reason !== "account-unavailable" &&
          !(
            old.state.autoDisabled.reason === "consecutive-failures" &&
            old.state.lastRunStatus === "error" &&
            isRetiredBindingError(old.state.lastError)
          ))))
  )
    return result("unchanged");
  if (old.payload.kind !== "agentTurn")
    throw Error("CRON_RESTORE_MODEL_UNRESOLVED");
  const version = gateway.getHello?.()?.server?.version;
  const match = version?.match(/^v?(\d{4})\.(\d{1,2})\.(\d{1,2})$/);
  const knownBeta = version === "2026.12.9-beta.2";
  if (!match && !knownBeta) throw Error("CRON_RESTORE_GATEWAY_VERSION_UNKNOWN");
  const legacy =
    !!match && +match[1] * 10000 + +match[2] * 100 + +match[3] < 20261206;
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
  let model: string | undefined;
  if (
    quota &&
    (target === pin ||
      pool.members.some((m) => m.enabled && m.profileId === pin))
  )
    return result("unchanged");
  if (legacy || quota) {
    let ref = old.payload.model;
    if (!ref && old.sessionTarget === "isolated") {
      const roster = z
        .object({
          defaultId: z.string(),
          agents: z.array(
            z.object({
              id: z.string(),
              model: z.object({ primary: z.string().optional() }).optional(),
            }),
          ),
        })
        .parse(await gateway.request("agents.list", {}));
      ref = roster.agents.find(
        (r) => r.id === (old.agentId ?? roster.defaultId),
      )?.model?.primary;
    }
    const base = ref?.match(
      /^(openai\/[a-zA-Z0-9._-]+)(?:@openai:golem-[a-zA-Z0-9_-]+)?$/,
    )?.[1];
    if (!base) throw Error("CRON_RESTORE_MODEL_UNRESOLVED");
    model = base + "@" + target;
  }
  await gateway.request("cron.update", {
    id: a.jobId,
    expectedConfigRevision: old.configRevision,
    patch: {
      ...(quota ? {} : { enabled: true }),
      ...(model ? { payload: { kind: "agentTurn", model } } : {}),
    },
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
    !isDeepStrictEqual(
      current.payload,
      model ? { ...old.payload, model } : old.payload,
    )
  )
    throw Error("CRON_RESTORE_READBACK_FAILED");
  return result("restored");
}
