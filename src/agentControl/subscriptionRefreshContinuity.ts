import type { PoolOAuthCredential } from "./openAiSubscriptionPool.js";

// Only the backend's successful refresh_token exchange can issue this receipt.
// A reconnect, import or gap in credential versions is never a continuation.
type RefreshReceipt = Readonly<{
  cause: "refresh_token"; accountId: string; profileId: string;
  previousVersion: number; nextVersion: number;
}>;
export function refreshedPoolCredential<T extends PoolOAuthCredential>(
  stored: T, next: T, profileId: string, version: number, incomingVersion: number,
  receipt: RefreshReceipt | undefined, markContinuation: (previous: T, next: T) => T,
): T {
  if (!receipt || receipt.cause !== "refresh_token" || !stored.accountId ||
      stored.accountId !== receipt.accountId || next.accountId !== stored.accountId ||
      stored.provider !== next.provider || stored.type !== next.type ||
      receipt.profileId !== profileId || !Number.isSafeInteger(version) || version < 1 ||
      receipt.previousVersion !== version || receipt.nextVersion !== incomingVersion ||
      incomingVersion !== version + 1) return next;
  return markContinuation(stored, next);
}
