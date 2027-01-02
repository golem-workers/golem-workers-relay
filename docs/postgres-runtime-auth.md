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

## Subscription chat and rollout

A successful pool write/readback is not proof that chat can read a session. The
session preflight and settled usage read now enter OpenClaw through the bundled
`golem-runtime-auth subscription-session` mode for PostgreSQL, including family
overrides. Only the host selects the database; no DSN or credential is sent on
the command line. The SQLite subprocess path is unchanged. Plain config reads
do not launch a credential probe; explicitly requested PostgreSQL auth facts
come from one fresh native read.

Fresh snapshots install the CLI offline and verify its payload and install
record during sealing. For an existing PG agent, preserve its config and
session store, stop Gateway through its service owner, and use the native
`openclaw plugins install --force --accept-capabilities /root/golem-workers-relay/tools/pg-auth-cli`
with the reviewed package from this same release. Restart Gateway, verify plugin
discovery in the managed environment, then activate the matching Relay.
This is not a request to delete an uncertain credential receipt or overwrite a
pending pool. Resolve membership conflicts with the platform's scoped recovery
workflow, then confirm the exact applied revision and test an actual chat.

Build with `npm run build`; regenerate the committed CLI after reader changes
with `node scripts/build-pg-auth-cli.mjs`. On an isolated dev host with a
PostgreSQL-capable OpenClaw, run `bash scripts/pg-auth-proof/run.sh`. It creates
and removes its own loopback PostgreSQL container and synthetic state and
requires physical PostgreSQL session tables. No real OAuth or model call is made.
Run it again with `agent-postgres` for PostgreSQL agent sessions with SQLite
shared state. The same test writes a synthetic v14 credential, rotates it to
v15, verifies readback, checks an existing and a fresh session, reads a settled
transcript without exposing its contents, and ensures removal blocks dispatch.

Settled subscription inventory additionally requires the matching bundled
`golem-runtime-auth subscription-inventory` mode. It uses the CLI's admitted
configuration and the public async session and transcript APIs. The Relay
passes scan bounds, deduplication IDs and pool revision, not a connection
string or a runtime snapshot. A standalone Node snapshot cannot open a
PostgreSQL agent store. Upgrade the CLI package before the Relay.
