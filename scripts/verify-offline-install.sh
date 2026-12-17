#!/usr/bin/env bash
# Verifies a clean installation where Prisma's binary host (binaries.prisma.sh) is unreachable,
# as on a machine with only an npm mirror. See docs/meridian/OFFLINE_INSTALL.md.
#
#   scripts/verify-offline-install.sh [--worktree]
#
# By default it installs exactly what `git archive HEAD` contains; --worktree copies the
# current working tree instead (tracked and untracked files, minus ignored ones).
#
# Environment:
#   NPM_CI_FLAGS    flags for `npm ci` (default: --offline, i.e. the local npm cache only;
#                   set to "" to use the configured registry or mirror)
#   DATABASE_URL, REDIS_URL             if set: db:setup, doctor
#   TEST_DATABASE_URL, TEST_REDIS_URL   if set: integration and E2E tests
#   VERIFY_KEEP=1   keep the work directory after a successful run (failures always keep it)
#
# For a run with no network at all, wrap it in a network namespace with only loopback, with
# PostgreSQL and Redis started inside it (as done in docs/meridian/FINAL_READINESS_REPORT.md).
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
MODE=${1:-head}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/leadflow-verify.XXXXXX")
APP="$WORK/app"
NPM_CACHE=$(npm config get cache)
mkdir -p "$APP" "$WORK/home"

step() { printf '\n== %s\n' "$*"; }
ok() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; exit 1; }

step "copy the project ($MODE) to $APP"
if [ "$MODE" = "--worktree" ]; then
  (cd "$ROOT" && git ls-files -z -co --exclude-standard | xargs -0 cp --parents -t "$APP")
else
  git -C "$ROOT" archive HEAD | tar -x -C "$APP"
fi
[ ! -e "$APP/.env" ] && ok "no .env in the copy" || fail ".env would be installed"
[ ! -e "$APP/node_modules" ] && ok "no node_modules in the copy" || fail "node_modules copied"

cd "$APP"
# An empty home: no Prisma engine cache (~/.cache/prisma). The npm cache is kept, as the stand-in
# for a package mirror. Prisma's binary host is made unreachable.
export HOME="$WORK/home" XDG_CACHE_HOME="$WORK/home/.cache" npm_config_cache="$NPM_CACHE"
export PRISMA_ENGINES_MIRROR="http://127.0.0.1:9" CHECKPOINT_DISABLE=1

step "npm ci ${NPM_CI_FLAGS---offline}"
# shellcheck disable=SC2086
npm ci ${NPM_CI_FLAGS---offline} > "$WORK/npm-ci.log" 2>&1 || { tail -30 "$WORK/npm-ci.log"; fail "npm ci"; }
ok "dependencies installed"
grep -q "committed client in" "$WORK/npm-ci.log" &&
  ok "Prisma engine unavailable: committed client verified against schema and Prisma version" ||
  ok "prisma generate ran (engine available)"
if compgen -G "node_modules/@prisma/engines/schema-engine-*" > /dev/null; then
  echo "note  a schema engine is present (from a cache or the network)"
else
  ok "no Prisma schema engine installed: nothing below depends on it"
fi
[ -f src/generated/prisma/client.ts ] && ok "Prisma Client present" || fail "Prisma Client missing"

step "static checks and unit tests"
npm run typecheck > /dev/null && ok "typecheck" || fail "typecheck"
npm run build > /dev/null && ok "build" || fail "build"
npm test > "$WORK/unit.log" 2>&1 && ok "unit tests: $(grep -oE 'Tests +[0-9]+ passed' "$WORK/unit.log")" || { tail -20 "$WORK/unit.log"; fail "unit tests"; }

if [ -n "${DATABASE_URL:-}" ] && [ -n "${REDIS_URL:-}" ]; then
  step "database setup without Prisma's engine"
  npm run db:setup > "$WORK/db-setup.log" 2>&1 || { cat "$WORK/db-setup.log"; fail "db:setup"; }
  grep -E "Migrations at|Templates|Sequences" "$WORK/db-setup.log"
  ok "migrations and seed"
  npm run doctor > "$WORK/doctor.log" 2>&1 && ok "doctor: all checks passed" || { cat "$WORK/doctor.log"; fail "doctor"; }

  step "start the compiled API and worker, then stop them"
  PORT=${VERIFY_PORT:-3099} NODE_ENV=production node dist/server.js > "$WORK/api.log" 2>&1 &
  API=$!
  NODE_ENV=production node dist/worker.js > "$WORK/worker.log" 2>&1 &
  WORKER=$!
  ready=""
  for _ in $(seq 1 60); do
    ready=$(node -e "fetch('http://127.0.0.1:${VERIFY_PORT:-3099}/health/ready').then(r=>r.text()).then(t=>console.log(t)).catch(()=>{})")
    # Right after start, Redis may still be connecting (status "error"): wait for "ok".
    [[ "$ready" == *'"status":"ok"'* ]] && break
    sleep 0.5
  done
  echo "ready: $ready"
  [[ "$ready" == *'"status":"ok"'* ]] && ok "API ready (database and redis ok)" || fail "API not ready"
  sleep 2
  kill -0 "$WORKER" 2> /dev/null && ok "worker running" || { tail -20 "$WORK/worker.log"; fail "worker exited"; }
  kill -TERM "$API" "$WORKER"
  wait "$API" && wait "$WORKER" && ok "both exited 0 on SIGTERM" || fail "shutdown"
else
  echo "skip  DATABASE_URL/REDIS_URL not set: db:setup and doctor not run"
fi

if [ -n "${TEST_DATABASE_URL:-}" ] && [ -n "${TEST_REDIS_URL:-}" ]; then
  step "integration and E2E tests"
  npm run test:integration > "$WORK/integration.log" 2>&1 && ok "integration: $(grep -oE 'Tests +[0-9]+ passed' "$WORK/integration.log")" || { tail -20 "$WORK/integration.log"; fail "integration tests"; }
  npm run test:e2e > "$WORK/e2e.log" 2>&1 && ok "e2e: $(grep -oE 'Tests +[0-9]+ passed' "$WORK/e2e.log")" || { tail -20 "$WORK/e2e.log"; fail "e2e tests"; }
else
  echo "skip  TEST_DATABASE_URL/TEST_REDIS_URL not set: integration and E2E tests not run"
fi

step "done"
# A successful run deletes its work directory (~500 MB with node_modules); failures keep it for
# the logs. VERIFY_KEEP=1 keeps it either way.
if [ "${VERIFY_KEEP:-}" = "1" ]; then
  echo "Verified in $WORK (kept: VERIFY_KEEP=1)."
else
  cd /
  rm -rf -- "$WORK"
  echo "Verified; work directory removed."
fi
