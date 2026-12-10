// Match OpenClaw's own retirement diagnostic, not generic auth or quota failures.
export function isRetiredBindingError(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (/^CRON_INFERENCE_ACCOUNT_RETIRED(?:$|:)/.test(value) ||
      / runs on account [^\s,]+, which was signed in again or replaced since the job recorded it\. To keep using it: openclaw automations edit /.test(
        value,
      ))
  );
}
