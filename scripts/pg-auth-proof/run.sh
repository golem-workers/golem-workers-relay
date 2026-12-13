#!/usr/bin/env bash
# Run only on a disposable development machine with OpenClaw, Node and Docker.
# Never accept a database URL, account ID, or production state as input.
set -euo pipefail
umask 077
layout=${1:-postgres}
case "$layout" in postgres|agent-postgres) ;; *) echo "usage: $0 [postgres|agent-postgres]" >&2; exit 2;; esac
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
tmp=$(mktemp -d)
cid=''
cleanup(){ if [[ -n "$cid" ]]; then docker rm -f "$cid" >/dev/null; fi; rm -rf -- "$tmp"; }
trap cleanup EXIT
mkdir -p "$tmp/home" "$tmp/state/extensions/relay-pg-proof" "$tmp/state/agents/main/agent"
openssl rand -hex 32 >"$tmp/password"
printf 'POSTGRES_PASSWORD=%s\n' "$(cat "$tmp/password")" >"$tmp/postgres.env"
cid=$(docker run --rm -d --memory=256m --tmpfs /var/lib/postgresql/data:rw,size=128m --env-file "$tmp/postgres.env" -p 127.0.0.1::5432 postgres:16-alpine)
for _ in $(seq 1 60); do docker exec "$cid" pg_isready -U postgres >/dev/null && break; sleep 1; done
docker exec "$cid" psql -U postgres -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS unaccent; CREATE EXTENSION IF NOT EXISTS pg_trgm;'
port=$(docker port "$cid" 5432/tcp|cut -d: -f2)
cp "$here/session-fixture.mjs" "$tmp/state/extensions/relay-pg-proof/index.mjs"
python3 - "$tmp" "$port" "$layout" <<'PY'
import sys,pathlib,json,secrets
d=pathlib.Path(sys.argv[1]);s=d/'state';p=s/'extensions/relay-pg-proof'
(p/'package.json').write_text(json.dumps({'name':'relay-pg-proof','type':'module','openclaw':{'extensions':['./index.mjs']}}))
(p/'openclaw.plugin.json').write_text(json.dumps({'id':'relay-pg-proof','cliCommands':[{'name':'relay-pg-proof','description':'Synthetic session test','hasSubcommands':False}],'configSchema':{'type':'object','additionalProperties':False,'properties':{}}}))
(s/'openclaw.json').write_text(json.dumps({'gateway':{'mode':'local','auth':{'mode':'token','token':secrets.token_hex(32)}},'database':{'engine':'postgres','postgres':{'connection':'postgresql://postgres:'+(d/'password').read_text().strip()+'@127.0.0.1:'+sys.argv[2]+'/postgres'}},'agents':{'defaults':{'workspace':str(d/'workspace')}},'plugins':{'allow':['relay-pg-proof','golem-runtime-auth']}}))
if sys.argv[3] == 'agent-postgres':
    cfg = json.loads((s/'openclaw.json').read_text())
    cfg['database'].update(engine='sqlite', families={'agent': {'engine':'postgres'}})
    (s/'openclaw.json').write_text(json.dumps(cfg))
PY
run(){ env -i PATH="$PATH" HOME="$tmp/home" OPENCLAW_HOME="$tmp/home" OPENCLAW_CONFIG_PATH="$tmp/state/openclaw.json" OPENCLAW_STATE_DIR="$tmp/state" OPENCLAW_AGENT_DIR="$tmp/state/agents/main/agent" "$@"; }
run openclaw plugins install --force --accept-capabilities "$repo/tools/pg-auth-cli"
run openclaw relay-pg-proof seed
# Older hosts can silently select SQLite: require physical PostgreSQL agent state.
tables=$(docker exec "$cid" psql -U postgres -Atc "select count(*) from pg_tables where schemaname not in ('pg_catalog','information_schema') and tablename like '%session%'")
[[ "$tables" =~ ^[1-9][0-9]*$ ]] || { echo "No PostgreSQL session tables; not a valid qualification." >&2; exit 1; }
echo "PASS PostgreSQL session tables: $tables"
run openclaw relay-pg-proof events
run node "$here/sequence.mjs"
run openclaw relay-pg-proof final
