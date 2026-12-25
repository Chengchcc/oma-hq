# ADR 0088: Hub · Manager · Link/Node 多机解耦架构与 Phase 1 实施蓝图

- **状态**：Accepted for Phase 1（2026-12-23 定稿）
- **日期**：2026-12-23
- **相关**：[设计哲学](../architecture/design-philosophy.md)、[ADR 0030](./0030-control-plane-positioning.md)、[ADR 0040](./0040-run-contract-acp-surface-contract-ahp.md)、[ADR 0077](./0077-requirement-owns-the-workspace.md)、[ADR 0083](./0083-coding-workspace-herdr-dual-view.md)、[ADR 0089](./0089-distributed-resource-addressing-and-node-materialization.md)、[ADR 0090](./0090-three-process-node-hub-manager.md)

## 1. 背景与核心问题

当前 `apps/backend` 把三类生命周期完全不同的职责耦合在**同一个 OS 进程**内：
1. **外部通信与安全接入**（Web BFF/AHP WS、飞书出入站网关、票据与认证）；
2. **产品控制面与业务事实**（SQLite 账本、PA 编排、Workflow 引擎、Agent Lab 评测、Wiki）；
3. **单机进程与磁盘执行**（`AcpSpawn` 子进程、`bun-pty` `TerminalRegistry`、`git worktree`、`node:fs`）。

这带来三个直接限制：
- **无法跨机器协同**：用户的本地 MacBook（位于 NAT 后，有私有代码库、本机 Claude/Codex/omp 登录态、浏览器/Xcode 环境）与远程 GPU / Linux 开发机无法接入同一个 OmaHQ 控制面；
- **后端发版重启必杀终端与在途任务**：`TerminalRegistry` 与 ACP 子进程 fd 直接挂在 `apps/backend` 进程内，重启后端会向子进程发送 `SIGHUP`；
- **无需依赖外部 `herdr`，也无需另起新 CLI 二进制**：
  1. OmaHQ 在 ADR 0083 中实现的 `features/coding/`（常驻 `bun-pty` + ring-buffer 回放 + `pty-state` 语义状态识别 + 多 Harness 启动 + Worktree Git Diff）已经是成熟的内置终端宿主内核；
  2. `apps/oh-my-agent`（`oma`）本身就是项目的 **Universal CLI**（已内置 `oma gateway up/down/status/doctor`、`oma update`、`oma setup` 等按需懒加载子命令，并通过 `.github/workflows/publish.yml` OIDC 发布到 npm）。将 `oma node`、`oma link` 与 `oma attach` 直接作为 Universal CLI 的子命令集成进去，用户装一个 `oma` 即可跑通全角色，同时**执行层本身保持 100% Harness 无关**（像 `oma gateway` 一样不加载 `oma` 模型运行时，平等驱动本机的 `claude` / `codex` / `omp` / `pi` / `oma`）。

---

## 2. 核心架构决策

### D1 四组件职责分层（支持单机合一与多机拆分）

借鉴 `nwverse/persona` 的 `Hub / Manager / Link / Resident Node` 分层，同时结合 OmaHQ 的 Universal CLI 与内置终端体系：

```
 Web / 手机浏览器 / 飞书 (apps/lark-bot)
        │  HTTPS / WSS (/ws/ahp, /ws/coding/:id)
        ▼
 ┌──────────────────────────────────────────────────────────────────┐
 │ 1. Hub（通信与中继边界）                                          │
 │  - 认证、一次性配对码 +「这是我的电脑」二次确认、凭据吊销        │
 │  - Web/Lark 连接、推送、独立大流中继 (/ws/node)                  │
 │  - 铁律：零模型调用、零子进程执行、不直连工作区磁盘              │
 │  - 现状：Hub 与 Manager 同进程；节点注册表/配对令牌直接读写      │
 │    SQLite（node / node_pairing_token）——拆分时才改为 RPC/受限DB  │
 └──────────────────────────────┬───────────────────────────────────┘
                                │ Phase 1-2: 同进程模块边界
                                │ Phase 3:   可拆分为独立公网薄 Hub 进程
                                ▼
 ┌──────────────────────────────────────────────────────────────────┐
 │ 2. Manager（产品控制面 · apps/backend 核心业务）                  │
 │  - SQLite 唯一事实源（会话账本、需求、Workflow、Eval、Wiki）     │
 │  - PA 编排、机器注册表 (NodeRegistry)、跨机工作区与终端路由      │
 └──────┬───────────────────────┼───────────────────────┬───────────┘
        │ ① 本机直连            │ ② SSH 免配置直连      │ ③ 出站 Relay (NAT 穿透)
        │ Unix Socket           │ ssh <host>            │ oma link up ──► WSS /ws/node
        │                       │   oma node --stdio    │   ──► 本地 node-attach.sock
        ▼                       ▼                       ▼
 ┌──────────────────────────────────────────────────────────────────┐
 │ 3. Resident Node（每台电脑常驻 `oma node up -d` · Harness 无关）  │
 │  ├─ node.sock ◄── 本地唯一入口（UDS；`local`、`oma link`、`ssh`  │
 │  │                都桥到这里；`oma attach` 等本地客户端经此接入）│
 │  ├─ 内置 NativePtyHost（现状：`Bun.spawn` 内建 terminal）：      │
 │  │    SpoolBuffer 环形缓冲(1 MiB) + 广播 + 存活 + 直接 resize    │
 │  │    （working/blocked/idle 语义状态由 Hub 侧 `pty-state` 计算， │
 │  │     不在 Node 内；`latest-active` 尺寸协商目前只是设计）      │
 │  ├─ AcpHost：                                                    │
 │  │    本地拉起 claude / codex / omp / pi / oma 等子进程并转发 ACP│
 │  ├─ MCP 代理：反代 Hub product-tools，写 `.mcp.json`/manifest    │
 │  └─ Workspace & Sysmon：git status/diff、机器负载/磁盘/harness   │
 └──────────────────────────────────────────────────────────────────┘
```

### D2 集成进 Universal CLI `oma`（零新增 npm 包，免 OIDC 额外配置）
- **子命令面**（在 `apps/oh-my-agent/src/main.ts` 顶部像 `args.gateway` 一样**懒加载**，绝不初始化 `createModelRuntime()` 或 TUI）：
  - `oma node <up|down|status|doctor|--stdio>`：管理本机常驻执行节点守护进程（直接复用 `apps/oh-my-agent/src/core/gateway/daemon.ts` 的 detached pidfile/log 机制）；
  - `oma link <pair|up|down|status>`：管理到远端 Hub 的主动出站连接器（`oma link up` 时若检测到本地 `oma node` 未启动，自动先拉起 `oma node up -d`）；
  - `oma attach [terminalId]` / `oma node ls`（Phase 2）：在本地 Mac 终端原生附着到 `oma node` 托管的任意 PTY 槽位。
- **契约归属**：跨进程 Node Wire 协议类型、帧编解码与环形缓冲 `SpoolBuffer` 实际落在已有的 **`packages/message/src/node-wire.ts`**（通过 `@chengchenccc/message` barrel 导出，`apps/oh-my-agent` 原本就依赖它）。
  - **为什么不新建 workspace 包**：`.github/workflows/publish.yml` 采用 npm OIDC Trusted Publishing（无静态 `NPM_TOKEN`），新增未在 npmjs.com 预注册 OIDC 的包会导致发版流水线失败；复用已走通 OIDC 的已有包可零阻碍随版本发布。落点选 `message` 而非 `api-contract`：后者以 `elysia` 为 peerDependency，会被 npm 自动装进每个 `oma` 用户环境；`message` 是无 peer 的通用协议包，且 oma 已依赖它。

### D3 自研精简内置 `NativePtyHost`，不依赖外部 `herdr`
- 在 `oma node` 内提供内置的 **`NativePtyHost`**（`apps/oh-my-agent/src/node/pty-host.ts`，用 `Bun.spawn` 内建 `terminal` 拉起 PTY，不走 `bun-pty`）：负责 spool 环形缓冲（1 MiB，供 `pty.attach` 回放）、广播、存活与 `pty.resize`。
- **现状修正**：`working/blocked/idle` 语义状态不在 Node 内——由 Hub 侧 `apps/backend/src/features/coding/pty-state.ts` + `workspaces.ts:resolveTerminalAgentState` 根据输出尾部、`lastOutputAt` 与 `.oma/agent-status.json` 计算。
- 多端同时连接同一 PTY 时的 **`latest-active` 尺寸策略**目前仍是 ADR 0083 的设计，Node 的 `pty.resize` 现在只是直接 resize。

### D4 连接器（`oma link`）与常驻节点（`oma node`）解耦 + 闪断无损续传
- `oma node` 只监听本地 `~/.oma/node/node.sock`（权限 `0600`），不感知公网与重连；`local`（后端 UDS 桥）、`ssh <host> oma node --stdio`、`oma link up` 三种模式全部桥接到这同一个 Socket。
- **现状修正**：`LinkClient` 运行在 node daemon 进程内（没有独立的 link 进程）。因此 `oma link down` 读 `pidPath` 并 SIGTERM 的就是 node daemon，会连带停止本机托管的 PTY/ACP；只想断 Hub 连接而保留本机终端，只能在 Hub `/system/machines` 吊销（close `4002` 只停 `LinkClient`，daemon 与 PTY 继续运行）。
- **控制流与大数据流分流**：主控制通道单帧上限 ≤ 256 KiB；PTY 实时字节流与大产物传输通过流通道隔离或分片节流，防止慢网大包饿死心跳（实际心跳参数与缺口见下方「心跳与存活判定」）。
- **闪断续传（`rpc.resume`）**：Node 为每个活跃 ACP Run 与 PTY 维护单调递增 `seq` 的 `SpoolBuffer`（保留 60s 窗口），Manager 维护 30s 宽限窗口；闪断重连后发送 `rpc.resume { connectionGen, cursors }` 补齐断联期间帧，不杀进程、不丢输出。
- **SQLite 事务铁律**：Manager 调用任何跨 Node RPC 前必须先结束 SQLite 事务，严禁持锁等待网络 I/O。

**心跳与存活判定（现状 2026-12-24 实现 + 待补齐项）**

- **握手协商**：Hub 在 `node.hello_ack` 返回 `heartbeatMs = 20_000`、`metricsMs = 15_000`（常量位于 `apps/backend/src/features/nodes/gateway.ts`）。
- **应用层心跳（JSON 帧，不是 WS 协议 ping）**：Hub 每 20s 向每条在线连接发 `node.ping { seq, ts }`；Node 收到后立即回 `node.pong { seq, ts }`。Hub 只接受 `seq === 最近一次 ping 的 seq`，据此计算 `rttMs = now - lastPingSentAt` 并刷新 `lastSeenAt`。
- **指标上报**：Node 在 `hello_ack` 后立即发一次并每 15s 发 `node.metrics`（CPU/内存/磁盘/活跃 ACP 与 PTY 进程/告警），Hub 记录指标并刷新 `lastSeenAt`。
- **断线与重连**：Hub 收到 WS `close` → 节点置离线、发 `interrupted` 事件；若有在途 ACP 中转则保留 `RECONNECT_GRACE_MS = 90_000` 宽限窗口，宽限内重连则续上，否则终止。Node 侧 `ws.onclose` 后按 `1s → 2s → … → 30s` 退避重连；收到 `4002`（凭据吊销）立即停止。新连接顶掉旧连接（关闭码 `4000`）。
- **当前缺口 / 待补齐**：
  1. **没有 pong 超时**：Hub 只在收到匹配 pong 时更新 RTT/`lastSeenAt`，连续收不到 pong **不会主动断开或标离线**，半开连接（NAT 掉线无 FIN）可能长时间显示在线。计划：记录 `lastPongAt`，超过 `2 × heartbeatMs` 无匹配 pong 就主动 `close` 并标离线。
  2. **Node 侧无独立 watchdog**：Node 只在 WS `close` 时感知断线，没有对 Hub 静默的主动探测（可加由 Node 发起的 ping 或依赖应用层超时）。
  3. **间隔与文档目标不一致**：前述「10s ping / 5s pong」是设计要求，当前代码是 20s ping、无 pong 超时；实现与 ADR 需统一为一个常量（推荐对齐为同一 `heartbeatMs`/超时配对）。
  4. **心跳与业务帧共用一条 JSON WS**：大帧必须先按 ≤ 256 KiB 分片/隔离流通道，避免慢网大包饿死心跳（D4 首条约束）。

### D5 安全边界与协议版本协商
- **一次性配对码 +「这是我的电脑」确认**：配对码 10 分钟有效、单次兑换长期 `node_token`（数据库仅存 SHA-256 `token_hash`）；新配对机器初始 `trust_status = "pending"`，必须由已登录用户在 Web `/system/machines` 点击 **Confirm（确认是我的电脑）** 后才允许派发任务或操作工作区；吊销凭据立即以 WS close code `4002` 断开且 `oma link` 停止自动重连。
- **目录白名单与本机密钥自治**：`oma node` 配置 `allowedRoots: string[]`（默认 `[~/.oma/node/workspaces]` 加配对/启动时 `--root ~/code` 指定的目录），所有工作区与 Git RPC 严格校验 `realpath` 落在白名单内；远程机器上的 Agent 默认使用该机器自身的 CLI 登录态与模型配置，云端不下发主站 API Key。
- **协议版本协商**：`node.hello` 强制携带 `{ protocolVersion: 1, capabilities: string[], buildVersion: string }`，主版本不兼容握手即拒（`protocol_mismatch`），同版本按 `capabilities` 动态裁剪。

### D6 路由本体：`Machine (Node)` 与 `Agent (人设)` 正交
- **人设（Who）** 与 **机器（Where）** 分离；目标机器解析优先级：
  1. 本次 Run / 新建终端或工作区显式指定的 `nodeId`；
  2. 目标 `Workspace` / `Project` 绑定的 `nodeId`；
  3. 目标 `Agent` 配置中的 `preferredNodeId`；
  4. 默认 `"local"`。

### D7 全链路跨机可观测性（Fleet Observability & ERA Node Attribution）
执行下沉到独立 `oma node` 与远程机器后，可观测体系（`System -> Observability` 与 ADR 0085/0087 ERA Span）必须同步升级，消除三个盲区：
1. **子进程与宿主机指标下沉采集（替代单机 `/proc` `ppid` 扫描）**：
   - 现有 `runtime-ops/service.ts:getSystemMetrics()` 仅扫描 Linux `/proc` 中 `ppid === backend.pid` 的直系子进程——迁入独立 `oma node` 或远程 macOS（无 `/proc`）后会直接变空；
   - 改为由每个 `oma node` 的 `SysmonCollector` 跨平台（Linux `/proc` + `statfs`；macOS `sysctl vm.loadavg` / `vm_stat` / `ps` / `pmset -g batt` / `statfs`）每 15s 上报：**宿主机资源**（CPU/每核负载 `load1/cores`、内存、工作区挂载盘剩余空间、电池电量）、**该节点托管的活跃子进程明细**（`pid, kind: "acp"|"pty", runId?, terminalId?, harness?, cmd, rssKb, cpuSec`）以及**结构化健康告警 `problems`**（`disk_low < 2GB/512MB`、`load_high`、`memory_low`）；
   - 后端维护每台机器最近 24h 的 1 分钟降采样内存环形缓冲（最新快照落盘 `machine_node.health_json`，避免每秒高频刷写单文件 SQLite WAL），`GET /api/ops/system-metrics` 汇总返回 `hub` 自身指标 + `nodes[]` 集群指标与全集群活跃子进程。
2. **Run / ERA Span 机器归因与断网等待剥离**：
   - `agent_run` 表新增 `node_id` 列（默认 `"local"`）；`wiring-era-spans.ts` 在写入 `span_meta` 时同步记录 `"node.id"`、`"node.name"`、`"node.kind"`（`local|link|ssh`）、`"node.os"` 与 `"relay.rtt_ms"`；
   - 当远程节点在 Run 执行中途发生网络闪断与 `rpc.resume` 重连时，`NodeConnectionManager` 向 `agent_run_event` 追加 `node_link_interrupted` 与 `node_link_resumed { replayedFrames }` 事件：
     - **ERA Span 树**将其投影为显式的 `relay_interrupted` 区间，一眼区分「模型/工具卡慢」与「笔记本切 Wi-Fi 断网 12 秒」；
     - **有效耗时计算**（对齐 ADR 0085 D2 剥离 HITL 人工等待）：计算模型/工具纯活跃耗时与 TTFT 时支持识别断链挂起窗口；
     - **AI 根因诊断（`runtime-ops/diagnose.ts`）**：注入执行节点的健康告警（如远程磁盘满）与断链事件，准确归因环境故障。
3. **可观测大盘按机器聚合与筛选（`/system` + `/today`）**：
   - `GET /api/telemetry/summary` 支持 `?nodeId=` 过滤，并在 `byAgent` / `byModel` 旁新增 **`byNode` 聚合维度**（各机器运行次数、成功率、P50/P95 耗时、Token 花费、断链重连次数）；
   - Web `/system`（Observability）顶部展示 **Fleet 集群健康条**（在线机器数、RTT、磁盘/负载告警、全集群子进程列表），支持按 `Machine` 筛选统计与 Trace，每条 Run 与 ERA Span 抽屉均展示执行机器徽标。

### D8 可观测服务端的层级归属（Node 采集 → Hub 接入 → Manager 存储与查询）

可观测的**服务端（存储、聚合、查询、告警）归属 Manager**，不放 Hub；当前 Hub 与 Manager 同进程，因此代码上落在 `apps/backend/src/features/runtime-ops` 与 ERA span 相关模块，但按逻辑归属是 Manager：

| 层 | 职责 | 不做的事 |
|---|---|---|
| **Node** | 数据生产者：`node.metrics`（Sysmon 快照）、ACP/PTY 事件、工具错误、`.oma/agent-status.json` | 不存历史、不做聚合与查询 |
| **Hub** | 公网接入边界：`/ws/node` 鉴权、帧合法性校验、按节点限流，把遥测转发给 Manager；拆成独立薄进程后只加短暂 inbound buffer 防止 Manager 短时不可用丢数据 | 不做长期存储、不做查询与告警；不调用模型、不执行子进程、不直连工作区磁盘（D1 铁律） |
| **Manager** | 唯一落库与查询处：SQLite 事实源（`agent_run_event` / 会话账本 / `agent_run` 等）、ERA span 投影、成功率耗时分位、花费、失败收件箱、告警规则与推送 | 不直接面公网做 TLS/连接管理 |
| **Surfaces** | Web `/system`（Observability）、`/today`、Lark 通知卡：只展示与查询 | 不持事实 |

- **为什么不属于 Hub**：可观测需要和业务事实 join（Run ↔ conversation ↔ agent 版本 ↔ eval 结果 ↔ workflow node），还要做索引、聚合和保留策略；这些都在 Manager 的 SQLite 里。Hub 越薄，公网攻击面越小。
- **接口现状（以代码为准）**：可观测接口是 `/api/ops/*`（`system-metrics`、`surfaces`、`agents/:id/runtime`）、`/api/telemetry/summary|digest`、`/api/agent-runs/:runId/telemetry|trace`；**没有** `/api/observability/*`。
- **缓冲与续传现状**：Node 侧本地缓冲目前只有 PTY 的进程内 `SpoolBuffer`（供 `pty.attach` 回放）；`sysmon` 与运行事件**没有**持久缓冲或重连续传，D4 的 `rpc.resume` 尚未实现——「离线缓存、重连补发」属规划项而非现状。
- **与外部可观测对接**：未来若接 Prometheus / OpenTelemetry，导出发生在 Manager（多一个 exporter），Hub 不参与。
- **拆分前后**：当前 Hub + Manager 同进程、共享 SQLite，所以分界只是模块边界；拆成独立进程后的详细边界、Zero-DB 约束与控制面协议见 [ADR 0090](./0090-three-process-node-hub-manager.md)（ADR 0090 明确废止 Hub 直连 SQLite 的退路，改为握手期 RPC 鉴权与短时票据验签）。

### D9 术语澄清：Hub / Manager / Node / Surfaces（与 herdr 类比、当前落地与多 Hub 演进）

#### 1. 四个词各自是什么

| 术语 | 概念 | 负责 | 不负责 |
|---|---|---|---|
| **Node**（`oma node up -d`） | 某一台电脑上的执行代理；每台机器一个，`local` 也是它 | 本机 PTY、ACP 子进程、工作目录/Git、机器指标、MCP 反向代理 | 模型密钥（用本机配置）、数据库、产品逻辑、全局调度 |
| **Link**（`oma link`） | 跑在 Node 守护进程内的出站连接器（没有独立进程） | 主动连 Hub `/ws/node` 的 WSS、配对、重连、凭据吊销停止 | — |
| **Hub** | 公网接入与中继边界 | 认证/票据、Web/Lark 接入、节点配对/吊销、`/ws/node` 中继、帧校验与限流 | 长期存储、模型调用、子进程执行、直连工作区磁盘（铁律见 D1） |
| **Manager** | 产品控制面（`apps/backend` 核心业务） | SQLite 唯一事实源（会话账本、需求、Workflow、Eval、Wiki、`agent_run` 等）、PA 编排、节点注册表、路由到 Node | 面公网做 TLS/连接管理 |
| **Surfaces** | 交互入口：Web（Next.js）、Lark bot、CLI | 展示、触发请求、查询 | 不持有事实；换掉/离线不影响已有会话 |

**Node 内部组成（现状）**：

| 组件 | 现状 |
|---|---|
| **NativePtyHost**（`apps/oh-my-agent/src/node/pty-host.ts`） | 管理本机 PTY：spool 环形缓冲（1 MiB，供 `pty.attach` 回放）、广播、存活与直接 `pty.resize`。**不含** `working/blocked/idle` 语义检测——语义状态在 Hub 侧 `features/coding/pty-state.ts` + `workspaces.ts:resolveTerminalAgentState` 基于输出尾部、`lastOutputAt` 与 `.oma/agent-status.json` 计算；`latest-active` 尺寸协商目前只是 ADR 0083 的设计 |
| **AcpHost** | 在本机拉起 `claude` / `codex` / `omp` / `pi` / `oma` 子进程，stdio ACP 转发；cwd 限定在 `--root` 白名单内，剥离敏感环境变量 |
| **Git inspect** | 在本地执行 `git status` / `diff` / worktree 状态查询（`/coding` 右侧 diff 数据来源） |
| **Sysmon** | 每 15s 上报主机名、OS/CPU/内存/磁盘、已探测 harness 与活跃子进程 |
| **MCP 代理 + 清单注入** | 替本机 Agent 把 MCP（含 Hub `product-tools` SSE）经 `/ws/node` 回连 Hub，并在 cwd 写 `.mcp.json` / `.oma/product-tools.json` |
| **本地入口** | 只暴露 `~/.oma/node/node.sock`（0600）与 `node.pid`；`local` 走 UDS 桥接、`oma link` 走 WSS、`ssh` 的 `oma node --stdio` 都桥到同一入口，Node 不感知来源 |

**Link 与 Node 的真实关系**：`LinkClient` 在 node daemon 进程内创建，没有单独 link 进程。因此 `oma link down` 读 `paths.pidPath` 并 SIGTERM 的就是 node daemon，会连带停止本机托管的 PTY/ACP（`oma attach` 随之失效），不只是断链；只想断 Hub 连接且保留本机终端，只能在 Hub `/system/machines` 吊销（close `4002`，只停 `LinkClient`，daemon 与 PTY 继续）。

#### 2. Hub 与 Manager 的区别（当前与未来）

- **当前**：Hub 与 Manager 是同一个 `apps/backend` 进程里的两个逻辑职责，共享一个 SQLite 文件。**Hub 目前确实会读写 SQLite**——`features/nodes/service.ts` 的节点注册表、配对 Token、吊销都直接读写 `node` / `node_pairing_token`。D1 给 Hub 的铁律只有三条：**零模型调用、零子进程执行、不直连工作区磁盘**。
- **为什么仍要分**：安全边界（公网暴露面只有接入层）、可演进（换接入协议/加 WS 集群不动业务）、代码结构（`features/nodes/` 属 Hub，业务功能属 Manager）。独立三进程拆分的详细方案与 Zero-DB / Ed25519 验签约束见 [ADR 0090](./0090-three-process-node-hub-manager.md)。

#### 3. 与 herdr 的类比

Herdr（"tmux for AI coding agents"）是一台机器上的多 PTY/Agent 管理器：管窗格、拉起 harness、识别 working/blocked/idle、支持附着与缓冲回放。

| herdr | 本系统 |
|---|---|
| 一台机器上的 herdr 守护进程与多个 pane | **一个 Node** 管一台机器的 PTY 与 ACP 子进程（Harness 无关） |
| 一个 pane 跑 `claude` / `omp` / `pi` | **Node 内 AcpHost / NativePtyHost 平等驱动各 harness** |
| 状态识别 working/blocked/idle | **由 Hub 侧 `pty-state` 计算**（不在 Node 内，见上表） |
| `herdr attach` 回到某个 pane | **`oma attach <id>` 附着到 Node 托管的 PTY** |
| 掉线重连、缓冲回放 | **ring-buffer 回放（PTY `SpoolBuffer`）；后端重启不杀终端**（UDS 桥接 + 待连接暂存） |
| 只管这一台机器 | **Node 只管本机；N 台机器 = N 个 Node** |

**Hub 是 herdr 没有的一层**：它把 N 个 herdr 式节点组织成一套多机产品平台（在线机器注册表、任务/终端路由、统一鉴权配对吊销、产品事实账本）。

#### 4. 表面层（Surfaces）

```
Web (:3001, BFF + /ws/ahp + /ws/coding/:id)   Lark bot   oma CLI
                    └──────────────┬──────────────┘
                                   ▼
                     Hub + Manager（apps/backend :3000）
                                   │ /ws/node 或本机 UDS
                         ┌─────────┴─────────┐
                         ▼                   ▼
                  Node: local        Node: 你的 MacBook / 远程机
```
Web、Lark bot、CLI 只是表面：所有读写最终落到 Hub/Manager；它们不持事实、可替换、可离线。

#### 5. 多 Hub 演进（1 Manager ↔ N Hub）

架构上可行，但**节点的实时连接只存在于某一个 Hub 进程内存里**（`/ws/node` 在哪个 Hub 上线，只有它能向该节点发帧）。所以 1 Manager : N Hub 必须先解决三件事：

1. **连接归属/路由**：维护「nodeId → hubId」路由表，或把长连接集中到单一 Gateway / 共享连接注册表；
2. **身份与凭据一致**：`nodeToken` 的签发、吊销、鉴权由 Manager（或共享存储）唯一判定，不能每个 Hub 各存一份；
3. **表面接入**：Web/Lark 的会话与 AHP 订阅要么 sticky 到同一个 Hub，要么共享状态。

演进顺序：**当前/短期 1 Manager : 1 Hub : N Node**；中期可把 Hub 做成无状态接入层 + 集中 Gateway 再扩副本；长期多租户/多区域则是多个独立 Manager 各自配自己的 Hub（跨 Manager 不做联邦，用 ADR 0089 的 `@hubId` 区分）。

### 实现对照与偏差（2026-12-24 review，后续实现以本节与实际代码为准）

| 蓝图写法 | 实际实现 | 说明 |
|---|---|---|
| `packages/api-contract/src/node-wire.ts` | **`packages/message/src/node-wire.ts`** | 避免 `api-contract` 的 `elysia` peer 进入 `oma` 依赖；`@chengchenccc/message` 已有依赖且无 peer |
| WS `/ws/node-link` | **`/ws/node`** | 后端 `features/nodes/http.ts` 与 `LinkClient` 一致 |
| 表 `machine_node` / `machine_pairing_token`，`kind: local\|link\|ssh`，`trustStatus` | **`node` / `node_pairing_token`**，`kind: local\|remote`，`status: online\|offline` | `pending` 二次确认、`sshTarget`、`health_json`、`POST /api/nodes/ssh`、`POST /api/nodes/:id/confirm` 均未落地；当前配对后直接可连，吊销走 `4002` |
| 旧表 `node_id: notNull().default("local")`，`project.defaultNodeId/remoteLocalPath` | `agent_run`、`coding_terminal`、`requirement_workspace` 为**可空** `node_id`（null=本机）；`project` 放置列尚未添加（转入 ADR 0089 D2 的 Phase B） | 与 `resolveWorkspace` 的远端 root 重映射配合 |
| 帧命名 `acp.spawn{runId,harness}`, `pty.spawn`, `workspace.*`, `metrics.sample` | 实际帧：`acp.spawn{streamId,harnessKey,argv,cwd,env,productToolsManifest}`、`acp.spawned/stdin/stdout/stderr/kill/exit`、`pty.open/opened/attach/data/resize/kill/exit/list/list_res`、`git.inspect/inspect_res`、`mcp.http_req/res/chunk/cancel`、`node.error` | 以 `packages/message/src/node-wire.ts` 为准；`workspace.*`、`artifact.*`、`skill.sync` 在 ADR 0089 中才新增 |
| `connectionGen` / `rpc.resume` / 30s 宽限 | 无 `rpc.resume`；`RECONNECT_GRACE_MS = 90_000`；`SpoolBuffer` 在 PTY 宿主（1 MiB）使用 | 闪断续传仍是待补齐项 |
| capabilities `"acp.v1" \| "pty.v1" \| "workspace.git.v1" \| "sysmon.v1"`；`hello{protocolVersion,nodeId?,buildVersion,...}` | 实际 `NODE_CAPABILITIES = ["acp","pty","sysmon","mcp_tunnel"]`；`node.hello{protocolVersion,nodeId,name,hostname,os,arch,version,capabilities,harnesses,roots,maxConcurrentRuns}` | `hello_ack{accepted,protocolVersion,reason?,heartbeatMs,metricsMs}`；无 `connectionGen` / `trustStatus` |
| `oma node` 在 `src/core/node/`，使用 `bun-pty` | 实际在 **`apps/oh-my-agent/src/node/`**，PTY 直接用 `Bun.spawn` 内建 `terminal` | 无新增 `bun-pty` 依赖 |
| `RelayAcpTransport`、远程校验 `trusted && online` | 实际是 `wiring-agent-run.ts` 的 `nodeAwareSpawn` + `features/nodes/gateway.ts` 的 `spawnAcp`；没有 `trustStatus` 校验 | `acp.*`/`pty.*`/`mcp.*` 已实现；远程 product-tools 反向隧道与 manifest 注入为 Phase 2/3 补上 |
| 心跳 10s ping / 5s pong | 20s `node.ping` + 15s `node.metrics`，无 pong 超时 | 详见上文 D4「心跳与存活判定（现状 + 待补齐项）」；间隔需统一、超时需补 |
| `/system/machines` 含 Pending Confirmation、SSH 添加 | 页面已有配对命令/机器列表/吊销；**无** pending 确认与 SSH | 与后端的未实现项一致 |

> 后续改动若与上表任一行不同，应同步更新本节，避免 ADR 与代码再次漂移。

---

## 3. Phase 1 详细实施蓝图（供执行模型直接按步落地）

> **Phase 1 目标闭环**：在 `@chengchenccc/message` 定义 `node-wire` 协议，在 `apps/oh-my-agent` 落地 `oma node` + `oma link`，在 `apps/backend` 落地 `features/nodes` 网关、`NodeConnectionManager` 与跨机可观测（Fleet Metrics + ERA 机器归因 + `byNode` 聚合），在 `apps/web` 落地 `/system/machines` 与 `/system` 机器维度监控，打通 **跨机 Agent ACP 派单** 与 **`/coding` 远程多机终端 + Git Worktree/Diff**。
>
> **留给 Phase 2 / 3（Phase 1 不做）**：本地 `oma attach` CLI 交互直连、单会话 `--plugin-dir` CLI Hook 与原生 JSONL 存量发现、远程 `product-tools` MCP 反向隧道（Phase 1 仅在 `nodeId === "local"` 时挂载 `127.0.0.1:3005` MCP）、`Hub` 与 `Manager` 拆成两个物理进程。

### Step 1：契约层（`packages/message/src/node-wire.ts`）
在 `packages/message/src/node-wire.ts` 定义并在 `packages/message/src/index.ts` re-export（配单测 `node-wire.test.ts`）：
1. **协议与握手**（以 `packages/message/src/node-wire.ts` 实际导出为准）：
   - `NODE_PROTOCOL_VERSION = 1`；`NODE_CAPABILITIES = ["acp","pty","sysmon","mcp_tunnel"]`；
   - `node.hello { protocolVersion, nodeId, name, hostname, os, arch, version, capabilities, harnesses, roots, maxConcurrentRuns }`；
   - `node.hello_ack { accepted, protocolVersion, reason?, heartbeatMs, metricsMs }`（**无** `connectionGen` / `trustStatus` / `pingTimeoutMs`）；
   - `rpc.resume` / `connectionGen` 目前**未实现**（待补齐，见 D4 心跳与对照表）。
2. **业务帧（实际命名）**：
   - **ACP**：`acp.spawn { streamId, harnessKey, argv, cwd, env?, label?, productToolsManifest? }`、`acp.spawned { streamId, pid }`、`acp.stdin { streamId, line }`、`acp.stdout { streamId, line }`、`acp.stderr { streamId, chunk }`、`acp.kill { streamId, signal? }`、`acp.exit { streamId, code, signal?, error? }`；
   - **PTY**：`pty.open { sessionId, cwd, cols, rows, ... }`、`pty.opened { sessionId, pid }`、`pty.attach { sessionId, lastSeq? }`、`pty.data { sessionId, data, seq? }`、`pty.resize { sessionId, cols, rows }`、`pty.kill { sessionId }`、`pty.exit { sessionId, code, signal? }`、`pty.list { reqId }` / `pty.list_res { reqId, sessions }`；
   - **Git / MCP / 其它**：`git.inspect { reqId, cwd }` / `git.inspect_res`、`mcp.http_req` / `mcp.http_res` / `mcp.http_chunk` / `mcp.http_cancel`、`node.ping` / `node.pong` / `node.metrics` / `node.error`；`workspace.*`、`artifact.*`、`skill.sync` 在 ADR 0089 中才定义。
3. **纯函数 `SpoolBuffer<T>` 与帧编解码**：
   - 单调 `seq` 环形缓冲（按字节上限裁剪，`replayAfter(seq)` 返回 `{ frames, truncated }`），当前在 PTY 宿主以 1 MiB 使用；
   - `serializeNodeWireFrame` / `parseNodeWireFrame`（无任何 Node/Bun 专属 I/O 依赖）。

### Step 2：Universal CLI 子命令（`apps/oh-my-agent`）
1. `apps/oh-my-agent/package.json`：已依赖 `"@chengchenccc/message": "workspace:*"`（`node-wire` 落点）；PTY 宿主直接使用 `Bun.spawn` 的内建 `terminal` 支持，**未新增 `bun-pty` 依赖**。
2. `apps/oh-my-agent/src/cli/args.ts` & `src/main.ts`：
   - 像 `gateway` 一样把首词 `node` 与 `link` 识别为保留子命令（在 `main.ts` 最上方早于 `createModelRuntime()` 懒加载 `./cli/node-commands.js` 与 `./cli/link-commands.js`）：
     - `oma node up [-d] [--root <dir>...] [--socket <path>]`
     - `oma node down | status | doctor`
     - `oma node --stdio [--socket <path>]`
     - `oma link pair --hub <url> --code <code> [--name <name>] [--root <dir>...]`
     - `oma link up [-d]`
     - `oma link down | status`
3. `apps/oh-my-agent/src/core/node/`：
   - `resident-server.ts`：监听 `~/.oma/node/node-attach.sock`（`0600`），承载：
     - `NativePtyHost`（常驻 `bun-pty` + ring-buffer + ANSI 剥离与 `working/blocked/idle` 判定 + `latest-active` resize）；
     - `AcpProcessHost`（按 `runId` 拉起本机 `oma`/`claude`/`omp`/`pi` ACP 子进程，用 `childEnv` 过滤环境，输出写入 `SpoolBuffer`）；
     - `WorkspaceGitHost`（强制 `realpath` 白名单校验，执行 `git status` / `git diff` / `git worktree`）；
     - `SysmonCollector`（跨 Linux/macOS 15s 采样 OS/CPU/每核负载/内存/磁盘/电量、本节点托管的 ACP+PTY 子进程 RSS/CPU 明细与 `problems` 健康告警，探测 PATH 上的可用 Harness）。
   - `stdio-bridge.ts`：若 `node-attach.sock` 可连则双向转发 `process.stdin/stdout` ↔ socket；否则原地启动单会话实例。
   - `link-client.ts`（实际实现位于 `apps/oh-my-agent/src/node/daemon.ts` 的 `LinkClient`）：读取 `~/.oma/node/link.json`（`0600`），确保本地 `oma node` 已运行，主动连接 `wss://<hub>/ws/node`，维护心跳与 **1s→30s** 退避重连（`4002` 停止）。

### Step 3：数据库 Schema 与迁移（`apps/backend/src/infra/db/schema.ts`）
1. 新增 2 张表（**实际落地表名**）：
   - `node`（表名 `node`）：`node_id` PK、`name`、`kind`（`"local"|"remote"`）、`hostname`、`os`、`arch`、`version`、`token_hash`、`capabilities_json`、`harnesses_json`、`roots_json`、`max_concurrent_runs`、`status`（`"online"|"offline"`）、`last_seen_at`、`revoked_at`、`created_at`、`updated_at`。
   - `node_pairing_token`：`token_id` PK、`token_hash` unique、`label`、`expires_at`、`used_at`、`used_by_node_id`、`created_at`。
   - 偏差：蓝图里的 `machine_node` / `machine_pairing_token`、`trust_status`（pending 二次确认）、`ssh_target`、`health_json` 均**未落地**；当前无「Pending Confirmation」步骤，配对兑换后即可连接，靠 `/revoke` 与 `4002` 吊销。
2. 现有表加列（实际以 `schema.ts` 为准）：
   - `agent_run`、`coding_terminal`、`requirement_workspace` 增加**可空** `node_id`（`text("node_id")`，null = 本机 Hub）；
   - `project` 的 `default_node_id` / `remote_local_path` 在当前实现中**尚未添加**（其节点放置设计见 ADR 0089 D2，按 Phase B 实施）。
3. 运行 `cd apps/backend && bunx drizzle-kit generate --config drizzle.backend.config.ts` 生成迁移 SQL 与 snapshot，并保持根 `AGENTS.md` 的表数量与实际一致（当前 `audit:docs` 显示 35 tables）。

### Step 4：后端 `features/nodes`、三处执行接缝与跨机可观测（`apps/backend`）
1. 新建 `apps/backend/src/features/nodes/`（`domain.ts`, `ports.ts`, `adapter-sqlite.ts`, `connection-manager.ts`, `service.ts`, `http.ts`, `http.test.ts`, `index.ts`）：
   - REST + WS 路由（实际）：`GET /api/nodes`、`GET /api/nodes/:id`、`GET /api/nodes/:id/metrics`、`POST /api/nodes/pairing-tokens`、`POST /api/nodes/pair`、`PATCH /api/nodes/:id`、`POST /api/nodes/:id/revoke`、`DELETE /api/nodes/:id`（`4002` 踢下线）、`WS /ws/node`。蓝图里的 `POST /api/nodes/ssh` 与 `POST /api/nodes/:id/confirm` 未实现。
   - **本机双模自举**：启动自动 seed `"local"` 节点；若 `OMA_LOCAL_NODE_SOCKET`（或 `~/.oma/node/node-attach.sock`）可连则走常驻 `oma node`（重启后端零杀终端），否则自动回退到进程内 `TerminalRegistry` / `createNodeSpawn` / `worktreeOps`（既有单测 100% 免改通过）。
2. 接入三条执行链路：
   - **`wiring-agent-run.ts`**：按 D6 解析 `targetNodeId` 并写入 `agent_run.node_id`；远程节点校验 `trusted && online`，通过 `RelayAcpTransport` 对接 `AcpBackend`（Phase 1 远程节点跳过 `127.0.0.1:3005` 本地 MCP 注入）。
   - **`features/coding/`**：`POST /api/coding/terminals` 接受 `nodeId` 并代理到 `NodeConnectionManager` 的 `pty.*` RPC；`GET /api/coding/workspaces` 返回 `nodeId`、`nodeName`、`nodeOnline`。
   - **`features/project/worktree-ops.ts`**：当 `workspace.nodeId !== "local"` 时转发 `workspace.status / diff / remove`。
3. 接入跨机可观测（`features/runtime-ops/` + `wiring-era-spans.ts`）：
   - **`wiring-era-spans.ts`**：`span_meta` 写入 `"node.id"`, `"node.name"`, `"node.kind"`, `"node.os"`, `"relay.rtt_ms"`；远程 Run 遇闪断/恢复时追加 `node_link_interrupted` / `node_link_resumed` 事件，并在 `era-spans.ts` 投影为显式 `relay_interrupted` Span、从纯活跃耗时中剥离断网等待；
   - **`runtime-ops/service.ts:getSystemMetrics()`**：合并 `hub` 进程指标与所有在线 `nodes` 上报的 `subprocesses` + `health` + `problems`（不再漏掉常驻 `oma node` 或远程 Mac 上的子进程）；
   - **`runtime-ops/store.ts:telemetrySummary()` & `diagnose.ts`**：支持 `nodeId` 过滤，新增 `byNode` 聚合统计，并在 `diagnoseRun` 注入节点健康告警与断链记录。

### Step 5：前端机器管理、可观测大盘联动与多机选择（`apps/web`）
1. `apps/web/src/features/nodes/queries.ts` & `apps/web/src/lib/api.ts`：封装 `nodesQuery()` 及配对/确认/SSH 添加/吊销 API（严禁组件内联 `queryFn`）。
2. 新建 `/system/machines`（并在 `NavRail.tsx` 的 `System` 分组加入 `Machines`）：
   - 顶部展示 `Pending Confirmation` 横幅（`Confirm — This is my machine` / `Revoke`）；
   - 机器卡片展示：在线状态与 RTT、连接模式（`Local` / `Link` / `SSH`）、OS/芯片、每核负载、内存、磁盘剩余、电量、24h 资源微图、活跃子进程数、健康告警 `problems` 与可用 Harness 胶囊；
   - 右上角 **`+ Add Machine`** 右侧 `<Sheet>`：一键生成 `oma link pair ... && oma link up -d` 命令，或添加 SSH 机器。
3. `/system`（Observability）联动升级：
   - 顶部新增 **Fleet 集群概览条**（在线机器数、全集群子进程与异常告警，直链 `/system/machines`）；
   - 统计与 Trace 筛选栏新增 **`Machine` 下拉过滤**，新增 **`By Machine` 成功率/耗时/花费对比表**，并在每条 Run 行与 ERA Span 树抽屉展示执行机器徽标与断链重连区间。
4. 多机选择器接入：Agent 编辑页增加 `Execution Machine` `Select`；项目表单支持 `Default Machine` + `Remote Local Path`；`/coding` 左侧栏显示机器名徽标并支持按机器新建终端。
---

## 4. 仓库门禁与避坑清单（执行模型必读！）

1. **`audit:docs` 表数量门禁（`scripts/audit-docs.ts:58-64`）**：
   - 新增 `machine_node` 和 `machine_pairing_token` 两张表后，`schema.ts` 的 `sqliteTable(` 总数从 `33` 变为 `35`，**必须同步把根 `AGENTS.md` 中的 `33 tables` 改为 `35 tables`**，否则 `bun run audit` 直接失败。
2. **Drizzle 迁移纪律（`scripts/gen-drizzle.sh`）**：
   - 严禁手写迁移 SQL 或手改 `meta/*_snapshot.json`；只能在 `apps/backend` 下运行 `bunx drizzle-kit generate --config drizzle.backend.config.ts` 生成三件套。
3. **跨包导入与后端构建顺序**：
   - `apps/oh-my-agent` 新增了 `@chengchenccc/api-contract` 依赖后，若更新了 `AGENTS.md` 依赖描述需保持准确；跨包禁止深路径导入；
   - 改完后端路由后，**必须先执行 `cd apps/backend && bun run build` 更新 `apps/backend/dist/app.d.ts`**，再去跑 `cd apps/web && bun run typecheck` 或 `rebuild-web.sh`！
4. **前端 UI 与 i18n 门禁（`audit:contracts` + `audit:ui`）**：
   - `apps/web/src` 业务代码内**零 CJK 中文字符**（全部走 `t("...")`，中文词条写入 `apps/web/src/lib/locales/pages/machines.ts` 并在 `index.ts` 合并，跑 `cd apps/web && bun test src/lib/locales` 确保无同名 key 冲突）；
   - 使用 `@/components/ui/select`、`<Sheet>`、`useConfirm()`（务必在 JSX 中渲染返回的 `{dialog}`），严禁原生 `<select>` / `window.confirm`；严禁在 `features/*/queries.ts` 之外写内联 `queryFn`。
5. **`audit:coverage` 路由覆盖率门禁（≥ 85%）**：
   - `apps/backend/src/features/nodes/http.ts` 必须配齐 `http.test.ts`（使用 `setupTestApp()` 完整实例测试，Elysia 单独 `.use()` 插件 `handle()` 会 404），覆盖配对、兑换、确认、SSH 创建、改名、吊销及 400/401/404/409 错误分支，跑 `cd apps/backend && bun test --coverage src/features/nodes/http.test.ts` 确认 `http.ts` 行覆盖率 ≥ 85%。
6. **编辑工具防吞行纪律**：
   - 每次对大文件编辑后立即执行 `git diff <file>` 检查是否有非预期的 `-` 删除行（尤其是相邻的 import、字段列或闭合括号）。
7. **优雅部署顺序**：
   - 生产本机配置独立 `/etc/systemd/system/my-agent-team-node.service`（运行 `oma node up`）脱离后端 cgroup；后端走 `bash scripts/deploy-graceful.sh --only backend`，前端走 `bash scripts/rebuild-web.sh`（构建完 `git checkout -- apps/web/tsconfig.json` 清理 `.next-stage` 临时项）。

---

## 5. Phase 1 验收清单（Definition of Done）

1. **全套门禁通过**：
   - `cd packages/api-contract && bun test`（`node-wire` 编解码与 `SpoolBuffer` 续传单测通过）；
   - `cd apps/oh-my-agent && bun run build && bun run typecheck && bun test`（`oma node` / `oma link` 参数解析与驻留单测通过）；
   - `cd apps/backend && bun run build && bun run typecheck && bun test`（含 `features/nodes` 覆盖率 ≥ 85% 与 `RelayAcpTransport` 远程执行单测）；
   - `cd apps/web && bun run typecheck && bun test`；
   - 仓库根 `bun run lint && bun run audit && bun run audit:coverage` 全绿。
2. **真机端到端双验证**：
   - **本机零杀重启验证**：启动独立 `my-agent-team-node.service`，在 `/coding` 打开终端运行命令，执行 `deploy-graceful.sh --only backend` 重启后端，验证终端 PID 未变、输出连续不断；
   - **Link 远程节点全链路验证**：启动第二个隔离 `oma node` + `oma link` 实例接入 Hub → 在 `/system/machines` 看到 `Pending` 并点 `Confirm` → 机器变为 `Online` 并展示实时负载与可用 Harness → 将测试 Agent 切到该机器并发起对话成功执行落库 → 在 `/coding` 打开该机器的终端交互并查看远程 Git Diff。
