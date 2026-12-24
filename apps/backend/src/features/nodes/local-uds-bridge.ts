import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NodeGateway, NodeSocketLike } from "./gateway.js";

export interface LocalNodeUdsBridge {
  readonly socketPath: string;
  stop(): void;
}

/**
 * Connects the Backend Hub's `NodeGateway` to the standalone local `oma node`
 * daemon over its Unix Domain Socket (`~/.oma/node/node.sock`), registering it
 * as `nodeId = "local"`. When connected, local `/coding` PTYs and ACP runs
 * execute inside `my-agent-team-node.service` (outside backend's cgroup) so
 * backend restarts never kill live terminals or in-flight runs.
 */
export function startLocalNodeUdsBridge(
  gateway: NodeGateway,
  opts?: { socketPath?: string; reconnectMs?: number },
): LocalNodeUdsBridge {
  const nodeHome = process.env.OMA_NODE_HOME?.trim() || join(homedir(), ".oma", "node");
  const socketPath =
    opts?.socketPath ?? process.env.OMA_NODE_SOCKET?.trim() ?? join(nodeHome, "node.sock");
  const reconnectMs = opts?.reconnectMs ?? 3_000;

  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSocket: { write: (d: string) => number; end: () => void } | null = null;
  let activeSocketLike: NodeSocketLike | null = null;

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, reconnectMs);
    retryTimer.unref?.();
  };

  const handleDisconnect = (reason: string) => {
    if (activeSocket && activeSocketLike) {
      const sl = activeSocketLike;
      activeSocket = null;
      activeSocketLike = null;
      gateway.handleSocketClose("local", sl, reason);
    }
    scheduleReconnect();
  };

  const connect = () => {
    if (stopped) return;
    if (!existsSync(socketPath)) {
      scheduleReconnect();
      return;
    }
    let buf = "";
    const decoder = new TextDecoder();
    Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          if (stopped) {
            socket.end();
            return;
          }
          const sockLike: NodeSocketLike = {
            send(data: string) {
              socket.write(`${data}\n`);
            },
            close() {
              socket.end();
            },
          };
          activeSocket = socket;
          activeSocketLike = sockLike;
          gateway.handleSocketOpen("local", sockLike);
        },
        data(_socket, chunk) {
          buf += decoder.decode(chunk, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) gateway.handleSocketMessage("local", line);
            nl = buf.indexOf("\n");
          }
        },
        close() {
          handleDisconnect("uds_closed");
        },
        error() {
          handleDisconnect("uds_error");
        },
      },
    }).catch(() => {
      scheduleReconnect();
    });
  };

  connect();

  return {
    socketPath,
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (activeSocket) {
        try {
          activeSocket.end();
        } catch {
          // ignore
        }
        activeSocket = null;
        activeSocketLike = null;
      }
    },
  };
}
