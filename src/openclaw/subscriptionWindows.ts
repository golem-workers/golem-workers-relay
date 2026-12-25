import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveOpenclawStateDir } from "../common/utils/paths.js";
import type { SubscriptionSnapshot } from "./subscriptionRuntime.js";

const time = z.number().int().nonnegative().safe();
const base = z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), startedAtMs: time });
const windowSchema = z.discriminatedUnion("status", [
  base.extend({ status: z.literal("pending") }).strict(),
  base.extend({ status: z.literal("unknown") }).strict(),
  base.extend({
    status: z.literal("settled"), completedAtMs: time, revision: time.positive(),
    profileId: z.string().regex(/^openai:golem-[A-Za-z0-9_-]{1,128}$/),
    model: z.string().min(1).max(200),
  }).strict(),
]);
const journal = z.array(windowSchema).max(4096);
type Window = z.infer<typeof windowSchema>;
const journalPath = (dir: string) => path.join(dir, "golem-subscription-windows-v1.json");

// Plugin and Relay may be upgraded independently. Only the enabled reporter
// opts into recording new windows; the plugin never changes this marker.
export async function setSubscriptionObservationEnabled(enabled: boolean, dir = resolveOpenclawStateDir()) {
  const marker = journalPath(dir) + ".enabled";
  if (!enabled) return fs.rm(marker, { force: true });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(marker, "1", { mode: 0o600, flag: "wx" }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
}

export async function readSubscriptionWindows(dir: string) {
  const file = journalPath(dir);
  const result = new Map<string, Window>();
  try {
    if ((await fs.stat(file)).size > 4_000_000) throw Error();
    const records = journal.parse(JSON.parse(await fs.readFile(file, "utf8")));
    for (const w of records) {
      if (result.has(w.key)) throw Error();
      result.set(w.key, w);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("SUBSCRIPTION_WINDOWS_READ_FAILED");
  }
  return result;
}

const maxRun = 6 * 3600_000;
export function matchSubscriptionWindow(
  windows: Map<string, Window>, row: SubscriptionSnapshot["rows"][number], now: number,
) {
  if (!row.windowKey) return;
  const w = windows.get(row.windowKey);
  const at = Date.parse(row.at);
  // Never send an immutable UNKNOWN while agent_end is still publishing.
  if (!w) return now - at < 30_000 ? "defer" : undefined;
  if (at < w.startedAtMs || now < w.startedAtMs) return;
  if (w.status === "pending") return now - w.startedAtMs <= maxRun ? "defer" : undefined;
  if (w.status !== "settled" || w.model !== row.model || at > w.completedAtMs ||
      w.completedAtMs - w.startedAtMs > maxRun || now - w.startedAtMs > 48 * 3600_000) return;
  return {
    requestId: w.key, basis: "SESSION_WINDOW" as const, profileId: w.profileId,
    startedAt: new Date(w.startedAtMs).toISOString(), completedAt: new Date(w.completedAtMs).toISOString(),
  };
}
