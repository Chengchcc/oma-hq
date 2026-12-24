#!/usr/bin/env bash
# Install a standalone systemd unit for the local `oma node` execution daemon
# outside `my-agent-team-backend.service`'s cgroup so backend restarts never
# kill live PTY terminals or in-flight ACP child runs (ADR 0088).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUN_BIN="${BUN_BIN:-$(command -v bun || echo /root/.bun/bin/bun)}"
UNIT_PATH="/etc/systemd/system/my-agent-team-node.service"
ROOTS="${OMA_NODE_ROOTS:-$REPO_ROOT}"

cat > "$UNIT_PATH" <<EOF
[Unit]
Description=OmaHQ Local Execution Node (ADR 0088)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_ROOT
ExecStart=$BUN_BIN $REPO_ROOT/apps/oh-my-agent/src/cli.ts node up --root $ROOTS
Restart=always
RestartSec=3
Environment=HOME=${HOME:-/root}
Environment=PATH=/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now my-agent-team-node.service
systemctl status --no-pager -l my-agent-team-node.service || true
