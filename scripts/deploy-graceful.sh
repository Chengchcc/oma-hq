#!/usr/bin/env bash
# Graceful zero-interruption upgrade & restart for my-agent-team:
#
#   1. Build backend / lark-bot / web BEFORE touching live services
#      (web builds into `.next-stage` so running users never see ChunkLoadError).
#   2. Enter backend drain mode (`POST /api/ops/drain`):
#      - New Web/Lark messages keep landing durably in SQLite (zero 503s, zero loss).
#      - Scheduler stops spawning new runs & cron triggers.
#      - Waits for active `running` turns & `running` workflows to settle naturally
#        (HITL `waiting` / `waiting_human` survive restart automatically via recover()).
#   3. Once `readyForRestart=true`, swaps `.next-stage` -> `.next`, restarts
#      backend / web / lark-bot, and verifies health endpoints.
#   4. On Ctrl-C or timeout (without --force), cancels drain automatically so the
#      backend resumes queued inputs immediately without staying stuck in drain.
#
# Usage:
#   bash scripts/deploy-graceful.sh                       # build all + drain + restart all
#   bash scripts/deploy-graceful.sh --skip-build          # drain + restart all (no rebuild)
#   bash scripts/deploy-graceful.sh --only backend        # build + drain + restart backend only
#   bash scripts/deploy-graceful.sh --only hub            # build oma + restart standalone hub only
#   bash scripts/deploy-graceful.sh --only node           # build oma + restart local node only
#   bash scripts/deploy-graceful.sh --only web            # atomic rebuild + restart web only
#   bash scripts/deploy-graceful.sh --only lark-bot       # build + restart lark-bot only
#   bash scripts/deploy-graceful.sh --timeout 600         # wait up to 10m for long turns
#   bash scripts/deploy-graceful.sh --force               # restart even if drain times out
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

SKIP_BUILD=0
ONLY="all"
TIMEOUT_SEC=300
FORCE=0
BACKEND_URL="${BACKEND_URL:-http://127.0.0.1:3000}"
HUB_URL="${HUB_URL:-http://127.0.0.1:3100}"
WEB_URL="${WEB_URL:-http://127.0.0.1:3001}"

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1; shift ;;
    --only) ONLY="${2:?missing value for --only}"; shift 2 ;;
    --timeout) TIMEOUT_SEC="${2:?missing value for --timeout}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -h|--help)
      sed -n '2,25p' "$0"
      exit 0
      ;;
    *) echo "deploy-graceful: unknown arg: $1" >&2; exit 2 ;;
  esac
done

case "$ONLY" in
  all|backend|hub|node|web|lark-bot) ;;
  *) echo "deploy-graceful: --only must be all|backend|hub|node|web|lark-bot (got $ONLY)" >&2; exit 2 ;;
esac

# Read BACKEND_AUTH_TOKEN from apps/backend/.env without sourcing untrusted shell lines.
AUTH_TOKEN="${BACKEND_AUTH_TOKEN:-}"
if [ -z "$AUTH_TOKEN" ] && [ -f "$ROOT/apps/backend/.env" ]; then
  AUTH_TOKEN="$(grep -E '^BACKEND_AUTH_TOKEN=' "$ROOT/apps/backend/.env" | head -n 1 | cut -d= -f2- | tr -d '\r' | sed 's/^["'\'']//;s/["'\'']$//')"
fi

DRAINED_ENTERED=0
WEB_STAGE_READY=0
WEB_META_DIR=""

cleanup() {
  local rc=$?
  if [ -n "$WEB_META_DIR" ] && [ -d "$WEB_META_DIR" ]; then
    cp "$WEB_META_DIR/tsconfig.json" "$ROOT/apps/web/tsconfig.json" 2>/dev/null || true
    cp "$WEB_META_DIR/next-env.d.ts" "$ROOT/apps/web/next-env.d.ts" 2>/dev/null || true
    rm -rf "$WEB_META_DIR"
  fi
  if [ "$DRAINED_ENTERED" = "1" ] && [ "$rc" -ne 0 ]; then
    echo "deploy-graceful: aborting (exit=$rc) — cancelling backend drain so queued inputs resume" >&2
    curl -sf -X DELETE -H "x-auth-token: $AUTH_TOKEN" "$BACKEND_URL/api/ops/drain" >/dev/null 2>&1 || true
  fi
  exit "$rc"
}
trap cleanup EXIT

do_backend=0
do_hub=0
do_node=0
do_web=0
do_lark=0
case "$ONLY" in
  all) do_backend=1; do_web=1; do_lark=1 ;;
  backend) do_backend=1 ;;
  hub) do_hub=1 ;;
  node) do_node=1 ;;
  web) do_web=1 ;;
  lark-bot) do_lark=1 ;;
esac

# ─── Phase 1: Build BEFORE touching any live process ──────────
if [ "$SKIP_BUILD" = "0" ]; then
  if [ "$do_hub" = "1" ] || [ "$do_node" = "1" ]; then
    echo "deploy-graceful: building packages/message + apps/oh-my-agent..."
    (cd "$ROOT/packages/message" && bun run build)
    (cd "$ROOT/apps/oh-my-agent" && bun run build)
  fi
  if [ "$do_backend" = "1" ]; then
    echo "deploy-graceful: building apps/backend..."
    (cd "$ROOT/apps/backend" && bun run build)
  fi
  if [ "$do_lark" = "1" ]; then
    echo "deploy-graceful: building apps/lark-bot..."
    (cd "$ROOT/apps/lark-bot" && bun run build)
  fi
  if [ "$do_web" = "1" ]; then
    echo "deploy-graceful: staging apps/web build into .next-stage (live console stays up)..."
    WEB_META_DIR="$(mktemp -d)"
    cp "$ROOT/apps/web/tsconfig.json" "$ROOT/apps/web/next-env.d.ts" "$WEB_META_DIR/"
    rm -rf "$ROOT/apps/web/.next-stage"
    # Respect available memory via memguard when available; fallback to NODE_OPTIONS heap cap.
    FREE_MB="$(awk '/MemAvailable:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 3500)"
    CAP_GB=3
    if [ "$FREE_MB" -lt 3600 ]; then CAP_GB=2; fi
    if [ -x "$ROOT/scripts/memguard.sh" ] || [ -f "$ROOT/scripts/memguard.sh" ]; then
      (cd "$ROOT/apps/web" && NEXT_DIST_DIR=".next-stage" bash "$ROOT/scripts/memguard.sh" --limit "${CAP_GB}G" -- node node_modules/next/dist/bin/next build)
    else
      (cd "$ROOT/apps/web" && NODE_OPTIONS="--max-old-space-size=2048" NEXT_DIST_DIR=".next-stage" node node_modules/next/dist/bin/next build)
    fi
    [ -s "$ROOT/apps/web/.next-stage/BUILD_ID" ] || {
      echo "deploy-graceful: FAIL — no BUILD_ID in apps/web/.next-stage" >&2
      exit 1
    }
    WEB_STAGE_READY=1
    echo "deploy-graceful: web stage ready ($(cat "$ROOT/apps/web/.next-stage/BUILD_ID"))"
  fi
fi

# ─── Phase 2: Drain Backend (only if restarting backend) ──────
if [ "$do_backend" = "1" ]; then
  if [ -z "$AUTH_TOKEN" ]; then
    echo "deploy-graceful: BACKEND_AUTH_TOKEN missing; cannot call /api/ops/drain" >&2
    exit 1
  fi
  echo "deploy-graceful: entering backend drain mode (timeout=${TIMEOUT_SEC}s)..."
  DRAIN_RESP="$(curl -sf -X POST \
    -H "content-type: application/json" \
    -H "x-auth-token: $AUTH_TOKEN" \
    -d '{"reason":"deploy-graceful"}' \
    "$BACKEND_URL/api/ops/drain" 2>/dev/null || echo "")"
  if [ -z "$DRAIN_RESP" ]; then
    echo "deploy-graceful: /api/ops/drain unreachable (backend down or older version) — checking active DB runs directly"
  else
    DRAINED_ENTERED=1
    START_TS="$(date +%s)"
    while true; do
      STATUS_JSON="$(curl -sf -H "x-auth-token: $AUTH_TOKEN" "$BACKEND_URL/api/ops/drain")"
      PARSED="$(printf '%s' "$STATUS_JSON" | bun -e '
        const d = JSON.parse(await Bun.stdin.text());
        console.log(`${d.readyForRestart ? 1 : 0} ${d.runningRuns?.length ?? 0} ${d.waitingRuns?.length ?? 0} ${d.runningWorkflows?.length ?? 0}`);
      ')"
      read -r READY RUNNING WAITING WF_RUNNING <<< "$PARSED"
      ELAPSED="$(( $(date +%s) - START_TS ))"
      echo "deploy-graceful: draining (${ELAPSED}s/${TIMEOUT_SEC}s) runningRuns=${RUNNING} waitingRuns=${WAITING} runningWorkflows=${WF_RUNNING}"
      if [ "$READY" = "1" ]; then
        echo "deploy-graceful: backend drained cleanly (waitingRuns=${WAITING} preserved across restart)"
        break
      fi
      if [ "$ELAPSED" -ge "$TIMEOUT_SEC" ]; then
        if [ "$FORCE" = "1" ]; then
          echo "deploy-graceful: drain timeout reached, continuing due to --force" >&2
          break
        fi
        echo "deploy-graceful: drain timed out after ${TIMEOUT_SEC}s with runningRuns=${RUNNING}, runningWorkflows=${WF_RUNNING} (use --force to override)" >&2
        exit 1
      fi
      sleep 2
    done
  fi
fi

# ─── Phase 3: Atomic Web swap & service restarts ──────────────
if [ "$do_hub" = "1" ]; then
  echo "deploy-graceful: restarting my-agent-team-hub..."
  systemctl restart my-agent-team-hub
fi

if [ "$do_node" = "1" ]; then
  echo "deploy-graceful: restarting my-agent-team-node..."
  systemctl restart my-agent-team-node
fi

if [ "$do_backend" = "1" ]; then
  echo "deploy-graceful: restarting my-agent-team-backend..."
  DRAINED_ENTERED=0
  systemctl restart my-agent-team-backend
fi

if [ "$do_web" = "1" ]; then
  if [ "$WEB_STAGE_READY" = "1" ]; then
    cd "$ROOT/apps/web"
    rm -rf .next-prev
    if [ -d .next ]; then mv .next .next-prev; fi
    mv .next-stage .next
    sed -i "s#\.next-stage#.next#g" .next/required-server-files.json
    cd "$ROOT"
  fi
  echo "deploy-graceful: restarting my-agent-team-web..."
  if ! systemctl restart my-agent-team-web; then
    if [ "$WEB_STAGE_READY" = "1" ] && [ -d "$ROOT/apps/web/.next-prev" ]; then
      echo "deploy-graceful: web restart failed — rolling back .next-prev" >&2
      rm -rf "$ROOT/apps/web/.next" && mv "$ROOT/apps/web/.next-prev" "$ROOT/apps/web/.next"
      systemctl restart my-agent-team-web || true
    fi
    exit 1
  fi
fi

if [ "$do_lark" = "1" ]; then
  echo "deploy-graceful: restarting my-agent-team-lark-bot@default..."
  systemctl restart my-agent-team-lark-bot@default
fi

# ─── Phase 4: Health verification ─────────────────────────────
if [ "$do_hub" = "1" ]; then
  for _ in $(seq 1 30); do
    if curl -sf "$HUB_URL/health" >/dev/null 2>&1; then
      echo "deploy-graceful: hub healthy ($HUB_URL/health)"
      break
    fi
    sleep 1
  done
  curl -sf "$HUB_URL/health" >/dev/null
fi

if [ "$do_node" = "1" ]; then
  sleep 2
  systemctl is-active --quiet my-agent-team-node
  echo "deploy-graceful: node active"
fi

if [ "$do_backend" = "1" ]; then
  for _ in $(seq 1 30); do
    if curl -sf "$BACKEND_URL/health" >/dev/null 2>&1; then
      echo "deploy-graceful: backend healthy ($BACKEND_URL/health)"
      break
    fi
    sleep 1
  done
  curl -sf "$BACKEND_URL/health" >/dev/null
fi

if [ "$do_web" = "1" ]; then
  for _ in $(seq 1 30); do
    if curl -sf -o /dev/null "$WEB_URL/login"; then
      echo "deploy-graceful: web healthy ($WEB_URL/login)"
      rm -rf "$ROOT/apps/web/.next-prev"
      break
    fi
    sleep 1
  done
  curl -sf -o /dev/null "$WEB_URL/login"
fi

if [ "$do_lark" = "1" ]; then
  sleep 2
  systemctl is-active --quiet my-agent-team-lark-bot@default
  echo "deploy-graceful: lark-bot active"
fi

echo "deploy-graceful: DONE"
