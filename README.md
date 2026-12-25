# golem-workers-relay

> Active QA: WhatsApp cases/runs and acceptance gates are excluded by owner decision.
> See [QA scope](docs/qa/scope.md); historical WhatsApp gaps do not block releases.

Runtime workload discovery recognizes the managed `/usr/local/bin/openclaw` and
`/usr/bin/openclaw` Gateway launchers as well as installed OpenClaw package entry
scripts. It checks the executable/script argument position and adjacent `gateway`
command, not arbitrary shell/prompt arguments. A launcher's directly respawned
`openclaw-gateway` child remains a Gateway root rather than a busy tool; standalone
or deeper titled processes do not receive that exemption. Gateway descendants and
standalone Codex processes still report busy; an absent/unrecognized Gateway fails closed.
This compatibility check grants no config/model/owner authority or new env setting.

Managed chat harness selection and coordinated release contract: [managed runtime policy](docs/managed-runtime-policy.md). OpenClaw remains the default; authentication is independent of harness choice. Capability 2 supports backend-owned per-agent overrides through the existing token-authenticated backend ingress, without requiring `RELAY_SERVER_ID` on existing agents. Persisted policies retain their server binding and monotonic revision fences. Read-only `managedRuntime.preflight` validates proposed choices before mutation; `config.read` reports persisted policy.

Relay daemon that accepts push messages from `golem-workers-backend` over HTTP and executes them via a **local**
OpenClaw Gateway over WebSocket (`ws://127.0.0.1:18789` by default).
For messenger-backed `relay_channel_v2` transport, relay keeps only routing/context metadata and proxies
secret-dependent provider actions back to backend instead of receiving raw messenger credentials.
Relay owns final user-facing delivery for messenger-backed `relay_channel_v2` runs: OpenClaw `chat.send`
does not auto-deliver through the relay-channel plugin, and relay sends the final reply through backend
transport RPC before reporting `transportDelivered`.
When the plugin already sent during the run (for example via an explicit message tool action), relay reuses
that SDK receipt and skips duplicate delivery.

The relay also reports the current OpenClaw connectivity state back to backend:

- sends `DISCONNECTED` when startup connect fails or an established gateway connection drops
- throttles repeated disconnect reports to at most once per minute
- keeps retrying with backoff when a restarting gateway temporarily rejects a reconnect
- sends `CONNECTED` immediately after the gateway connection is restored

Enterprise `model.verify` gives each pre/post-inference `sessions.patch` metadata
request a bounded 60-second response budget. Gateway readiness/hello does not
prewarm the session handler: a successful cold patch on OpenClaw 2026.11.3 was
observed at 16,882 ms. This does not change generic RPC/HTTP deadlines, retry
model or inference, relax model/runtime identity or zero-fallback checks, or
change abort/delete cleanup. An unanswered metadata request still fails closed.

Model assignment writes keep a non-empty `agents.defaults.modelPolicy.allow`
list synchronized with the selected primary and fallback models. Missing or
empty allow-lists remain unrestricted.

Relay owns cron inventory synchronization. It reads all OpenClaw jobs through
the local Gateway plus supported system cron files, removes command/payload
contents, calculates a runtime-independent canonical hash, and stores one
durable pending snapshot until backend returns a matching ACK. Collection runs
every five minutes with startup jitter; unchanged configuration causes no full
push. Backend can request one address-scoped forced refresh through existing
agent control. System cron commands, OpenClaw prompt text, delivery targets,
tokens, and environment values never leave guest.

Agent work status is published through the lifecycle stream, not inferred from
persistent process presence. Local status verification tracks both RUNNING and
WAITING runs and repairs missed terminal events only after explicit terminal
session evidence with no active run. A run absent from two consecutive complete
session inventories is cancelled with `runtime_run_disappeared`, never marked
completed. Ambiguous/partial inventories and failed reads cannot cancel it.
Newer live events invalidate in-flight observations.
Reconnection observes all agents (including subagents), not only main.
Backend automatic sleep consumes this same canonical status; process diagnostics
must not become an independent sleep-only work-status heuristic.

For `relay_channel_v2`, Relay runs non-blocking periodic maintenance for the
already-enabled, npm-managed `@golemworkers/relay-channel` plugin and the standard
Golem snapshot archive installation. It checks the
published npm `latest` stable release hourly, with up to five minutes of startup
and per-check jitter. Newer installed versions are never downgraded. Missing,
disabled, custom/path and prerelease installations are not changed. The snapshot
archive is recognized only by matching host-owned install metadata: the exact
`/root/golem-workers-openclaw-channel-plugin/.artifacts/relay-channel/relay-channel-bundle.tgz`
source, the global `extensions/relay-channel` install/root, and the package name.
Other archives are not migrated; a newer-than-npm archive is not downgraded.
Host `plugins inspect` metadata is used when the list omits install provenance.

The updater shares the platform Update/Doctor install, model and owner kernel
locks (in that order), defers when Gateway is busy, and uses the native
`openclaw plugins update @golemworkers/relay-channel@<exact-version>` transaction.
For the recognized snapshot archive, it performs a one-time native
`openclaw plugins install --force @golemworkers/relay-channel@<exact-version>`
replacement instead (archive records cannot be updated by `plugins update`).
This is a host-managed replacement, never uninstall-then-install; `--force` only
selects replacement and does not accept capability consent. npm provenance is
verified after migration. Host install has no dry-run for archive replacement.
Host compatibility, install policy and existing capability consent remain enforced;
no automatic capability acceptance, uninstall, enable, config normalization,
authentication change or OpenClaw upgrade is performed. Runtime plugin activation
and Gateway health are checked even when the on-disk package version is already
current. Stale loaded code is repaired without reinstalling or downgrading. A safe
Gateway restart is requested only if hot activation is absent; it is never forced.
A busy/unreachable/unsupported host or registry failure cannot prevent Relay startup.

Set `RELAY_CHANNEL_PLUGIN_AUTO_UPDATE_ENABLED=0` to opt out;
`RELAY_CHANNEL_PLUGIN_UPDATE_INTERVAL_MS` defaults to `3600000` (minimum `60000`),
and `RELAY_CHANNEL_PLUGIN_UPDATE_INITIAL_JITTER_MS` defaults to `300000`.
Only local loopback Gateways are maintained. The old plugin Git repository/ref
settings remain for provisioning; periodic maintenance uses published npm releases.

Maintenance receipts are persisted beside `openclaw.json` as
`openclaw.json.relay-channel-update.json`, with version, phase and a protected
configuration hash (no credentials). An interrupted/ambiguous install is not
blindly repeated: subsequent checks first verify the installed/runtime version.
An `installing` receipt with the old package still present, configuration drift,
or an unverified restart requires operator inspection. After confirming no
installer is running and repairing/validating the current installation/config,
the operator can remove the receipt to authorize a new attempt. No automatic
SQLite/config restore or repeated restart storm is attempted. A failed same-version
archive migration is not considered complete unless npm provenance is confirmed.
Plugin maintenance never grants conversation/hook access: missing consent or an
unsupported host still requires a separate Setup/Update before pool Connect.

For `relay_channel_v2` agents, the relay now advertises provider-aware control
plane capability profiles on the local control plane. The top-level hello frame
keeps legacy aggregate capability maps for migration compatibility, while
`providerProfiles` and normalized `providerFeatures` describe the actual
provider/channel surfaces currently wired behind the relay. The currently wired
action surface includes:

- `message.send`, including parse mode, single media, `mediaUrls` batches
  converted to media groups, and `file_id` reuse
- `typing.set`
- `file.download.request` with a local download-token data plane

Relay control-plane transport is now localhost HTTP:

- plugin -> relay: `POST /hello` and synchronous `POST /actions`
- relay -> plugin: local HTTP push into plugin-owned ingress endpoints
- backend->relay inbound delivery only requires the relay control plane to be
  listening; `relayChannelConnected` remains a plugin-link diagnostic and may
  lag briefly while the plugin is re-running `/hello` after a relay restart
- plain text inbound retries are coalesced before delivery with explicit merged boundaries
- typing/account-status/capability updates are latest-wins

The relay push ingress also accepts normalized `transport_event` payloads from
backend. In the current Telegram Bot API architecture, polling/webhook ownership
stays on backend, and relay consumes backend-produced update families such as
`transport.delivery.receipt` and `transport.typing.updated` without introducing
a second Telegram ingress on the agent. Those transport events are now
handle-first on the wire
(`conversation.handle`, `thread.handle`), while legacy `targetScope` and
`transportConversationId` remain optional compatibility fields.

User chat pushes are processed concurrently by default. `RELAY_CONCURRENCY`
defaults to `RELAY_PUSH_MAX_CONCURRENT_REQUESTS` (100 when unset), so relay
does not serialize chat turns globally; OpenClaw is responsible for resolving
ordering for concurrent messages in the same session. Set `RELAY_CONCURRENCY=1`
only when reproducing legacy FIFO behavior.

OpenClaw 2026.9.6 stores reply file paths in canonical SQLite transcript
`openclawDelivery.mediaUrls`, not in the public `chat.history` display projection.
On SQLite-based agents (Node 24+), relay reads the exact selected assistant event
read-only, validating its message ID, session key, and run ID before collecting
files. Identity and compressed-size failures stop delivery; display error labels
are never used to guess attachments. Legacy file-based agents keep their existing
transcript path. File containment, size, and ambiguity checks still apply.

Generated artifact delivery uses the native relay channel directive form,
`[[media:relative/path.ext]]`.

## Git Line Endings

- This repository enforces `LF` line endings for all text files via `.gitattributes`.
- On Windows, keep Windows Git and WSL Git aligned to avoid CRLF-only dirty worktrees around image-prep and release flows.

## Prepare Agent Server

To prepare a fresh agent server directly from this public repo, run:

```bash
curl -fsSL https://raw.githubusercontent.com/golem-workers/golem-workers-relay/release/scripts/prepare-agent-server.sh | sudo bash
```

To skip interactive OpenClaw onboarding during image preparation:

```bash
curl -fsSL https://raw.githubusercontent.com/golem-workers/golem-workers-relay/release/scripts/prepare-agent-server.sh | sudo bash -s -- --skip-openclaw-onboard
```

The backend default snapshot refresh (`golem-workers-backend` `provider:snapshots:prepare-default`)
downloads this script from the selected relay git ref, runs it on a fresh provider
server, creates the provider snapshot from that prepared server, and stores the
resulting snapshot id as the provider account `activeSnapshotId`. Snapshot-level
runtime dependencies belong in this script, not in backend provisioning glue.

The script:

- installs base Ubuntu packages plus agent media/PDF tooling (`ffmpeg`, `poppler-utils`, `imagemagick`, `python3-pip`), Google Meet browser/audio runtime (`xvfb`, `pulseaudio`, `pulseaudio-utils`), Google Chrome Stable, Go, Linuxbrew, and Node 22;
- pre-pulls and builds `golem-workers-relay` from `release` by default, or from explicit `RELAY_GIT_REF` when exported before running the script;
- installs the relay-channel plugin from explicit `RELAY_CHANNEL_PLUGIN_GIT_REF` when exported, otherwise keeps the existing default coupling to the relay ref (`main` -> `main`, everything else -> `release`);
- applies OpenClaw plugin capability consent only when supported, explicitly confirms the trusted local relay-channel archive, and stops writing retired `plugins.installs` authored config on database-first releases, so noninteractive image preparation works across OpenClaw 2026.7.1 and 2026.8.1+;
- at runtime, Relay periodically checks the published npm release and updates an enabled, npm-managed `relay-channel` installation without blocking the control plane (see maintenance above);
- installs the compatible Codex plugin revision from npm explicitly (`npm:@openclaw/codex@<version>`) so the CLI does not resolve it via ClawHub; an explicit `OPENCLAW_CODEX_PLUGIN_SPEC` still takes precedence;
- resolves latest OpenClaw and official `@openai/codex` versions once, installs them with npm using `/usr/local` as the global prefix and npm-owned `/usr/local/bin/openclaw` and `/usr/local/bin/codex` launchers, writes managed `~/.codex/config.toml`, `~/.codex/auth.json`, and `/usr/local/bin/golem-codex-proxy` files so Codex pins `CODEX_HOME` to `~/.codex`, uses explicit API-key login state, explicit `danger-full-access` / `never` defaults, disabled Codex hooks, and wrapper-level CLI overrides together with the local OpenAI proxy, prepares runtime dependencies (`grammy`, `@grammyjs/runner`, `@grammyjs/transformer-throttler`, `@buape/carbon`, `@larksuiteoapi/node-sdk`, `@slack/bolt` for the current OpenClaw bundled-plugin import bugs), preinstalls `relay-channel` and a compatible independently-revisioned `@openclaw/codex` package through `openclaw plugins install`, preinstalls the curated safe OpenClaw skills used by the agent creation quiz, patches the installed Codex harness default so OpenClaw native hook relay stays disabled, leaves those prepared plugins disabled until backend provisioning wires runtime config, plus full `playwright`; the relay only allows OpenAI `/v1/responses` websocket upgrades while the active OpenClaw model is `codex/*`
- uses fs-safe default `auto` mode (native when available), without native-mode environment overrides. Preparation removes legacy overrides from login and service environments; Relay startup clears inherited overrides from older snapshots. Compatible native bindings retain guarded filesystem safety on older kernels;
- configures OpenClaw/Node runtime env (`NODE_OPTIONS` with 2 GiB heap, `NODE_COMPILE_CACHE`, `OPENCLAW_NO_RESPAWN`, `NODE_PATH`);
- explicitly brings up root user-systemd (`loginctl enable-linger root`, `user@0.service`, `/run/user/0/bus`) before any OpenClaw daemon install work;
- pins guest DNS to the current default gateway before `apt-get upgrade`, so Ubuntu package upgrades do not drop resolver state mid-prepare on small microVMs;
- rewrites `/etc/apt/sources.list` before package installation so the prepare run uses a deterministic Ubuntu mirror set without duplicated entries;
- on Hetzner hosts it prefers `mirror.hetzner.com` (including the `ubuntu-ports` variant on `arm64`) for regular packages; security updates always use the official Ubuntu security archive (`ports.ubuntu.com` on `arm64`) to avoid third-party security indices pointing to packages that have not been mirrored yet;
- also accepts `APT_MIRROR_HINT=hetzner` so orchestration can force Hetzner mirrors even when the guest itself only sees generic KVM DMI metadata;
- optionally runs `openclaw onboard --install-daemon`, then explicitly restarts and verifies `openclaw-gateway.service` with an extended readiness window because current OpenClaw releases can come up slowly on small snapshot VMs;
- stops and verifies the onboarded gateway before changing snapshot warmup config or installing/enabling capability plugins, avoiding live-reload/resource-drain races; starts it again only for the mandatory warmup cycle;
- writes a temporary snapshot-only warmup config that activates `telegram` and `whatsapp`, performs a mandatory `start -> readiness -> channels status -> stop` cycle to force first-run plugin initialization into snapshot prep, and then seals the snapshot back to a cold config for backend-owned bootstrap;
- resolves WhatsApp from the same npm registry used by the compatibility version resolver (`npm:@openclaw/whatsapp@<version>`), while preserving `OPENCLAW_WHATSAPP_PLUGIN_SPEC` overrides. Snapshot sealing validates plugin manifests and built entrypoints across legacy install records/extensions, shared npm installs, and per-package npm projects (including WhatsApp), ignoring unfinished install-stage directories;
- seals WhatsApp, Moonshot and Perplexity disabled (removed from the plugin allowlist and entries, added to the denylist, with no WhatsApp channel), retaining installed payloads for explicit activation through the UI; existing agents are unaffected;
- leaves the image ready for backend provisioning to reuse the prepared `relay-channel` and `codex` plugin installs from the snapshot;
- performs an offline identity seal after confirming the gateway is stopped: removes gateway token/password, config backups, device/signing identity, runtime databases/sidecars, generated workspace files, histories and Go telemetry. Only neutral config, installed plugin payloads/provenance, authored skills and the Control UI asset cache remain. For runtimes after the client-credential cutover, a fresh-only helper uses the installed native custody/bootstrap API to create an empty local credential companion bound to the sealed shared DB, then verifies native read admission and zero identities/tokens. It refuses existing client stores, nonempty shared state, unsealed metadata and unknown native APIs; it never synthesizes receipts or copies bake credentials. No OpenClaw CLI command runs after this seal in the prepare script;
- finishes image preparation by stopping and disabling `openclaw-gateway.service` so prepared images boot with OpenClaw cold and backend provisioning performs the first controlled start.

See the [snapshot identity seal contract](docs/prepare-agent-server.md#snapshot-identity-seal-contract) for the retained paths, legacy compatibility, fail-closed checks and post-seal probe restrictions.

Execution logs are written to:

- `/var/log/golem-workers/prepare-agent-server.log`

See also:

- `docs/prepare-agent-server.md`
- `scripts/prepare-agent-server.sh`

## Local OpenClaw Gateway (Docker Compose)

This repo includes a `docker-compose.yml` that runs **only** the OpenClaw Gateway container.
The relay itself is expected to run on the host and connect to localhost.

1) Create an env file for OpenClaw:

```bash
cp openclaw.env.example openclaw.env
```

Set at least:
- `OPENROUTER_API_KEY` (now can be a non-empty stub value; real key lives in backend proxy)
- no separate STT key is required; voice transcription goes through the local OpenRouter proxy

2) One-command setup (build image, run `openclaw onboard`, start gateway):

```bash
npm run openclaw:setup
```

If you only want to (re)start the container:

```bash
npm run openclaw:up
```

Logs:

```bash
npm run openclaw:logs
```

Control UI:

- Open `http://127.0.0.1:18789/`

Optional CLI (interactive):

```bash
npm run openclaw:cli -- channels login
```

## Reset / wipe (Docker variant)

Stop containers:

```bash
npm run openclaw:down
```

Full reset (stops containers + deletes local OpenClaw state under `./.openclaw` and `./openclaw-workspace`):

```bash
npm run openclaw:reset
```

## E2E test (relay + Docker gateway)

This repo includes an end-to-end test that:
- starts a real OpenClaw Gateway via Docker Compose
- starts the relay on the host (Node process)
- uses a mock backend to verify relay processing and backend result submission end-to-end

Run:

```bash
npm run test:e2e
```

## Cross-repo relay-messenger stand

Workspace-level relay/messenger stand (real backend + real relay + mock Telegram API + mock OpenClaw WS)
is launched from backend repo:

```bash
cd ../golem-workers-backend
npm run test:e2e:relay-messenger-stand
```

Notes:
- Requires a working Docker engine (Docker Desktop on macOS).
- The test creates a temporary env-file and uses a dummy `OPENROUTER_API_KEY`; it does not require `openclaw.env`.
- It uses `docker-compose.e2e.yml` (named volumes) and cleans up volumes on exit.

## Relay configuration

Relay reads env vars (see `.env.example`). The OpenClaw-related ones:

### Messenger sender approvals

Backend-only channel pairing (`channelPairing.list` / `channelPairing.approve`)
uses the installed OpenClaw `pairing` CLI and the agent's config path. The runtime
owns pending-request expiry, account scoping and atomic approval, including both
legacy and SQLite-backed runtimes. Relay must not read or mutate pairing JSON
files directly. CLI failure or invalid output is an explicit control error, not
an empty approvals list; command output and approval codes are omitted from errors.
No additional environment variables are required; `openclaw` must be on Relay's PATH.

### Shared Codex authorization

Backend-only agent control also supports `config.validate`. It validates the
configured `OPENCLAW_CONFIG_PATH` with `openclaw config validate --json` and
returns success only for a valid effective config. Validation errors use the
stable `OPENCLAW_CONFIG_VALIDATE_FAILED` code with bounded output; config content
and secrets are never returned. Backend config workflows call this after atomic
`config.apply` and before gateway restart.

Agent control supports backend-only `codex.auth.export`, `codex.auth.import`, and
`codex.auth.sync` actions. Export returns one canonical ChatGPT OAuth bundle assembled from the
managed Codex cache and OpenClaw auth stores. Import validates signed-token identity and expiry,
then updates `~/.codex/auth.json`, OpenClaw config, and the canonical runtime auth store with rollback
on failure. Legacy layouts retain their compatibility `auth-profiles.json` files. When OpenClaw owns
the shared store in `~/.openclaw/state/openclaw.sqlite`, relay writes the `authProfiles.store` and
`authProfiles.state` rows there and archives retired JSON stores before live refresh. Sync adds a non-secret local version marker at
`~/.codex/golem-auth-sync.json`. Versions are monotonic within one OpenAI profile; switching to a
different profile applies even when its account-local version is lower. JSON credential writes use
mode `0600` and atomic rename. Runtime SQLite rollback snapshots only two authorization rows, so
sync does not copy or buffer the agent's potentially multi-gigabyte conversation database. Sync
also replaces older OpenAI OAuth profiles and retargets existing session auth pins to the assigned
profile. Import, sync, clear, auth-mode selection, and the final device-login persistence step stop
the OpenClaw gateway before changing auth stores and restart it only after the session pins and
credentials agree. This prevents the live gateway session cache from retaining a deleted profile or
briefly falling through to the managed relay API-key stub during a profile switch. Clear and
auth-mode selection remove OpenAI session pins as needed, so long-lived Telegram and cron sessions
can resolve the next configured auth mode instead of referencing a deleted login.

- `OPENCLAW_GATEWAY_WS_URL=ws://127.0.0.1:18789`
- `OPENCLAW_GATEWAY_TOKEN=<secret>` (or `OPENCLAW_GATEWAY_PASSWORD=<secret>`)
- `OPENCLAW_SCOPES=operator.admin` (default)
- `RELAY_OPENCLAW_TICK_TIMEOUT_MULTIPLIER=10` (default: relay closes the gateway socket only after missing ticks for `hello.policy.tickIntervalMs * multiplier`)
- `STT_PROVIDER=openai|openrouter` (optional; defaults to `openai`)
- `OPENAI_STT_BASE_URL=http://backend.example.com/api/v1/relays/openai` (optional; defaults to the backend relay-auth proxy)
- `OPENAI_STT_MODEL=gpt-4o-transcribe` (optional; OpenAI transcription model used for voice transcription)
- `OPENROUTER_STT_BASE_URL=http://127.0.0.1:18080/provider-proxy/openrouter/api/v1` (optional; local authenticated OpenRouter proxy)
- `OPENROUTER_STT_MODEL=google/gemini-2.5-flash` (optional; OpenRouter audio-capable model)
- `STT_TIMEOUT_MS=15000` (optional, transcription timeout)

Push transport settings:
- `RELAY_CRON_INVENTORY_ENABLED=1` (enable relay-owned OpenClaw + system cron inventory)
- `RELAY_CRON_INVENTORY_INTERVAL_MS=300000` (configuration collection interval)
- `RELAY_CRON_INVENTORY_INITIAL_JITTER_MS=30000` (fleet startup jitter before first collection)
- `RELAY_CRON_INVENTORY_RETRY_BASE_MS=5000` (initial snapshot retry backoff)
- `RELAY_CRON_INVENTORY_RETRY_MAX_MS=300000` (maximum snapshot retry backoff)
- `RELAY_PUSH_PORT=18790` (HTTP port where backend sends push messages)
- `RELAY_PUSH_PATH=/relay/messages` (HTTP path for backend push endpoint)
- `RELAY_TASK_TIMEOUT_MS=43200000` (default twelve-hour sliding timeout for a chat task to produce a terminal callback; OpenClaw chat activity refreshes the timeout before relay aborts it and reports `RELAY_TASK_TIMEOUT`)
- `RELAY_SYSTEM_TASK_TIMEOUT_MS=120000` (short hard cap for low-priority system/reminder chat tasks so they cannot block newer user messages)
- `RELAY_CHAT_BATCH_DEBOUNCE_MS=500` (default 500ms debounce for chat batching; lower it to send chats closer to immediately, or raise it to batch more aggressively)
- `RELAY_LOW_DISK_ALERT_ENABLED=1` (when enabled, relay checks disk usage on every processed inbound message and reports low-space technical alerts to backend)
- `RELAY_LOW_DISK_ALERT_THRESHOLD_PERCENT=80` (send low-space alert when used disk percent is at or above this threshold)
- `RELAY_DIAGNOSTIC_NOTIFIER_ENABLED=0` (opt-in runtime diagnostics; when enabled, relay periodically scans configured local journal/log sources for whitelisted error signals and sends debounced one-line user-visible reports through the existing system-notification route)
- `RELAY_DIAGNOSTIC_NOTIFIER_INTERVAL_MS=300000` (diagnostics scan interval)
- `RELAY_DIAGNOSTIC_NOTIFIER_LOOKBACK_MS=300000` (log lookback window per scan; defaults to the scan interval)
- `RELAY_DIAGNOSTIC_NOTIFIER_THROTTLE_MS=600000` (minimum time before repeating the same diagnostics fingerprint)
- `RELAY_DIAGNOSTIC_NOTIFIER_MAX_LINES=2000` (maximum recent log lines analyzed per scan)
- `RELAY_DIAGNOSTIC_NOTIFIER_JOURNAL_USER_UNITS=openclaw-gateway.service` (comma-separated user journal units to scan)
- `RELAY_DIAGNOSTIC_NOTIFIER_JOURNAL_SYSTEM_UNITS=golem-workers-relay.service` (comma-separated system journal units to scan)
- `RELAY_DIAGNOSTIC_NOTIFIER_LOG_FILES=` (optional comma-separated extra log files to scan)
- `RELAY_DIAGNOSTIC_NOTIFIER_USER_ID=` (optional backend user id route filter; leave blank to notify the most recent user-visible conversation route)
- `RELAY_SELF_NUDGE_FINAL_NOTICE_ENABLED=0` (opt-in debug notice; when enabled, relay sends a short system notification when self-nudge analysis decides the latest user request already has a final answer)
- `RELAY_SELF_NUDGE_FINAL_NOTICE_TEXT=Final message.` (text for the opt-in self-nudge final-answer notice)
- `RELAY_OPENROUTER_PROXY_ENABLED=1` (enable local OpenRouter-compatible proxy listener)
- `RELAY_OPENROUTER_PROXY_PORT=18080` (local proxy port used by agent-side rewrite rules; binds to `127.0.0.1` by default)
- `RELAY_OPENROUTER_PROXY_PATH_PREFIX=/provider-proxy/openrouter` (primary local OpenClaw -> relay OpenRouter path prefix; legacy `/api/v1` stays supported)
- `RELAY_OPENROUTER_BACKEND_PATH_PREFIX=/api/v1/relays/openrouter` (backend relay-auth proxy path)
- `RELAY_JINA_PROXY_ENABLED=1` (enable local Jina-compatible proxy listener for optional backend-side Jina relay traffic)
- `RELAY_JINA_PROXY_PORT=18082` (local proxy port used by Jina embeddings/rerank calls; binds to `127.0.0.1` by default)
- `RELAY_JINA_PROXY_PATH_PREFIX=/provider-proxy/jina` (primary local OpenClaw/client -> relay Jina path prefix; legacy `/v1` stays supported)
- `RELAY_JINA_BACKEND_PATH_PREFIX=/api/v1/relays/jina` (backend relay-auth proxy path)
- `RELAY_GOOGLE_AI_PROXY_ENABLED=1` (enable local Google AI-compatible proxy listener)
- `RELAY_GOOGLE_AI_PROXY_PORT=18081` (local plain-HTTP proxy port used by provisioned OpenClaw configs via `models.providers.google.baseUrl`; binds to `127.0.0.1` by default)
- `RELAY_GOOGLE_AI_PROXY_PATH_PREFIX=/provider-proxy/google-ai` (primary local OpenClaw/client -> relay Google AI path prefix; legacy `/` stays supported)
- `RELAY_GOOGLE_AI_BACKEND_PATH_PREFIX=/api/v1/relays/google-ai` (backend relay-auth proxy path)
- `RELAY_ELEVENLABS_PROXY_ENABLED=1` (enable local ElevenLabs-compatible proxy listener)
- `RELAY_ELEVENLABS_PROXY_PORT=18086` (local plain-HTTP proxy port used by provisioned ElevenLabs helper tools; binds to `127.0.0.1` by default)
- `RELAY_ELEVENLABS_PROXY_PATH_PREFIX=/provider-proxy/elevenlabs` (primary local client -> relay ElevenLabs path prefix; legacy `/v1` stays supported)
- `RELAY_ELEVENLABS_BACKEND_PATH_PREFIX=/api/v1/relays/elevenlabs` (backend relay-auth proxy path)
- `RELAY_FAL_PROXY_ENABLED=1` (enable local fal-compatible proxy listener)
- `RELAY_FAL_PROXY_PORT=18087` (local plain-HTTP proxy port used by provisioned Fal helper tools; binds to `127.0.0.1` by default)
- `RELAY_FAL_PROXY_PATH_PREFIX=/provider-proxy/fal` (primary local client -> relay fal path prefix)
- `RELAY_FAL_BACKEND_PATH_PREFIX=/api/v1/relays/fal` (backend relay-auth proxy path)
- `RELAY_RUNWAY_PROXY_ENABLED=1` (enable local Runway-compatible proxy listener)
- `RELAY_RUNWAY_PROXY_PORT=18085` (local plain-HTTP proxy port used by provisioned Runway helper tools; binds to `127.0.0.1` by default)
- `RELAY_RUNWAY_PROXY_PATH_PREFIX=/provider-proxy/runway` (primary local client -> relay Runway path prefix; legacy `/v1` stays supported)
- `RELAY_RUNWAY_BACKEND_PATH_PREFIX=/api/v1/relays/runway` (backend relay-auth proxy path)
- `RELAY_MOONSHOT_PROXY_ENABLED=1` (enable local Moonshot-compatible proxy listener)
- `RELAY_MOONSHOT_PROXY_PORT=18083` (local plain-HTTP proxy port used by provisioned OpenClaw configs via `models.providers.moonshot.baseUrl`; binds to `127.0.0.1` by default)
- `RELAY_MOONSHOT_PROXY_PATH_PREFIX=/provider-proxy/moonshot` (primary local OpenClaw/client -> relay Moonshot path prefix)
- `RELAY_MOONSHOT_BACKEND_PATH_PREFIX=/api/v1/relays/moonshot` (backend relay-auth proxy path)
- `RELAY_OPENCLAW_FORWARD_FINAL_ONLY=1` (default: only forward compact `delta` typing signals; disable with `0` to forward all raw OpenClaw gateway events)

Note: relay creates its own device identity on the host under `~/.openclaw` unless
`OPENCLAW_STATE_DIR` is set. This is separate from the gateway's container state.

Relay also performs internal local auto-approve passes via the same root-run relay process:
- it auto-approves pending requests where `role=operator`, every requested scope starts with `operator.`, and the client identity is either `clientId=gateway-client` with `clientMode=backend` or the local OpenClaw CLI identity `clientId=cli` with `clientMode=cli`;
- this is intended to unblock local bootstrap/runtime calls such as agent-side `exec` and native `openclaw cron` commands without approving unrelated external device requests.
- it also auto-approves local OpenClaw exec approvals with `allow-once` when the request targets the local host (`host=sandbox` or `host=gateway`) instead of a remote node. This keeps dedicated agent hosts non-interactive for bootstrap/runtime helper commands while leaving node-host approvals untouched.

Provisioned agents use both local listeners together:
- OpenClaw model traffic now goes through `OPENROUTER_BASE_URL=http://127.0.0.1:18080/provider-proxy/openrouter/api/v1`, while legacy local `/api/v1/*` stays supported.
- Optional Jina relay traffic now goes through `http://127.0.0.1:18082/provider-proxy/jina/v1`, while legacy local `/v1/*` stays supported; backend-side credentials stay on the backend and are proxied through relay.
- Gemini web-search traffic goes directly to `http://127.0.0.1:18081/provider-proxy/google-ai/v1beta` via `models.providers.google.baseUrl`, while legacy local root-based URLs stay supported; relay forwards it to backend `/api/v1/relays/google-ai/*`.
- Provisioned ElevenLabs helper tools go directly to `http://127.0.0.1:18086/provider-proxy/elevenlabs/v1`, while legacy local `/v1/*` stays supported; relay forwards it to backend `/api/v1/relays/elevenlabs/*`.
- Provisioned Fal helper tools go directly to `http://127.0.0.1:18087/provider-proxy/fal`; relay forwards them to backend `/api/v1/relays/fal` and the backend route then calls `queue.fal.run`.
- Provisioned Runway helper tools go directly to `http://127.0.0.1:18085/provider-proxy/runway/v1`, while legacy local `/v1/*` stays supported; relay forwards it to backend `/api/v1/relays/runway/*`.
- Moonshot traffic goes directly to `http://127.0.0.1:18083/provider-proxy/moonshot/v1` via `models.providers.moonshot.baseUrl`; relay forwards it to backend `/api/v1/relays/moonshot/*`.
- All relay proxy listeners are local-only by default and bind to `127.0.0.1`, so they are not exposed on external interfaces unless the code is changed intentionally.
- Every proxied HTTP provider request is logged at info level with method, local URL, upstream URL, status, body size, and a whitespace-normalized truncated body preview.
- OpenAI websocket proxy traffic is also logged at info level for successful upgrades, proxied frames, and closes; text frames include the same truncated preview while binary frames log size only.

## Unified Message Flow Logging

Enable the same structured flow logs used by backend with one key:

- `MESSAGE_FLOW_LOG=1`

When enabled, relay emits transition events for:
- backend push accepted/rejected,
- relay -> OpenClaw request/response stages,
- relay callback request/retry/success/failure to backend.

For chat media:
- `audio` is transcribed before `chat.send`.
- `image` is normalized to `640x480` with aggressive PNG palette compression on relay and then forwarded to OpenClaw as multimodal `image_url` content parts using base64 `data:` URLs.
- `video` is accepted too, and relay now saves the original uploaded video into the OpenClaw workspace so the agent/runtime can inspect the full file instead of a preview frame.
- If the connected gateway rejects the structured multimodal payload, relay retries once using uploaded workspace files so the turn still reaches the agent with file references.
- For Telegram-connected sessions, relay uses the native OpenClaw channel directive form: `[[media:relative/path.ext]]`. Relay resolves local/HTTP media into bytes when needed, then proxies the transport action to backend; backend is the only component that decrypts Telegram credentials and talks to Bot API.
- `reply.media` now carries relay-side file references (`path`, `fileName`, `contentType`, `sizeBytes`) instead of embedding `dataB64`; relay can stream/encode those files for backend transport RPC, and backend still remains the only Telegram API caller.

## OpenClaw event forwarding semantics

For `chat` tasks, relay always sends a callback to backend and preserves OpenClaw run events:
- `outcome=reply` when OpenClaw returned a final message.
- `outcome=reply_chunk` for each streamed assistant text chunk extracted from intermediate `chat.delta` events.
- `outcome=no_reply` when a run completed without a user-facing message (for example technical/system finalization).
- `outcome=error` when a run failed or was aborted.
- `outcome=technical` for gateway-side signals.

Relay includes all collected OpenClaw `chat` events (including intermediate/technical `delta` events) in
`reply.openclawEvents`, `noReply.openclawEvents`, or `error.openclawEvents`.

By default (`RELAY_OPENCLAW_FORWARD_FINAL_ONLY=1`) relay does not forward raw `tick`, `connect.challenge`, or raw
terminal `chat` frames to backend. Instead it sends compact `technical.event=chat.delta_signal` callbacks for
intermediate `delta` events so backend/messenger integrations can surface "agent is typing". Successful transport
delivery is not a hard lock: relay keeps the run state for a bounded quiet-retention window, de-duplicates by
`runId`/`seq`, and continues accepting later same-run user-facing text.

After the primary reply has completed, late user-facing text is delivered through
`technical.event=chat.user_facing_recovery` callbacks. Terminal/final user-facing messages are delivered when they are
distinct from already delivered text. Late `delta` text is buffered by `runId`/`sessionKey` and flushed only after a
short quiet window (or when no terminal ever arrives), so cumulative streams produce one recovery callback instead of a
message per token/chunk.

An OpenClaw `chat.final` event without a `message` is treated as a provisional empty final, not as immediate user
delivery completion. Relay keeps the run correlation open for a short grace window so context-overflow
auto-compaction/retry continuations on the same run/session can still produce a final reply. During that window,
late `delta` events after the empty final are still forwarded and de-duplicated by `runId`/`seq`; `NO_MESSAGE` is
reported only if no user-facing continuation appears before the grace window or the task timeout expires.

When `RELAY_OPENCLAW_FORWARD_FINAL_ONLY=0`, relay keeps the legacy behavior and forwards all raw gateway events as
`outcome=technical`, while still applying the same bounded recovery path for late user-facing assistant text.

### Readiness after hibernation

A backend handshake performs a live gateway `health` RPC before reporting fresh `CONNECTED` readiness. This also works when a restored VM preserves its local websocket and emits no reconnect event; cached `hello-ok` alone is not liveness evidence. Failed probes do not advance readiness.

### Rolling OpenAI token usage
Authorization usage reports include `rolling24h` (`windowStart`, `windowEnd`, raw `totalTokens`, and optional `byModel` token-type counters from the already-collected rolling response). The backend converts the counters using per-model text prices; no extra gateway requests are added.
A separate `sessions.usage` query uses a supported fixed UTC offset so one date covers
exactly the previous 24 hours ending at the report's current UTC minute. OpenClaw filters
individual timestamped records; no calendar-day sums are prorated. Only OpenAI provider
aliases are counted. Fresh caches are required; failures do not publish a fabricated zero.
Collection retains the configured authorization-usage interval (hourly by default); consumers
show the window end and data freshness. Deploy backend + its migration before this relay.

### Enterprise model activation fence
`model.set` optionally accepts a caller-issued UUID `fence.revision` and nullable
`fence.predecessor`. The central control handler serializes config operations with
Linux util-linux `flock` (already included by the agent preparation image), using
an inherited open descriptor so process death releases ownership. Never delete the
lock file to recover it: its inode is the coordination identity.

The adjacent `.model-fence.json` journal is atomically renamed and fsynced before
mutation. `model.fence.read` observes ownership; `model.fence.reconcile` takes the
same lock and leaves observed operations UNRESOLVED, or installs a CANCELLED
revision tombstone under predecessor CAS for undelivered requests. It never claims
runtime success. Delayed requests and duplicate revisions cannot run after that
tombstone. Once fencing is established, legacy model.set and modelAssignment.set cannot
bypass it. Whole-config operations require expectedRevision CAS and unchanged
agent/model/provider/auth/environment routing; native harness-only convergence
is allowed so existing owner/channel and managed Pi convergence remain legal. APPLIED means the config/restart handler returned a
validated result, not provider-auth/runtime verification; the backend must verify
runtime before ACTIVE. Surviving systemctl restart carries no model/config payload
and cannot restore an old config; unresolved operations still require a new fenced
activation and verification. Unsupported old relays must remain fail-closed.

`model.verify` is a real inference probe, not a catalog/readiness alias. It checks
zero fallbacks and maps stored `openai/<id>` plus native OpenClaw/Pi runtime metadata
back to the `codex/<id>` subscription wire alias. Active persisted OAuth and absence
of API-key, endpoint/environment or explicit API-transport overrides are required;
native harness metadata alone is not proof of subscription billing. A fresh session must
resolve the selected defaults, return an inference reply, and persist the same
actual provider/model and runtime. Failed probes are aborted; their sessions and
transcripts are deleted on all settled paths. Unit tests stub the gateway/runner;
no demo or test performs real provider inference.
### Authorization cold-start handling

Authorization assignment checks the latest Codex version, canonical npm entrypoint,
managed config and executable wrapper before skipping installation/restart. Explicit
runtime Update retains its repair behavior. Relay live auth refresh has a dedicated
120-second budget (independent of channel status); assignment allows 600 seconds
for refresh and possible rollback. Credential mutations are not blindly retried.
A successful Gateway health probe alone does not prove authorization readiness.

### ChatGPT authorization route reconciliation

Installing or reselecting ChatGPT authorization removes conflicting OpenAI
`baseUrl`/`apiKey` provider overrides and `OPENAI_API_KEY`/`OPENAI_BASE_URL`
from both root `env` and `env.vars`. Other providers, model metadata and TTS
settings are retained. Relay also removes legacy managed systemd API routing.
Only a stale-route repair restarts Gateway during shared-auth sync; a clean
same-version sync remains a no-op. Refresh failure restores auth, config and
service environment before reloading the previous state. API-key mode is not
subject to ChatGPT cleanup.

Enterprise assignment always invokes this idempotent reconciliation, including
for an already ACTIVE account. Before reporting ACTIVE it runs `model.verify`: an
isolated CLI session with a unique response marker, expected-model validation
and no channel delivery. A valid saved login alone is insufficient. Verification
failure is reported as FAILED (credentials may already be installed); retrying
reconciles and verifies again. Background token rotation does not run paid model
probes. Roll out the Relay action support before this backend change.

Each sync refresh phase bounds connection readiness plus auth refresh to 240
seconds (the RPC itself remains 120 seconds). Sync allows 600 seconds for
repair/restart/refresh and rollback; the isolated
model probe uses a 90-second model deadline, 120-second process deadline and
150-second backend request deadline. No new environment settings are required.

### Active-session reconciliation

Relay checks local Gateway session state every 30 seconds for both RUNNING and
WAITING runs, and discovers missed starts even when its local tracker is empty.
The collector reads all pages, including archived/global/unknown sessions and
subagents, and rejects missing metadata, duplicates or changing totals.
Unchanged observations produce no backend requests. Explicit `done`, `failed`,
`timeout`, or `killed` for the exact inactive session is published once.

Deletion/recreation can remove the original session identity before Relay sees
its terminal event. After two consecutive complete successful inventories with
that session absent and no matching active run ID anywhere, Relay publishes
CANCELLED (`runtime_run_disappeared`) for that exact old run, not COMPLETED.
A matched WAITING session remains protected; new replacement runs have their
own identities and are not cancelled with the old run. Partial/failed reads,
unknown run flags and live-event races invalidate orphan evidence. No age-based
expiry, model probe or process-presence heuristic is used. Polling pauses on
Gateway disconnect and restores tracked runs from backend on reconnect.

## Managed agent harness

Model assignments and OpenAI OAuth provisioning select the native OpenClaw (Pi)
harness (`agentRuntime.id = "openclaw"`). Public `codex/` subscription model aliases
remain accepted and resolve to the same OpenAI model; they do not select Codex CLI.
Existing model parameters, credentials, and primary/fallback choices are preserved.

GPT-6.1-Sol native Pi compatibility registers model metadata missing from OpenClaw
2026.9.7. Subscription aliases keep the ChatGPT Responses transport; platform model
assignments retain OpenAI Responses. No model ID, credential or endpoint is replaced.

### Narrow Telegram owner convergence
config.read reports owner-fence version 1, disk revision and fresh Gateway effective-config acknowledgment where supported. config.apply accepts ownerFence and expectedRevision; common Relay config mutations preserve the latest numeric owner projection. A durable high-water sidecar rejects stale owner revisions; CAS rejects late rollback over a newer config. Kernel flock releases on process exit, with no permanently orphaned mkdir lock. Existing config validation semantics and model/auth/media choices are retained.

This is eventual config delivery, not a provider lifecycle protocol or continuously leased Gateway. No ExecStart wrapper, automatic wake, stop-before-grant, fleet enrollment or snapshot guarantee. An unavailable Gateway cannot certify revocation; residual wildcard/imported authority is not complete denial.

Model verification requires Gateway runtime metadata (`resolved.agentRuntime.id`) and independently checks the historical inference producer (`entry.agentHarnessId`). Pairing inventory reads do not activate or persist incoming managed policy; approval operations retain mutation fences.
`model.verify` waits up to 30 seconds for the shared model lock so startup plugin maintenance after a cold Gateway restart cannot cause an immediate false creation failure. Persistent contention still returns `MODEL_FENCE_BUSY` before inference; config CAS, model/runtime identity, zero-fallback validation and disposable-session cleanup remain unchanged. Ordinary model/config mutations retain fail-fast admission.

### Nonsecret runtime-auth proof for shared backend Update/Sync

`config.read` accepts optional `includeRuntimeAuthContext=true`; only this
opt-in response includes `runtimeAuthContext={version:1,subscriptionAuth,apiKeyAuth}`.
The booleans come from the generated offline runtime-store reader used by
managed commits, including shared SQLite ownership; they do not come from CLI
login availability, pending login, or OAuth expiry. No credentials or profile
metadata are exported, no auth/config/service mutation is performed, and
ordinary config reads do not add this strict offline-reader probe (their existing runtime-context path can still read credential stores). Malformed stores fail closed
for opt-in reads. The backend #676 phase-1 Sync consumer requires this proof
for Codex agents; deploy a compatible Relay before that backend consumer.
No new environment variable or policy revision; existing identity/owner/model
fences and commit-time auth rechecks remain unchanged.

## Canonical Sync model fence (#676)
Fenced config apply and the final protocol-2 commit boundary normalize a cloned predecessor with the same locked managed policy and target auth context as canonical Sync. Generated Sol catalog augmentation is compared like-for-like; operational compaction/turn budgets use whole-config CAS rather than the model-selection fence. Selected models and thinking defaults, provider endpoints/auth, owner/transport fences and revision CAS remain protected. No live source rewrite or new environment switch is introduced.

### Config sync model fence

Canonical managed-runtime policy separates model routing from operational agent
settings: compaction and turn budgets use config CAS without requiring a model
selection transition. Model assignments/catalogs, request transport overrides,
provider routes and auth remain protected. Deploy with the matching backend
canonical policy digest; do not disable owner, CAS or model fences.
OAuth disconnect and startup of unchanged persisted Codex authority permit absent credentials for structural convergence only. Model/preflight activation remains credential-gated; unsupported routes and policy/owner/model fences remain enforced. Deploy with the matching backend canonical policy digest.

Managed Linux runtime uses npm only; `NODE_PATH` points at `npm root -g` for CJS, while missing companions are copied into OpenClaw with relocatable internal links and verified by ESM import checks, so native rollback does not need the global packages. No pnpm binary or shim is installed. Rebuild provider OpenClaw snapshots and select new `activeSnapshotId` after a coordinated backend/Relay release. Existing agents migrate through backend Reinstall (#714), preserving data/settings and rebinding native service/runtime pin. Do not run this snapshot preparation script on existing agents for migration. Hermes and desktop connector builds remain outside this migration.

Npm companion dependency checks use ESM import conditions from the installed OpenClaw and plugin directories, including import-only package exports.

Runtime config commits use managed commit protocol 2: scoped policy generation, model routing protection, captured-config CAS, and owner revocation projection under model then owner kernel locks. Model high-water marks on production agents survive `.openclaw` restore under `/usr/local/share/golem-workers/bake/owner-fence`. Plain read-only diagnostics omit incoming authority and remain available under held writer locks. Explicitly supplied policy/digest must pass ingress, server binding, revision and digest checks even on diagnostics, without activation or sidecar writes; mutation/preflight peers must match the generated backend policy release. Legacy selection settlement retains a separate CAS-bound locked barrier. Doctor/config command children may inherit verified lock descriptors for the mutation interval. Rollback requires this compatible release; unmodified fdcb021/v1 writers must be drained before backend cutover. See the backend `docs/runtime-coordination.md` for the coordinated SQL/agent/backend rollout order.

Detached OAuth login persistence reacquires independent model/owner kernel custody rather than borrowing the ingress request’s asynchronous context. It rechecks policy before side effects and retains custody through credential/config writes, rollback and Gateway recovery. Unrelated diagnostics remain read-only; concurrent writers get the existing bounded busy/refusal contract.
Established model fences reject legacy/unbound credential mutations before service, network or store changes. Matching authenticated backend schema-2 authority is required for login/auth mutation; ordinary status and credential export remain read-only. This prevents a refused config projection from stranding a partially changed credential store.

### Enterprise credit-source activation probes
`model.verify` optionally accepts a backend-signed `verificationGrant` (opaque, at most 2048 characters). It is appended only to the disposable connectivity-check user message; defaults, zero fallbacks, actual model/runtime identity verification and session cleanup remain unchanged. The local proxy redacts the capability in diagnostics while forwarding it to the authenticated backend, which validates its short-lived server/model/revision scope, removes it, enforces probe output/tool limits and retains normal billing controls. It is never saved to OpenClaw config/auth. Deploy Relay support before the corresponding backend activation fix; old relays fail closed. No new environment setting.

## Model activation verification
Isolated response checks allow 180 seconds for inference, preserving actual provider/model/harness validation and session cleanup. CLI checks allow an additional 30 seconds for startup/output; backend verification transport must allow at least 240 seconds.

Fenced verification waits for a fresh isolated CLI execution result with actual `agentMeta.provider`, `model`, and `agentHarnessId`, and validates the current session/config afterwards. A display-only `chat.send` final is not inference/harness proof. Credit probe grants remain confined to the disposable fixed-prompt verification and are never saved in configuration.

Native Telegram system notifications discover active DM routes from runtime session delivery metadata as well as legacy `telegram:direct:` keys. This includes DMs stored in `agent:main:main`; metadata discovery requires an explicit Telegram direct-chat target and excludes archived/background sessions. Group or unrelated internal sessions are not inferred as DM routes.

Model lock contention before mutation returns HTTP 409 MODEL_FENCE_BUSY, not a generic HTTP 500. Only typed kernel-acquisition failures carry this retry-safe code; lock ownership and unknown-error handling are unchanged.

### Displayed OpenAI tokens

Company dashboard and OpenAI subscription token metrics use the equivalent cost of an uncached input text token, computed per model from local official rates: input + cache read × cache/input price + output × output/input price (cache writes use their own rate). Raw counters remain unchanged. Rolling 24h reports include model breakdowns using the existing background collection; page loading performs no extra provider or Relay calls. Missing breakdowns or prices produce an unavailable metric, not an unweighted estimate. Deploy backend before Relay and UI; older reports become weighted after the next report.

### Docker in agent images

`prepare-agent-server.sh` installs Ubuntu's `docker.io`, `docker-compose-v2` and `docker-buildx`,
enables Docker on boot and verifies daemon readiness. The builder must already
use a container-capable external Provider kernel (Linux >=5.2, cgroup v2 with CPU,
cpuset, memory and PIDs controllers; the Provider pins Linux 6.1). The old
Firecracker quickstart 4.14 kernel is rejected before installing Docker. Change
Provider `BASE_KERNEL_PATH` and cold boot the builder first; a guest `apt` kernel
installation or restoring a RAM snapshot cannot switch the running kernel.
Image dependencies are baked here, not injected with per-agent platform secrets.

## Security runtime baseline (2026-10-28)

Managed servers and newly baked agents use Node.js **24.22.1** (security floor
`>=24.22.1 <25`; `.nvmrc` selects the tested patch). Node 22 is not supported.
Provisioning upgrades older 22/24 installations and fails closed if the floor is
not available; other newer majors require an explicit manual migration, not an
automatic downgrade. Rebuild native dependencies with `npm ci` after changing Node.
Existing agent VMs are updated separately by the owner; this change does not
implement backend-updater migration or upgrade-on-wake. See backend issue #791.

Inbound vision images are limited to 20 MiB encoded input and 40 million decoded pixels before conversion to a 640×480 PNG. Larger images fail without invoking unrestricted decoding.

Docker OpenClaw builds require `OPENCLAW_VERSION` in `openclaw.env` (exact tested npm version; no floating latest). Snapshot baking records global resolved dependency inventory and Node binary SHA-256 under `/usr/local/share/golem-workers/bake/`; backend baking still selects and injects the mature stable OpenClaw version.

### October 2026 toolchain security resolution

The committed lockfile refreshes compatible development dependencies (without runtime API changes or new environment variables). Build/lint/test and the full dependency audit validate the selected graph; existing agent installations are not modified.


## QA scope: WhatsApp excluded (owner decision, 2026-10-28)

WhatsApp is hidden from the product UI and is outside active QA scope. Do not run
WhatsApp-specific unit/component/browser/smoke cases, bootstrap a test client,
request a test phone, or require pairing/reconnect/inbound/edit/revoke/history-sync
or delivery evidence for acceptance, security follow-ups or releases. Excluded
cases are not passes. Historical reports remain historical, not outstanding gates.
Telegram/Discord, HTTP/WS, media and agent lifecycle checks remain in scope.
Runtime integrations, saved credentials/auth sessions and dependency security
inventory are retained; this decision does not declare dependencies fixed or safe.
Reactivation of WhatsApp QA requires a new explicit owner instruction.

See [active QA scope](docs/qa/scope.md).

## Authorization migration reliability

Authorization probes accept exactly their response token with an optional final period; provider, model and harness checks remain exact. Other text is rejected.

### Disposable model verification cleanup

A successful model probe may receive a late metadata write while its own disposable session is being deleted. Relay retries only the exact same-session `changed before deletion. Retry.` CAS refusal, at most three deletion attempts. It never retries inference, changes credentials, disables session guards, deletes a different session, hides exhausted/unrelated cleanup failures, or turns a model/runtime mismatch into success. No new environment setting is required.

Relay's scheduled updater stages the fetched Git tree with a separate index and validates
both shell entrypoints before changing live files. Files are promoted with same-filesystem
atomic renames; checkout failures (including ENOSPC or a killed checkout) leave the live
launchers intact. Python 3 is required. An unchanged commit still repairs damaged tracked
files and triggers a rebuild. Private `.env`, logs, PID locks and dependencies are retained.
Promotion is atomic per file, not a transaction across the entire application: a crash during
promotion can leave a mix of complete old/new files, and dependency/build failures still
require a retry. A pending-build receipt makes the next run retry installation/build
even when HEAD has already advanced. The updater uses mode `0755` for the two shell entrypoints.

## Credential-only OpenAI authorization

`config.read` advertises `authorizationConfigVersion: 1`. Login, auth import/sync,
auth-mode changes and clear retain config CAS, owner/model fencing, credential
identity validation and rollback, but do not normalize managed runtime config or
change the effective harness. Monotonic authority revisions remain persisted to
fence delayed stale credential requests. A changed harness must first be applied
with explicit Update/config Sync. They change only OpenAI credentials, auth profiles
and session bindings, and OpenAI authentication routing. They never add a default
model/catalog entry, rewrite unrelated runtimes/settings or install components.
Ordinary token sync refreshes live without restarting Gateway. Legacy OpenAI route
cleanup and disconnect may still restart it without a general normalization pass.
General managed-config convergence remains with explicit Update/config Sync and
explicit settings/model operations. New backend auth refuses older Relay capability
before credential mutation; updating Relay remains an explicit operator action.

### Durable authorization receipts

Agent-control pushes may include `durableOperation: {id, mode: "submit"}` for
`codex.auth.clear` or `codex.auth.sync`. Relay fsyncs a nonsecret receipt before
execution and acknowledges promptly. `mode: "status"` reads the same operation
without requiring Gateway readiness. Duplicate IDs with the same action return
the saved receipt; conflicting actions are rejected. Credential bundles are never
stored in receipts. Receipts live in `relay-authorization-receipts` under the
OpenClaw state directory and must be retained with that state. There is no TTL:
expiry cannot prove a remote mutation finished. After a Relay restart, an
unfinished receipt reports `UNKNOWN`; it is never executed again automatically.
Only a pre-execution kernel-fence refusal reports `REFUSED`. Other failures retain
unknown custody. Existing runtime/owner/model guards remain in force.

## OpenAI OAuth subscription pools (draft)

See [protocol, custody and qualification boundaries](docs/openai-subscription-pool.md). Backend epic [#841](https://github.com/golem-workers/golem-workers-backend/issues/841) coordinates the feature-gated cross-repository rollout. No API/credits/model fallback.

Subscription pools additionally journal **Relay-observed** per-answer token windows
and durably deliver idempotent events to backend (backend usage-event migration
first). Pool counters are cumulative from observation start; ambiguous/recovered
windows remain unattributed. Native/cron/external Gateway requests are not implied
coverage. The existing authorization reporter retries delivery; `RELAY_AUTHORIZATION_USAGE_ENABLED=false` also disables the production observation collector. No new environment
settings or credit/provider fallback. See [pool behavior](docs/openai-subscription-pool.md).


Managed pool profiles contain access tokens only and inherit from the shared
machine auth store into main/nested native agent scopes; refresh tokens remain
backend-owned. Codex commentary is progress, not transcript-only completion:
Relay waits for the final reply before releasing or cleaning up its run.

### Subscription usage observation boundary

With authorization usage enabled and a managed subscription pool present, the
collector also reads settled transcripts through the unchanged public session SDK.
Configured agents (including persisted native/channel/cron/nested/external sessions)
are enumerated read-only; active or concurrently changed entries are deferred.
With the matching channel plugin, native Codex messages can carry SESSION_WINDOW
evidence from the actual run, including tool steps. The collector never uses the
current pin at scan time or pool membership to label a message. Without a verified
window these messages remain UNKNOWN. See [the v1 window contract](docs/openai-subscription-pool.md#native-codex-windows-v1).
Observation starts when the durable outbox is first
created/upgraded, not at the beginning of pre-existing history. Resets/deletions
before a scan, unconfigured agents, calls without persisted usage, and provider
retry attempts without separate transcript messages remain outside coverage.

The stable `(sessionId, messageId)` key is shared with Relay windows and retained
after delivery/restart. A durable per-session scan cursor advances only after a
complete settled inventory, never from a newer Relay window; the inclusive time
boundary and immutable IDs preserve equal-timestamp messages. The inventory
requestId is an observation correlation, not a provider request ID. The 500-session read budget applies after skipping old or active sessions.
Each scan returns at most 2000 unseen messages, tail first within a session. Partial
pages retain the prior cursor; subsequent scans skip durable IDs, including timestamp ties.
The durable observer retains at most 200000 IDs.
No truncation/reclassification or model request is used to repair these limits.
Reader failure still permits already-journaled Relay events to drain. A failed
subscription flush sets lastSubscriptionError but does not suppress the independent
agent-level usage report. This adds
observation only, not a native-entry-point fallback guard or exact attempt billing.

Pool activation additionally requires a live loaded owned-channel guard on the
unchanged official OpenClaw >=2026.9.8 with matching channel-plugin/SDK support.
Hosts before 2026.11.2 use strict mode; >=2026.11.2 uses run-scoped suppression
with the async public reader, otherwise strict mode. There is no upper version
cutoff. Explicit setup must provision its supported
hook consent separately; pool authorization never grants it or installs/repairs a
plugin. `OPENAI_POOL_GUARD_UPDATE_REQUIRED` is a pre-effect refusal, not permission
to choose API credits or another model. Authored fallbacks remain on disk but the
qualified >=2026.11.2 guard replaces each managed run's chain with an empty list.
Strict capability v2 instead clears configured model fallback lists during explicit
Connect, using a narrow CAS-protected write and verified Gateway application before
credentials. Explicit Connect also prepares the subscription auth route for a
freshly provisioned OpenAI agent: only exact platform-generated empty proxy rows
(including canonical OpenClaw runtime metadata) may be replaced by the direct
ChatGPT Responses route. Preflight evaluates the same candidate read-only; the
mutation uses whole-config CAS and an exact transformation allowlist under the
owner/model lock, then verifies Gateway application before installing credentials.
Custom/API-key routes are never silently converted, and a non-OpenAI primary is
not changed to an OpenAI model. It preserves primary, Harness, reasoning and unrelated settings.
A failed application stays Pending, never a false success. Every run still forbids
model fallback; runtime candidates must match the saved primary. Admission remains
read-only and does not claim run-scoped suppression.
Unknown/partial capability proofs still fail closed. A foreign
plain token profile and unsupported Codex user-home/remote bridge are refused.
See the channel plugin's subscription guard setup contract.

Transcript recovery uses current request/idempotency metadata when the official
Gateway supplies it. A repeated identical prompt cannot reuse an older keyed
assistant reply while the current user transcript entry is still pending. Legacy
unkeyed recovery remains a compatibility path, not a billing or dispatch identity.

Pool removal also clears obsolete OpenAI session pins for every configured agent through the public session-store SDK, preserving transcript/activity metadata. Unsupported session-store/agent-scope SDKs refuse pool mutation rather than updating only the main agent.

Explicit selection of API/credits after a subscription pool now uses a revisioned, Gateway-confirmed pool exit. Removing subscriptions alone never enables API spending. This requires matching Relay and loaded channel-plugin exit capabilities; failed exits remain pending and recover only through the saved model/source operation. See [pool protocol](docs/openai-subscription-pool.md).

Managed model configuration does not set `agents.defaults.contextTokens`; model changes remove any legacy value. The runtime uses the model context window. Legacy relay protocol fields remain accepted for compatibility and return `null`.

Runtime auth and subscription-pool SDK writers, including readback-only reconciliation, allow up to 10 minutes for cold shared/agent database integrity admission. Multi-GiB agent databases can exceed the former 120-second limit even when healthy. SDK integrity/ownership checks are not bypassed. A genuinely stalled child is still killed at the deadline; timeout remains an unacknowledged outcome requiring exact saved-operation reconciliation, never automatic credential replay. Stage/exit diagnostics never include credentials or child stderr. Existing agents receive this budget after updating Relay; this does not automatically repair already-pending authorization operations.

Applied OpenAI subscription pools use their loaded admission guard and strict official ChatGPT route for `model.verify`, not legacy singleton login-mode classification. Pending/exiting/empty pools, missing persisted subscriptions, custom/direct-auth routes and environment overrides remain blocked. Verification still requires the isolated reply's exact provider/model/harness; route readiness alone is never success.

### Durable subscription-pool authorization

Pool syncs are serialized with the runtime auth-store writer and fenced by the persisted pool revision. A newer backend disconnect revision may supersede a pending older revision; late older syncs are rejected, and an in-flight writer must finish before the newer desired set is written. Backend timeouts remain unknown until exact status/receipt reconciliation.

The loaded Relay advertises `durablePoolAuthorizationVersion: 1` when pool sync supports durable operation receipts. Repeated or restarted callers read the same non-secret receipt; an unknown mutation is not automatically replayed. Writer, Gateway timeout and known validation errors expose safe codes, not child stderr/config/credentials.

Auth-only Connect preserves authored fallback settings. A strict legacy subscription guard refuses configured fallbacks and requires a separate explicit model edit; a confirmed run-scoped guard can preserve configured fallback intent while enforcing subscription-only execution. Relay upgrade and model/Harness configuration remain explicit operations.

Authorization writer failures carry fixed import/store/session stages and allowlisted lock/migration/ownership codes via exit integers; child messages, stderr and credentials never enter API diagnostics.

Proven pre-writer config refusals remain REFUSED and support explicit fingerprint-fenced resume under kernel admission lock. Unknown/post-writer effects never replay. Auth-only configuration checks do not restart Gateway or remove authored fallbacks.

Auth-writer subprocesses inherit the active model and owner kernel-lock descriptions. If Relay dies while a writer is alive, a new config owner remains fenced until that writer exits; closing the parent alone cannot release custody. This does not authorize UNKNOWN replay or prove a partial operation applied. No new configuration is required.

Explicit durable `reconcile` mode is fingerprint-bound to the same UNKNOWN pool intent and advertises `durableAuthorizationReconcileVersion: 1`. It keeps ambiguous/busy outcomes UNKNOWN (never pre-writer REFUSED), has a three-attempt budget, and runs the pool manager in readback-only auth-store mode. The public SDK updater compares the projected store against actual state, returns false without saving when equal, and refuses changed credentials; only SDK-normalized empty/absent access-only refresh fields are equivalent. Session pin cleanup and runtime refresh can then complete the exact pending snapshot. Ordinary submit/resume never replays UNKNOWN. No new environment setting is required.

Readback-only pool reconciliation accepts the public SDK omission of an empty OpenAI order only when the saved revision has zero enabled members. Nonempty or other-provider order differences still refuse completion; verification never saves the auth store. No new environment setting is required.

Legacy OAuth clear uses the installed public SDK transaction, removes only OpenAI OAuth profiles, preserves API-key/other-provider credentials and skips an already-clear store save. With selected OpenClaw it refreshes runtime auth live without stopping/restarting Gateway; Codex-specific pause behavior is unchanged pending separate runtime acceptance. No new environment setting is required.

### Organization Telegram subscription bootstrap
New OpenAI-template agents explicitly prepare the managed ChatGPT route and clear model fallback lists before OAuth assignment. Auth-only Connect preserves model intent. Bootstrap requires a fenced backend request and an explicit Relay acknowledgement; authored/custom transport remains rejected. Telegram AUTH reports structured safe assignment error codes, not raw provider messages.

### Atomic Relay builds
`npm run build` requires Python 3 (also used by the updater). It serializes builds,
compiles with `--noEmitOnError` into a fresh `.relay-builds/generation-*` directory,
and rejects missing entrypoints or zero-byte JavaScript modules before publication.
`dist` is atomically switched to a symlink only after success. A failed or killed
compiler leaves the previous generation untouched; startup still uses `dist/index.js`.
The one-time legacy-directory migration uses Linux `renameat2(RENAME_EXCHANGE)`
or macOS `renamex_np(RENAME_SWAP)` and fails closed if unavailable.
Old generations and the migrated legacy directory (`generation-*.link`) are kept
for rollback and running processes; do not remove them while referenced by a running
Relay. Reclaim obsolete generations during stopped-service maintenance. No new
environment settings or model/auth changes are required.
Regression checks: `python3 scripts/build-relay.test.py` (also run by `npm test`).

`npm run test:disconnect-supersession` exercises authenticated HTTP ingress with a late Connect4, newer Disconnect5, duplicate receipt and stale revision. It uses real receipt/lock/writer subprocess paths with a synthetic Gateway and public SDK store, preserves config and asserts zero remaining managed profiles. It is not real OAuth or production acceptance.
### Gateway watchdog socket generations

Heartbeat and runtime-pause watchdog state belongs only to the websocket that
completed `hello-ok`. Disconnect, stop and replacement clear the prior timer and
heartbeat timestamps; callbacks also verify socket identity and completed hello.
A delayed replacement handshake is governed by its own bounded connect deadline,
not by the previous connection's stale heartbeat after VM hibernation. No new
configuration is needed, and normal tick-timeout/runtime-pause recovery remains.

Pool sync checks the public runtime's composed auth store for every configured
agent before credential effects and again before acknowledgement. Shared-store
success alone is insufficient: agent-local OAuth can shadow or add subscription
sources. Unrelated subscriptions (including expired profiles with refresh
custody) cause a fail-closed conflict without deleting or adopting them. An
operator must explicitly resolve the conflicting local account before retrying;
model, harness, fallbacks and channel admission remain unchanged.

Managed-agent reconnect probe (run only inside a disposable agent created through
the Golem Workers staging company API, after successful provisioning). Build the
Relay candidate in an isolated checkout before transferring it; reuse the agent
dependencies only after verifying exact package-lock equality:

```sh
WATCHDOG_PLATFORM_CANARY=1 NODE_USE_ENV_PROXY=0 node scripts/prove-gateway-watchdog.mjs
# Optional restart of that disposable agent's existing user-managed Gateway:
WATCHDOG_PLATFORM_CANARY=1 WATCHDOG_RESTART_MANAGED_GATEWAY=1 NODE_USE_ENV_PROXY=0 node scripts/prove-gateway-watchdog.mjs
```

The probe reuses the agent's installed Gateway, configuration and provisioned Relay
identity. It never installs OpenClaw, creates a standalone Gateway or changes its
configuration. A loopback WebSocket proxy delays the existing Gateway's replacement
`hello-ok` by 1800ms while injecting stale tick/pause history into the candidate
client. Each case requires exactly one replacement and a real `health` RPC.
The optional restart exhausts a bounded RPC reconnect attempt while Gateway is
stopped, then requires automatic recovery without another start/request. It uses
the existing `openclaw-gateway.service` user unit;
`WATCHDOG_GATEWAY_USER_SERVICE=0` selects a system unit when that is the actual
provisioned layout. Gateway start is attempted in a finally block after a stop.
`WATCHDOG_CLIENT_PATH` selects an alternate compiled GatewayClient for a negative
control; `WATCHDOG_MODE=tick|pause` isolates one fault. The probe opens no model
request and closes its client, timers and proxy on exit.

Staging acceptance additionally requires successful creation through the company
API, candidate Relay installation on that disposable agent, the standard backend
Update action and restored managed Relay readiness. Record the agent id, candidate
revision and terminal operation results. The standalone local-Gateway probe is
component-level evidence only; it does not satisfy platform-agent acceptance.
Do not install OpenClaw on dev-api: that host is the staging control plane, not an
agent. Delete the disposable agent through the same company API after verification.

Procedure and scoped results: [managed-agent staging verification](docs/qa/gateway-watchdog-staging.md).

After the first successful connection, exhausting a bounded RPC reconnect attempt
does not stop the client or cancel background reconnection. Initial startup still
fails at its configured limit, requests still reject, and explicit stop still
cancels recovery. This prevents a long native Update from leaving Relay not-ready
after Gateway becomes healthy again.

## Subscription runtime completion
Pool credential writes and runtime acknowledgements have separate durable completion stages. Runtime refresh shares a bounded 120-second budget across configured agents; backend apply acknowledgement remains bounded at 15 minutes. An uncertain saved pool is reconciled under exact revision/member/credential fingerprint custody without replaying credentials, including one final bounded attempt for previously parked outcomes. No new environment variable is required.

### Proven subscription store-preflight recovery
An exact `AUTH_POOL_WRITER_RUNTIME_STORE_CONFLICT_EXIT_17_NONE` refusal occurs before credential writes. After repairing the local runtime-store conflict, an operator may explicitly resume the same saved intent, preserving the original fingerprint and retry limit. Legacy UNKNOWN receipts may be reclassified without execution only with a complete (at most three reconciliations) lineage starting with this exact preflight refusal and containing only that refusal or readback-only EXIT_16 mismatches. Missing/truncated histories, interrupted writes, post-write EXIT_18 and all other UNKNOWN outcomes remain readback-only. Relay and backend support must both be present; updating one is not fleet recovery.

### Host-facing managed messenger targets

Relay passes `originatingChannel: "relay-channel"` and a namespaced target such
as `relay-channel:telegram:<chatId>` (or `relay-channel:telegram:group:<chatId>`)
to OpenClaw. The outer namespace selects the plugin; the inner provider is kept
for Relay transport dispatch. Bare `telegram:` targets collide with the native
Telegram plugin during shared message-tool prefix validation.

Deploy the companion relay-channel plugin namespace support **before** this
Relay change. Verify a newly created dev agent by asking it through the real
Telegram test login to generate an HTML report and send the `.html` document.
Require a Telegram message ID and download/content verification; an ordinary
text reply, model promise, or direct Bot API send is not attachment acceptance.

### Initial creation model-fence contention

Initial authenticated subscription-route bootstrap waits up to 30 seconds for the existing model fence; config revision and predecessor checks still run after acquisition. Persistent contention remains MODEL_FENCE_BUSY; ordinary model/config writes remain fail-fast. No environment setting disables or extends this admission bound.

Fenced backend subscription bootstrap advertises `subscriptionBootstrapHarnessVersion: 1` and may prepare the final Codex harness before OAuth exists. This narrowly scoped configuration preparation does not admit inference, paid fallback, unfenced callers or ordinary unauthenticated harness changes.

## Spreadsheet file skill

Provider snapshots include the `golem-spreadsheet` command and Ubuntu engines, not a second canonical copy of the skill. The backend owns and provisions `SKILL.md` and references by default for every role (Hermes uses its native `.hermes/skills` directory). Runtime source is [tools/golem-spreadsheets](tools/golem-spreadsheets); `scripts/prepare-spreadsheet-runtime.sh` installs LibreOffice/UNO, system Python/openpyxl/Pillow/xlrd, DejaVu fonts and PDF tools, then `scripts/install-spreadsheet-tools.sh` installs the integrity-locked CLI. It replaces the third-party Excel skill in the curated preinstall list; already installed user skills are not deleted. Canonical instructions and the format contract live in [backend default assets](https://github.com/golem-workers/golem-workers-backend/tree/main/src/agent-roles/default-assets/golem-spreadsheets).

- Inspect/read XLSX, XLSM, XLSB, BIFF2–8 XLS, ODS/FODS/SpreadsheetML and text interchange by content. Rich creation supports XLSX/XLTX styles, charts, images, dates, merges and formulas with openpyxl.
- Default OOXML cell editing preserves untouched package members byte-for-byte, including VBA/charts/styles; original input is never overwritten. Protected/array/shared formula edits and signed containers fail closed.
- Data writing covers legacy/basic formats, but writing formulas in XLSB and some legacy encodings is **not** supported by CE. Post-write value/formula verification rejects unsupported results, even with `--allow-lossy`. LibreOffice supports formula-preserving BIFF8 export and real recalculation, not XLSB export. Ubuntu-only operation: Windows/Excel is not expected or requested. Task-specific openpyxl/UNO workflows extend beyond the common CLI for formatting, structure, analysis and PDF; see [Ubuntu operations](https://github.com/golem-workers/golem-workers-backend/blob/main/src/agent-roles/default-assets/golem-spreadsheets/references/ubuntu-operations.md). “All formats/all versions” is not a supported blanket guarantee; pre-standard XLSB Beta 2 is a negative fixture.
- LibreOffice uses a dedicated headless profile/pipe with macros and external-link updates disabled. Full rewrites require explicit `--allow-lossy` acknowledgement; data/formula verification remains mandatory. No output is published until verification succeeds.

Developer validation prerequisites: `apt-get install libreoffice-calc python3-uno python3-openpyxl python3-pil python3-xlrd python3-xlwt`, then `npm ci --prefix tools/golem-spreadsheets --ignore-scripts` and `npm run test:spreadsheets`. The full `npm test` runs these tests. Independent Apache POI fixtures and openpyxl/xlwt-generated files check VBA/package preservation, old signatures, strict OOXML, encodings, date systems, real formula calculation and rejected loss cases.

An explicit deployment to an existing agent can run `bash scripts/install-spreadsheet-tools.sh [runtime-path] [bin-directory]` after installing the documented runtime dependencies. Installation uses isolated generations and an atomic symlink switch; it does not write skills, restart OpenClaw or modify agent configuration. It runs `golem-spreadsheet self-check` before activation and once installed (create → edit → LibreOffice recalculation → reread, including Cyrillic and leading zeros). Backend provisioning repeats the self-check and fails if the selected snapshot is missing dependencies; it never downloads engines/OS packages during per-agent provisioning. Future snapshots receive the same source installer. Updating this repository alone does not deploy to existing agents. After modifying deployed spreadsheet resources, run `python3 scripts/check-spreadsheet-bundle.py --write`; this pins the runtime and installer bytes into the prepare-script fingerprint so the canonical updater detects runtime changes; backend skill updates follow backend asset provisioning. Tests reject a stale bundle pin.

Subscription model changes use the backend's pinned managed-runtime policy to
persist an explicit ChatGPT Responses provider transport when target subscription
credentials are present without API-key/custom-route intent. This repairs legacy
Sol-only routing for subsequent model choices without replacing credentials,
model/owner fences, or explicitly authored API endpoints. Ship the matching backend
policy digest before retrying model selections; no fleet configuration is changed
merely by publishing this code.

### Shared OpenAI model catalog
Persistent reasoning is opt-in for the main GPT-6.3 Astra route only. Relay checks the catalog and installed OpenClaw (2026.12.10 or later) before writing, even when the backend has a cached version. Codex must advertise Persistent. Roll out the matching backend policy digest with this relay.

The backend owns `packages/managed-runtime-policy/src/openai-model-catalog.json`.
Relay receives the exact catalog in `vendor/managed-runtime-policy/openai-model-catalog.json`
via the policy distributor, never a separately maintained list. The catalog drives
Codex conversational eligibility and optional native definitions. Prices, aliases,
reasoning preferences and Fast Mode sent to UI use the same backend source.
Catalog content participates in the managed-runtime digest; stale generated copies
fail `policy:check`. Only backend distribution may update this pin. Add models in
the canonical JSON, regenerate/sync, and ship matching backend/Relay artifacts.
Catalog updates are not hot-reloaded and do not prove per-account entitlement;
authentication, endpoint, purpose and owner fences are still checked at apply.

### Agent inbox working-session turns (staged)
Only opt in on a designated agent with managed Telegram and a compatible backend.
Pin its full working session in `GOLEM_INBOX_SESSION_KEY` (for example
`agent:main:main` when that is the intended session). External callers cannot
select it. An admitted request uses the configured agent's model, history,
workspace and normal tool policy. Treat exact commands and Telegram approvals
as permission to run that work and return its answer to the key holder.
Only the reduced operator.write gateway connection is used, never a gateway
admin connection. No direct channel delivery: the backend posts the bound Telegram receipt.
A durable exclusive marker precedes the RPC. Read by message ID after an
uncertain result; never replay or infer answers from chat history. Keep
/var/lib/golem-inbox/receipts on persistent disk. Older, unversioned submissions
are rejected rather than promoted into the working session.

Offline acceptance (no cloud spend): build, then
`node scripts/check-working-inbox.mjs /absolute/test-install/openclaw/openclaw.mjs`.
Uses only a temporary home, loopback gateway, synthetic report, real read tool and
deterministic local model. It does not exercise a provider restore or Telegram.

Cron inventory can carry the native account-unavailable auto-disable timestamp. Missing markers are not evidence of account retirement. Deploy the accepting backend before the emitting Relay.

For OpenClaw agents with PostgreSQL state or agent storage, deploy the matching bundled CLI together with Relay. See [PostgreSQL credential and session handling](docs/postgres-runtime-auth.md) for deployment order and the isolated regression test.

For existing PostgreSQL agents, deploy the matching local
[`golem-runtime-auth` CLI](docs/postgres-runtime-auth.md) **before** activating
this Relay. An older copy under the OpenClaw extensions directory is not
updated by replacing the Relay tree. The inventory uses the host's public
session-store read API, not the size-limited trajectory export.
