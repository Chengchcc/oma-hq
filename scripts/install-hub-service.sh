#!/usr/bin/env bash
# Install a standalone systemd unit for the Zero-DB `oma hub` edge relay (ADR 0090)
# outside `my-agent-team-backend.service`'s cgroup so Manager restarts never drop
# `/ws/node` connections or spliced `/ws/coding/:id` PTY streams.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUN_BIN="${BUN_BIN:-$(command -v bun || echo /root/.bun/bin/bun)}"
UNIT_PATH="/etc/systemd/system/my-agent-team-hub.service"
HUB_HOST="${OMA_HUB_HOST:-127.0.0.1}"
HUB_PORT="${OMA_HUB_PORT:-3100}"
HUB_ID="${OMA_HUB_ID:-$(hostname)}"
HUB_SOCKET="${OMA_HUB_SOCKET:-${HOME:-/root}/.oma/hub/manager.sock}"
PUBKEYS_FILE="${OMA_MANAGER_PUBKEYS_FILE:-$REPO_ROOT/apps/backend/.backend-data/manager-ed25519.json}"
UPSTREAM_FLAG=""
if [ -n "${OMA_HUB_MANAGER_UPSTREAM:-}" ]; then
  UPSTREAM_FLAG="--manager-upstream ${OMA_HUB_MANAGER_UPSTREAM}"
fi

cat > "$UNIT_PATH" <<EOF
[Unit]
Description=OmaHQ Edge Hub Relay (ADR 0090 Zero-DB)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_ROOT
ExecStart=$BUN_BIN $REPO_ROOT/apps/oh-my-agent/src/cli.ts hub up --host $HUB_HOST --port $HUB_PORT --hub-id $HUB_ID --socket $HUB_SOCKET --manager-pubkeys-file $PUBKEYS_FILE $UPSTREAM_FLAG
Restart=always
RestartSec=2
NoNewPrivileges=true
Environment=HOME=${HOME:-/root}
Environment=PATH=/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now my-agent-team-hub.service
systemctl status --no-pager -l my-agent-team-hub.service || true
