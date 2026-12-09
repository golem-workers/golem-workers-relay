> Historical qualification of the removed #134 implementation. Do not use this as a current rollout procedure. Stop backend transition production first; inventory pending migrations and reconcile explicitly. New Relay rejects capture/resume/transition payloads before mutation, preserves journals and never acknowledges migration or replays jobs. Then canary a normal managed refresh before rollout.

# Dev acceptance: explicit pool account replacement (2026-12-03 UTC)

Disposable agent created via Dev API; candidate backend served revision 198212a1;
Relay dbd900c; OpenClaw 2026.11.12 **0c560167**. The npm build d8f98b6 with the
same version number is different and was not qualified. The refresh adapter
intentionally checks the compiled implementation digest. Roll out compatible
Relay before Backend; do not assume semantic version implies adapter support.

Initial attempt exposed a built-in isolated scheduled job with no explicit
payload model. It prevented pre-disconnect capture. The candidate now asks the
installed scheduler's model selector for its effective model. An ambiguous run
was not replayed; the test operation was cancelled via the application API and
the two-member pool restored (applied revision 3). The QA model was selected
from both provider account catalogues; an error webhook is not a successful
inference or report.

Second authorized migration beb110e1-5af9-4ee9-b2f4-441bb22c7630 reached
SUCCEEDED, pool revision 4 applied/runtime_acknowledged. The following
recurring test jobs retained their IDs, 300000 ms interval and original
1796297085279 anchor. No forced run was used for this proof.

* ef126f39-7bb0-4439-ad9a-8f847206c0dc: enabled on A before, enabled on B after.
  Scheduled run 1796297385352 (11:29:45 UTC), status ok, delivery delivered,
  separate HTTP receiver captured CRON_QA_ON. Next run 1796297685352.
* 1962978c-6cca-4044-b6d1-144a69eafa9f: control stayed enabled on B.
  Same scheduled run timestamp, ok/delivered; receiver captured CRON_QA_CONTROL.
* 3caf89ec-d35a-4398-a0ee-9a121de803cb: manually disabled on A before and
  after; no run or next run.

Refresh is separately covered by the real installed SDK/SQLite integration
test (grant captured before and after the Relay writer). This dev pool
replacement does not establish a provider token rotation, Telegram delivery,
or legacy non-pool connect/disconnect acceptance.
