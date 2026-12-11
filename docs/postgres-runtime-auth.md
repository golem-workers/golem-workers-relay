# OpenClaw PostgreSQL credential handling
For PostgreSQL state or agent stores, deploy the Relay together with the bundled
local CLI plugin in tools/pg-auth-cli. Install that reviewed package via the
normal OpenClaw plugin installation/allowlist workflow **before** switching the
Relay version. Verify plugin discovery and run its read-only facts check from
the managed service environment. It exposes no Gateway method, model tool,
or network listener. Missing plugin/acknowledgement is not success. Do not
copy SQLite credentials, regenerate a schema, clear a pending receipt or use
a different account as a recovery shortcut.

The CLI owns engine selection, schema admission, PostgreSQL worker creation and
credential-store access. The writer sends the operation on stdin (not shell
arguments), keeps public SDK conflict/readback checks and sanitizes errors.
The isolated CLI process must be able to resolve the same config and PostgreSQL
connection as Gateway; installation of unaccent on the exact test database was
necessary. Operators must not create extensions in a shared database as part
of a routine credential retry.

The SQLite path remains unchanged. After modifying writer semantics run the
normal build and node scripts/build-pg-auth-cli.mjs and review the generated
plugin. Current coverage does not migrate all legacy direct readers. In
particular, local SQL transcript-event joins in replyDeliveryMetadata and
JSONL/sessions.json fallbacks in chatRunner, selfNudgeRunner and
compactionNoticeScanner must not be used as evidence of absent history in
centralized deployments. Exercise delivery with an actual attachment and a
compaction notice before claiming parity for those features.
