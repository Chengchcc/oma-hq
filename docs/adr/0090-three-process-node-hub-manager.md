# ADR 0090: 三进程物理拆分（Node · Hub · Manager 边界、控制面协议与非对称验签）

- **状态**：Implemented（2026-12-25 全 5 期落地：Phase 0 pong 超时与 ACP `rpc.resume`、Phase 1 Ed25519 非对称签验、Phase 2 独立 Zero-DB `oma hub` 与 PTY 内存直通拼接、Phase 3 HTTP + `/ws/ahp` 双向隧道与三进程部署脚本、Phase 4 `mgr.splice_transfer` + `artifact.{put,get,list,delete}` 经 Hub 内存直通拼接且字节不回传 Manager）
- **日期**：2026-12-25
- **相关**：[设计哲学](../architecture/design-philosophy.md)、[ADR 0040](./0040-run-contract-acp-surface-contract-ahp.md)、[ADR 0085](./0085-observability-telemetry-and-evals.md)、[ADR 0087](./0087-era-telemetry-spans.md)、[ADR 0088](./0088-hub-relay-and-remote-nodes.md)、[ADR 0089](./0089-distributed-resource-addressing-and-node-materialization.md)

## 1. 背景与拆分动机

[ADR 0088](./0088-hub-relay-and-remote-nodes.md) 已把本机与远程执行层拆成独立守护进程 `oma node`，但 **Hub**（公网接入与连接中继）和 **Manager**（SQLite 账本与业务控制面）目前仍合在同一个 `apps/backend` 进程内。这留下三个现实限制：

1. **Manager 发版重启必断长连接**：重启 `apps/backend` 会踢掉全部远程节点的 `/ws/node` 连接以及浏览器的 `/ws/coding/:id`、`/ws/ahp` 连接，迫使所有端进入重连窗口。
2. **业务数据与密钥被迫留在公网主机**：只要 Hub 与 Manager 合进程，承载 SQLite 账本、LLM API Keys、Lark 凭据和用户会话的进程就必须部署在公网入口机上，无法把控制面藏在内网或个人主机之后。
3. **接入边界不干净**：ADR 0088 D1/D8 曾允许“拆分后 Hub 可保留对 `node` / `node_pairing_token` 的受限 SQLite 访问”。只要 Hub 碰了 SQLite，Hub 与 Manager 就只能绑在同一台机器的同一块磁盘上，不仅失去“公网薄 Hub + 内网 Manager”的部署自由，还会引入跨进程 WAL 写锁争用与 schema 耦合。

本 ADR 正式确立 **Node、Hub、Manager 三进程物理拆分** 的架构边界、信任模型、非对称验签机制、控制面协议与故障恢复语义。

---

## 2. 核心架构决策

### D1 三进程硬边界：Hub 严格 Zero-DB

```
Web (Next.js) / Lark Bot / Webhook / oma CLI
        │  HTTPS / WSS (/api/*, /ws/ahp, /ws/coding/:id)
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Process 1: Hub（`oma hub` · 边缘接入与中继 · Zero-DB）                 │
│  - 持有全部长连接：/ws/node、/ws/coding/:id、/ws/ahp                  │
│  - 零 SQLite、零持久化状态、零业务/模型密钥、零子进程、零工作区磁盘     │
│  - 仅持 Manager Ed25519 公钥（只验不签）+ 可选 TLS 私钥（建议前置反代） │
│  - 直通拼接：/ws/coding/:id 与目标 Node 的 pty.* 在 Hub 内存直通       │
│  - 传输治理：ping/pong 超时踢离线、单帧 ≤ 256 KiB、背压与限流          │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ 控制面双向通道 (/ws/manager 或 UDS)
                                │ （Manager 主动连 Hub；支持同机 UDS 与跨 NAT WSS）
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Process 2: Manager（`apps/backend` · 产品控制面 · 可藏在内网/NAT 后）   │
│  - 唯一事实源：SQLite（会话账本、Node 注册表、Workflow、Eval、Wiki）    │
│  - 唯一签名权威：持 Ed25519 私钥，签发短时票据与高危 Node 执行指令      │
│  - 业务编排：PA 调度、AgentRun 状态机、Workflow 引擎、product-tools    │
│  - 可观测存储：ERA Span 投影、byNode 统计、失败收件箱、AI 诊断          │
└──────────────────────────────────────────────────────────────────────┘
                                ▲  (控制帧经 Hub 中继；高危帧带 Manager 签名)
┌───────────────────────────────┴──────────────────────────────────────┐
│ Process 3: Node（`oma node` · 每台执行机一个 · Harness 无关）          │
│  - 本机执行：NativePtyHost、AcpHost、Git/Workspace、Sysmon、私有 MCP   │
│  - 端到端验签：持 Manager Ed25519 公钥，拒绝未签名或重放的高危执行指令  │
│  - 统一接入：远程机器与本机 local 一律连 Hub（WSS 或本机 UDS）          │
│  - 本地直连：保留 ~/.oma/node/node.sock 供本机 `oma attach` 使用       │
└──────────────────────────────────────────────────────────────────────┘
```

**明确修订 ADR 0088 D1/D8**：废止“Hub 可对 `node` / `node_pairing_token` 保留受限 DB 访问”的选项。三进程拆分后的职责与禁令如下：

| 维度 | **Hub** | **Manager** | **Node** |
|---|---|---|---|
| **进程形态** | 复用 `oma hub` 懒加载子命令（零新增 npm 包） | `apps/backend`（纯控制面） | `oma node`（现有守护进程） |
| **持久化状态** | **无**（纯内存连接表、路由表、有界短时缓冲） | **唯一 SQLite + Git 文件**（Workflow/Wiki） | 本地 `link.json`、工作区磁盘、Skill 缓存 |
| **静态密钥与凭据** | 仅 `managerPubKeys`（公钥，无签发能力）；TLS 私钥建议由前置反代持有 | Ed25519 私钥、LLM API Keys、Lark 凭据、用户鉴权、Node `token_hash` | 本机 CLI 登录态、本机 Git 凭据、`nodeToken`、`managerPubKeys` |
| **禁止触碰** | SQLite、模型调用、子进程、工作区磁盘、票据/命令签发 | 公网监听（可只出站连 Hub）、直接执行子进程 | 数据库、全局策略裁决、其他节点资源 |

### D2 信任模型与密钥边界（受信任私有薄 Hub + Ed25519 端到端验签）

不把 Hub 包装成“零密钥、零风险的绝对盲中继”，而是把静态密钥、过路明文与爆炸半径三条线划清：

1. **静态零业务落盘，但承认 TLS 私钥边界**
   - Hub 主机磁盘上不存在 SQLite 账本、LLM API Keys、Lark App Secret、Node `token_hash` 或用户代码。
   - 若公网 HTTPS/WSS 由 Hub 自己终结，域名 TLS 私钥就在 Hub 主机上；**生产推荐在 Hub 前放置 Caddy / Nginx / Cloudflare 终结 TLS**，使 `oma hub` 进程本身不接触任何私钥。
2. **废除对称共享密钥，改用 Ed25519 非对称密钥对**
   - Manager 持唯一 Ed25519 私钥（支持 `kid` 版本标识）；Hub 与 Node 只配置公钥列表 `managerPubKeys: Array<{ kid, pubKey }>`（支持双公钥滚动轮换，零停机换钥）。
   - **为什么不用对称密钥**：如果 Hub 与 Manager 共用对称密钥，公网 Hub 一旦失陷，攻击者就能自行伪造任意 `pty` / `artifact` 票据。换成 Ed25519 后，Hub 只验不签，哪怕 Hub 配置文件全部泄露，也无法伪造任何票据或 Manager 身份。
3. **高危 Node 指令端到端签名（防 Hub 失陷反控 Node）**
   - 节点在 `POST /api/nodes/pair` 兑换配对码时，Manager 同时返回 `managerPubKeys` 并写入节点本地 `link.json`（`0600`）。
   - 以下高危执行帧由 Manager 用私钥对规范化载荷 `{ kid, nodeId, type, ts, nonce, payloadHash }` 签名并附带 `sig` 字段：
     - `acp.spawn`、`pty.open`、`git.inspect`；
     - [ADR 0089](./0089-distributed-resource-addressing-and-node-materialization.md) 的 `workspace.*` 写操作、`artifact.put` / `artifact.delete` / `artifact.deliver`、`skill.sync`。
   - Node 执行前必须用本地 `managerPubKeys` 验签，并校验 `|now - ts| <= 60s` 与 `nonce` 去重窗口；验签失败直接拒绝并返回 `node.error(code: "INVALID_SIGNATURE")`。
   - **安全结果**：即使公网 Hub 进程被完全攻破，攻击者也**无法冒充 Manager 在任何在线 Node（包括个人电脑）上执行命令或读写文件**。
4. **明确承认过路明文边界（In-transit）**
   - 因为 Surface 与 Node 全经 Hub 终结 TLS，Web 的 `x-auth-token` / 登录请求、Node 的 `nodeToken`、用户在前端新提交的 API Key 都会以明文经过 Hub 内存。
   - 因此 Hub 定位是**用户自建的私有可信边缘节点**（不是不可信第三方中继）。应对手段：Hub 代码面极简（无业务依赖）、非 root 最小权限运行、不记录请求体/Header 敏感字段。若未来需要连过路明文也不信任公网主机，应直接切换底层加密私网（Tailscale / WireGuard），不在应用层重造浏览器端 E2EE。

### D3 统一外部入口：Surface 与 Node 全经 Hub

公网或集群对外只暴露 **Hub 一个端口**，所有外部流量统一从 Hub 进入，按路径分成四类处理：

| 入口路径 | 谁终结连接 | 转发方式 | 说明 |
|---|---|---|---|
| `GET /health` | Hub | Hub 本地直接返回 | 返回 `{ status, hubId, managerConnected, onlineNodes }` |
| `WS /ws/node` | Hub | 握手问 Manager 验权；心跳与限流留在 Hub；业务帧转 Manager | 远程节点走 WSS，本机 `local` 节点可走 UDS/loopback |
| `WS /ws/coding/:id` | Hub | **Hub 内存直通拼接（splice）**到目标 Node 的 `pty.*` | 凭 Manager Ed25519 签发的短时票据接入，高频字节不经过 Manager |
| `WS /ws/ahp` | Hub | 双向转发给 Manager | 浏览器/Lark 实时会话订阅 |
| `/api/*`（含 `/api/nodes/pair`、`/api/workflow-triggers/*`） | Hub | 反向代理到 Manager | 同机/VPC 可直连 Manager 上游；跨 NAT 走控制通道封装 |

**终端直通拼接（PTY Splice）流程**：
1. 浏览器向 `/api/coding/terminals/:id/ticket` 请求票据（经 Hub 代理到 Manager）。
2. Manager 校验操作员身份与终端归属，使用 Ed25519 私钥签发短时票据（有效期 60s），载荷包含 `{ kid, kind: "pty", terminalId, nodeId, sessionId, exp }` 与 `sig`。
3. 浏览器连 Hub `WS /ws/coding/:id?ticket=...`，Hub 用 `managerPubKeys` 本地验签通过后，将浏览器 WS 直接绑定到 `nodeId` 上对应 `sessionId` 的 `pty.attach` / `pty.data` / `pty.resize` 流。
4. 即使 Manager 此时重启，正在运行的终端输入输出完全不受影响。

### D4 Manager 主动出站连 Hub（对称控制面通道 `/ws/manager`）

无论同机三进程还是公网部署，一律采用 **Manager 主动连向 Hub** 的单向发起模式：
- **同机部署**：Hub 监听本机 UDS `~/.oma/hub/manager.sock`（权限 `0600`），Manager 启动后连接该 Socket。
- **跨网部署（公网薄 Hub + 内网 Manager）**：Hub 暴露 `WSS /ws/manager`，内网 Manager 主动出站建连，彻底穿透 NAT，内网不需开任何入站端口。

**连接鉴权与防脑裂**：
- 握手采用挑战-应答：Hub 建连时发随机 `challenge`（32 bytes），Manager 用 Ed25519 私钥对 `{ challenge, managerId, epoch, ts }` 签名回传 `mgr.hello`，Hub 用 `managerPubKeys` 验签，防重放且零共享密钥。
- 同一个 Hub 同一时刻只承认一个活跃 Manager 连接；新连接携带更高 `epoch`（或正常重连）时顶替旧连接（旧连接以 close code `4000` 关闭）。

**控制面协议帧（`packages/message/src/hub-wire.ts`，由 `@chengchenccc/message` 导出）**：

1. **握手与状态对账**
   - `hub.challenge { challenge, hubId, protocolVersion }`
   - `mgr.hello { protocolVersion, managerId, epoch, ts, kid, sig }`
   - `hub.hello_ack { accepted, hubId, protocolVersion, onlineNodes: NodeOnlineSnapshot[], activePtySessions: PtyBindingSummary[], reason? }`
   - Manager 重启重连后，依据 `hub.hello_ack` 中的在线快照立即同步节点在线态与在途终端绑定，不丢状态。
2. **节点鉴权与生命周期**
   - `hub.node_auth_req { reqId, nodeId, token, hello }` → `mgr.node_auth_res { reqId, accepted, reason?, heartbeatMs, pongTimeoutMs, metricsMs }`
   - `hub.node_online { nodeId, connectedAt }` / `hub.node_offline { nodeId, ts, reason }`
   - `mgr.node_disconnect { nodeId, code, reason }`（操作员在 Web 点击吊销时，Manager 指示 Hub 以 `4002` 踢下线）
3. **节点业务帧透传**
   - `hub.node_frame { nodeId, frame }` / `mgr.node_frame { nodeId, frame }`
   - 承载现有 `acp.*`、`git.*`、`mcp.http_*`、`node.metrics` 以及 [ADR 0089](./0089-distributed-resource-addressing-and-node-materialization.md) 的 `workspace.*`、`skill.sync`、`artifact.*`。高危下行帧自带 Manager 的 `sig`，Hub 原样透传、不做修改。
4. **表面流量代理（NAT 后 Manager 模式）**
   - HTTP 代理：`hub.http_req { reqId, method, path, headers, body? }` → `mgr.http_res` / `mgr.http_chunk`（支持 SSE） / `hub.http_cancel`（复用现有 `mcp.http_*` 的流控形态）。
   - AHP 代理：`hub.ahp_open { connId, query, headers }` / `hub.ahp_frame { connId, data }` / `hub.ahp_close { connId, code, reason }` 与对称的 `mgr.ahp_frame` / `mgr.ahp_close`。
   - **同机/VPC 捷径**：若 Hub 配置了 `HUB_MANAGER_HTTP_UPSTREAM`（例如本机 UDS 或 `http://127.0.0.1:3000`），`/api/*` 与 `/ws/ahp` 直接走 HTTP/WS 反代，省去控制通道的 JSON 二次封装；仅当 Manager 位于 NAT 后时启用隧道代理。
5. **大流直通拼接（衔接 ADR 0089 D10）**
   - `mgr.splice_transfer { transferId, fromNodeId, toNodeId, signedReadFrame, signedWriteInitFrame, expectedSha256? }` → `hub.splice_progress` / `hub.splice_done { transferId, ok, bytes, sha256, error? }`。
   - 跨机 `artifact.deliver`（A → Hub → B）在 Hub 内存按分片（≤ 256 KiB）流式拼接并做 sha256 校验，大文件不经过 Manager；且读写指令均由 Manager 签名、目标节点独立验签。

### D5 传输层可靠性与心跳统一（同步补齐 ADR 0088 缺口）

拆成三进程后，链路可靠性由 Hub 统一兜底，同时补齐当前 ADR 0088 实现中的两处实质缺口：

1. **双向心跳与 pong 超时**：
   - 统一参数：`heartbeatMs = 15_000`，`pongTimeoutMs = 30_000`。
   - Hub 侧为每条 `/ws/node` 连接记录 `lastPongAt`；连续两轮（超过 `pongTimeoutMs`）未收到匹配 `seq` 的 `node.pong`，Hub 主动关闭连接并向 Manager 发送 `hub.node_offline`，消除 NAT 半开假在线。
   - Node 侧同步增加 watchdog：超过 `2 × heartbeatMs` 未收到 `node.ping` 即主动触发重连。
   - `Hub ↔ Manager` 通道沿用同样的双向 ping/pong 与超时判定。
2. **ACP 断线补帧（让 90s 宽限真正可用）**：
   - 当前 `gateway.ts` 虽然保留了 90s `RECONNECT_GRACE_MS`，但 `AcpHost` 没有 `SpoolBuffer`，断连期间的 `acp.stdout` 行会被 `NodeDaemon.broadcast` 直接丢弃，导致重连后 JSON-RPC 挂死。
   - 为 `AcpHost` 每个活跃 `streamId` 增加有界 `SpoolBuffer`（512 KiB / 单调 `seq`），并在 `node-wire.ts` 补齐 `rpc.resume { streams: Array<{ streamId, lastSeq }> }`，使闪断重连后无损补齐丢失的 ACP 帧。
3. **帧上限与流隔离**：
   - 控制帧单帧上限 256 KiB；PTY、Artifact、MCP SSE 等大数据流按片节流，防止慢网大包饿死心跳。

### D6 故障与发版重启语义

| 重启对象 | 影响面 | 恢复方式 |
|---|---|---|
| **重启 Manager** | `/ws/node` 与已建立的 `/ws/coding/:id` **不断线**；重启期间（通常 2–5s）`/api/*` 返回 `503`（`Retry-After: 2`）；在途 `acp.stdout` 暂存 Hub 有界缓冲（每流上限 1 MiB / 30s） | Manager 重新连上 `/ws/manager` → 接收 `hub.hello_ack` 在线快照做 reconcile → 消费缓冲帧继续推进状态机 |
| **重启 Hub** | Manager、Node 与浏览器连接断开；Manager 账本与 Node 上托管的 PTY/ACP 子进程**不退出** | Manager 与 Node 按 `1s → 30s` 退避重连；Node 通过 `SpoolBuffer` 补齐断连期间的 PTY 与 ACP 帧 |
| **重启 Node** | 该机上的 PTY/ACP 中断；其他机器与 Hub/Manager 不受影响 | Hub 通知 `hub.node_offline`，Manager 标记该机在途 Run 中断并在 ERA Span 记录 `node_link_interrupted` |

### D7 本机 `local` 节点收口与可观测归属

1. **消除三套执行分支**：在三进程部署下，本机 `oma node` 也通过 UDS 连向 Hub 并注册为 `local`，`wiring-agent-run.ts` 不再区分“本机 UDS 桥 / 远程 WS”，统一走 `Manager → Hub → Node`。仅在开发/单测未启动独立节点时保留进程内 fallback。
2. **ERA 归因收口**：`wiring-era-spans.ts` 统一读取 Run 调度时冻结的 `run.nodeId`（不再从 `agent.config.runtime_config.default_node_id` 二次反推），同时记录 `hub.id`，避免后续按 Project / Workflow 覆盖节点时归因漂移。
3. **可观测归属不变**：延续 [ADR 0088 D8](./0088-hub-relay-and-remote-nodes.md#d8-可观测服务端的层级归属node-采集--hub-接入--manager-存储与查询)，Hub 不落库、不提供历史查询，只把 `node.metrics` 透传给 Manager，并通过 `/health` 暴露自身实时连接与缓冲指标。

### D8 三种部署形态（一套代码全部覆盖）

1. **开发 / 单测模式（单进程兼容）**：Manager 启动带 `--embedded-hub`（默认用于测试与本地快速开发），进程内直接装配同一份 `HubCore` 模块，无需多起进程，既有测试免改通过。
2. **单机生产三进程**：配置三个独立 systemd 单元：
   - `my-agent-team-node.service`（运行 `oma node up`）
   - `my-agent-team-hub.service`（运行 `oma hub up`）
   - `my-agent-team-manager.service`（运行 `apps/backend` 连接本机 Hub UDS）
   - 发版升级 Manager 时，远程机器和 `/coding` 终端零中断。
3. **公网薄 Hub + 内网 Manager + N 台 Node**：
   - 公网小规格主机（如 1C1G）部署前置反代（Caddy/Nginx 管 TLS）+ `oma hub`（仅配 `managerPubKeys`）；
   - 内网主机或个人工作站运行 Manager（持 Ed25519 私钥、SQLite、LLM Keys、Wiki），出站连公网 Hub `/ws/manager`；
   - 笔记本、Linux 开发机、GPU 机运行 `oma node` + `oma link` 出站连同一个公网 Hub。

---

## 3. 分阶段实施路径

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **Phase 0：补齐 ADR 0088 传输底盘** | Hub 侧 `pongTimeoutMs` 踢离线；Node 侧 watchdog；`AcpHost` 增加 `SpoolBuffer` 与 `rpc.resume`；`wiring-era-spans.ts` 改为读取冻结的 `run.nodeId` | 模拟丢包/半开连接 30s 内准确标离线；模拟 10s 断网期间 ACP 持续吐帧，重连后不丢帧不挂死 |
| **Phase 1：Ed25519 验签 + 进程内解耦 HubCore** | 在 `packages/message/src/hub-wire.ts` 定义 `HubWireFrame` 与 Ed25519 签名/验签工具；配对下发 `managerPubKeys` 且 Node 校验高危帧签名；将 `apps/backend/src/features/nodes/gateway.ts` 拆为无 DB 的 `HubCore` 与 `ManagerHubClient`，默认以 `--embedded-hub` 对接 | `HubCore` 零导入 `bun:sqlite` / Drizzle；未签名或篡改的 `acp.spawn`/`pty.open` 被 Node 拒绝；现有全量测试全绿 |
| **Phase 2：独立 `oma hub` 进程与同机三进程** | 在 `apps/oh-my-agent` 新增懒加载子命令 `oma hub up/down/status`；落地 `/ws/manager` 挑战-应答握手、`hub.node_auth_req/res`、`/ws/coding/:id` 公钥验签直通拼接、Manager 重启对账与有界缓冲；补齐 systemd 单元与 `deploy-graceful.sh` 支持 | 同机三进程下重启 Manager，远程 Node 的 `/ws/node` 与浏览器 `/coding` 终端不断连、输出连续 |
| **Phase 3：全流量隧道（NAT 后 Manager）** | 补齐 `hub.http_req/res/chunk`（含 SSE）与 `hub.ahp_*` 双向隧道，验证 Web BFF / Lark Bot 经公网 Hub 访问内网 Manager | 内网无公网 IP 主机运行 Manager，公网薄 Hub 正常承载 Web、Lark、远程 Node 全链路 |
| **Phase 4：衔接 ADR 0089 大流拼接** | Hub 落地 `mgr.splice_transfer`（分片 ≤ 256 KiB + sha256 校验），承接 ADR 0089 的跨机 `artifact.deliver` 与 `@<hubId>` 寻址 | A 机大文件经 Hub 直通交付到 B 机，Manager 进程内存不随文件体积增长，读写帧均经节点验签 |

---

## 4. 明确边界与已知代价

1. **资源与运维成本**：同机三进程会比双进程多常驻一个 Bun 进程（约 100–200 MB RSS）和多维护一个 systemd 单元；在本机 8GB 内存环境下应限制 Hub 的缓冲上限（例如每条流 1 MiB、全局缓冲上限 32 MiB，超限即触发背压或报错）。
2. **多一跳延迟**：跨公网部署时，REST 与 `product-tools` MCP 反向隧道（`Node → Hub → Manager`）会增加一次 RTT；同机 UDS 场景下额外开销在毫秒级以内。
3. **信任边界诚实声明**：本方案防的是“公网主机被拖盘”和“Hub 失陷后反控 Node 执行任意命令”，**不防**“Hub 进程在运行期被内存劫持后窃听过路明文流量”。若要消除过路明文风险，应直接改为 Tailscale / WireGuard 底层加密私网。
4. **本 ADR 不做多 Hub 集群**：单 Hub 对应单 `hubId`，支持 1 Manager 连接 1 Hub（以及未来扩展为 1 Manager 同时连 N 个独立 Hub，在 Manager 侧维护 `nodeId → hubId` 路由即可）；多个 Hub 之间不做状态同步或跨 Hub 路由转发。
