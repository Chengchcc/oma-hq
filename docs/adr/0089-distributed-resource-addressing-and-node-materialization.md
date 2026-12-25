# ADR 0089: 分布式资源寻址（Hub 前缀 URL）与节点物化（MCP / Projects / Artifacts / Skills / Workflow）

- **状态**：Implemented（2026-12-25 全 4 期落地：Phase A `@<hubId>/` 前缀 URI 与 `skill://` 语法、D6 `skill.sync` 哈希缓存与远程 `skillRoots` 重写、D3 节点级 MCP `nodeId` 与 Web 机器选择、D9 `roots` `:ro/:rw` 硬边界、Phase B `project.node_id`/`local_path` 与 `workspace.*` 远端转发、Phase C `artifact.node_id`/`node_path` + `resource_delivery` 幂等交付与 503 `Retry-After` 远端下载转发、Phase D `workflow_execution.node_id` 节点放置与派发优先级；多 Hub 联邦待后续 ADR）
- **日期**：2026-12-24
- **相关**：[ADR 0088](./0088-hub-relay-and-remote-nodes.md)、[ADR 0090](./0090-three-process-node-hub-manager.md)、[ADR 0022](./0022-mcp-catalog-and-knowledge-packs.md)、[ADR 0023](./0023-project-worktree-workspace.md)、[ADR 0076](./0076-project-push-agent-branches.md)、[ADR 0077](./0077-requirement-owns-the-workspace.md)、[ADR 0083](./0083-coding-workspace-herdr-dual-view.md)、[单一本体 URI 语法](../../packages/api-contract/src/resource-uri.ts)

## 1. 背景：ADR 0088 之后仍然留在 Hub 本机的路径

ADR 0088 把 **执行面**（ACP 子进程、PTY、Node 守护进程）拆到了每台机器的 `oma node`，但**资源面**仍默认假设“所有文件与进程都在 Hub 这台机器上”：

| 资源 | 现状（Hub 本机路径） | 远程 Node 上的后果 |
|---|---|---|
| **MCP 服务器** | `mcp_server` 目录全局一份；`stdio` 命令在 Hub 进程树里拉起；`sse/url` 从 Hub 网络访问 | 笔记本/内网机器上的私有 MCP（本机文件、公司内网服务）不可达；`127.0.0.1` 的 MCP 指向的是 Hub 而不是 Node |
| **Project** | bare mirror 在 `<hub dataDir>/projects/<projectId>.git`，`git worktree` 在 Hub 磁盘 | 远程 Node 没有仓库，`project://` 的 blob/tree/diff 只能读 Hub 副本；push 凭证也在 Hub |
| **Artifact** | 文件落盘在 `<hub dataDir>/artifacts`，SQLite 只是索引 | 远程 Run 产出的文件在 Node 磁盘上，Hub 索引/预览取不到 |
| **Skills** | `skillRoots` 是 Hub 的 `dataDir/skill-packs/...` 绝对路径，经 ACP `_meta` 传给子进程 | 远程子进程找不到这些目录，Run 记录里有 Skill、实际零 Skill（`小阿狸` 已复现） |
| **Workflow** | 定义与执行都在 Hub；`agent` 节点派发时默认本机；`script` 节点在 Hub 沙箱 | 依赖远程仓库/MCP 的 workflow 节点仍跑在 Hub，或拿不到远程工作区 |
| **资源 URI** | `project://<id>`、`artifacts://<folder>/<file>` 没有 Hub/Node 维度 | 多 Hub（自建云主机 + 公司内网 Hub）时同一个 id 无法唯一寻址 |

本 ADR 定义一套 **Hub 前缀的统一资源寻址** 与 **按节点物化（materialize on node）** 的规则，让“资源身份”留在控制面、“字节与进程”落在执行节点。

---

## 2. 核心原则

1. **身份与控制面归 Hub，字节与进程归 Node**：SQLite 账本、资源 ID、权限、审计永远在 Hub；文件、Git 仓库、MCP 子进程、Skill 目录在目标 Node。
2. **URL 的 authority 只放 Hub，不放 Node**：`project://@hubA/<projectId>` 是项目的稳定身份。项目绑到 `macbook` 还是 `local` 只是 Hub 的放置（placement）事实，不改变 URI。Node 由 Hub 在访问时解析，支持迁移与故障切换。
3. **省略前缀 = 当前（默认）Hub**：历史 `project://<id>`、`artifacts://reviews/r.md`、`wiki://docs/x.md`、`chat://<id>` 全部原样有效，零迁移破坏。
4. **不引入新的执行模型**：复用 ADR 0088 的 `/ws/node` 单隧道与 `node-wire` 帧；不引入 FUSE/NFS/SQLite VFS。

### 参考过的两个 Agent 文件系统项目

**1. `tursodatabase/agentfs`（单 SQLite 文件 + FUSE/回环 NFSv3）：不采纳其存储层。**
它适合“轻量沙箱 + 整体快照回滚”，但不适合真实多机开发机：大型 Git 仓库/`node_modules` 放进 SQLite+VFS 吞吐不可接受，`tools`/`kv` 审计与现有 `backend.db`（ERA/Ledger/Wiki）重复，且 macOS 挂载依赖额外二进制。我们**只借鉴它的隔离/快照思路**（后续用于 Agent Lab 评测沙箱：只读基线 + 增量层，评测完 diff 后丢弃），不采用它的文件系统。

**2. `desplega-ai/agent-fs`（共享持久文件系统：Org → Drive → 文件 + 版本 + 注释 + 搜索 + MCP + HTTP/CLI/FUSE/NFS）：定位更像产品级的“共享工作区服务”，不直接替代我们的资源层，但有几处成熟做法值得吸收：**
- **RBAC 三级角色 + 严格成员关系**：`viewer`（读）/ `editor`（写）/ `admin`（成员、配置、reindex、webhook），每个 op 有最低角色门槛；无权限的跨租户/跨 drive 访问统一返回 `404`（**no existence oracle**），不泄露资源是否存在。这直接补强本文 D9 的读写二分。
- **单一 dispatch 入口 + 显式 op 名**：所有文件操作经 `POST .../ops` + `{op}` 分发，方便审计与版本化。
- **版本与可回滚**：文件每次写入产生版本（`log/diff/revert`），配合文件变更 webhook 通知。可借鉴给 Artifact/共享文件（后续阶段）。
- **Raw 字节与 Range/ETag、短时签名链接**：二元安全下载、`Range` 断点续传、ETag 校验；签名/分享链接按 bearer secret 处理（只存哈希、默认 24h、最长 7 天）。可借鉴给节点侧 Artifact 转发与跨机预览。
- **多 API Key + 哈希存储 + 作用域 key**：一个主体可有多个 key、只存 SHA-256、可吊销与限域（org-scoped）——与我们 Node 配对 Token 的“一次性 + 哈希 + 可吊销”一致，可补充多 Node 凭据/轮换。
- **挂载方案**：macOS 用本地回环 NFSv3、Linux 用 FUSE；再次验证我们 Phase 1–3 不做挂载、用「Hub 中介 + Node 物化」是更简单的起点，未来如需 POSIX 挂载可直接走同样路线。
- **存储故障语义**：底层不可用返回 `503` + `Retry-After`（可重试），不返回裸 500；写入不因失败谎报已取消——对应本文 D9 的节点离线 `503/409` 与「不回退、不静默」。

**不借鉴的部分**：它的 Org/Drive 多租户模型、语义搜索（embeddings）、评论/收藏/分享站点等是独立产品能力，当前 Hub 已有 Conversation/Requirement/Wiki/Artifact 本体，不引入第二套文件域；FUSE/NFS 也不作为默认路径。

---

## 3. 决策

### D1 资源 URI：Hub 限定语法与解析规则

在 `packages/api-contract/src/resource-uri.ts` 现有语法上增加**可选 Hub authority**，用前导 `@` 显式标记，彻底消除与 `project://<id>/tree|blob/...`、`workflow://<id>/runs/...` 的二段保留词冲突：

```
scheme://@<hubId>/<existing-body>
```

- 示例：
  - `project://@hub-a/proj_1`
  - `project://@hub-a/proj_1/blob/src/app.ts`
  - `project://@hub-a/proj_1/tree/feat%2Flogin`
  - `artifacts://@hub-a/reviews/report.md#L10-L20`
  - `wiki://@hub-a/docs/foo.md#Arch`
  - `requirement://@hub-a/req_1`
  - `workflow://@hub-a/wf_1/runs/exec_1`
  - `chat://@hub-a/conv_1#seq=3`
  - `agent://@hub-a/default`
  - `skill://@hub-a/<packId>/<skillName>`（新增 canonical scheme）

- **解析规则（无歧义）**：
  1. 取 `://` 之后的 body；若以 `@` 开头，则 `@` 后第一个 `/` 前为 `hubId`（必须满足 `isSafeSegment`，不含 `@`、空格、控制字符），剩余部分再交给现有 per-kind 解析；`hubId` 缺失或剩余 body 为空 → `null`。
  2. 不以 `@` 开头的 body 一律按旧语法解析为“当前 Hub”；对 id 型 kind（requirement/chat/agent/workflow/project/skill）拒绝以 `@` 开头的裸 id，保持两种形式互斥。
  3. path 型 kind（wiki / artifacts）同理：`wiki://@hub/x/y.md` 的 hub 为 `hub`，路径为 `x/y.md`；裸 `wiki://x/y.md` 的路径为 `x/y.md`。
- **类型变化**：`ResourceRef` 每个变体增加可选 `readonly hubId?: string`（或统一外层包装，二选一，以改动最小为准）。`formatResourceUri` 在 `hubId` 存在且不为本地默认 Hub 时输出 `@<hubId>/` 前缀；`resourceWebHref` 对跨 Hub 链接在有 Hub 注册表时返回远端地址，否则返回 `null`。
- **新 scheme**：新增 `skill://`（canonical，单数，与现有 `requirement://`/`project://` 一致），同步更新 `RESOURCE_SCHEMES`、`RESOURCE_URI_PROTOCOLS`、`SCHEME_ALIAS`、`formatResourceUri` 与 `resource-uri.test.ts`。**不新增 `node://`**：机器用 REST `/api/nodes/:id` 寻址，MCP 服务器用行字段 `nodeId`，不造 URI。
- **解析器测试（`resource-uri.test.ts` 必补）**：
  - 所有 kind 的“裸形式 / @hub 形式”互转与 `formatResourceUri` 往返；
  - `project://@hub/proj/tree/main` 与 `project://proj/tree/main` 明确区分；
  - 非法输入：`@`、`@/proj`、`@@hub/x`、`@hub`（无 body）、含空格/控制字符的 hub；
  - `extractResourceUris` 能从自由文本抽取 `@hub` 形式，并保留尾部标点剥离行为。

### D2 资源放置（Placement）：Hub 记录 `nodeId`

所有“字节在机器上”的资源增加放置字段 `node_id`（`notNull().default("local")`，与 ADR 0088 的 `agent_run.node_id` 等一致）。**只有真正是 Drizzle 表的资源走 `gen-drizzle.sh` 迁移**；文件型配置（MCP catalog、Workflow 定义）没有数据库迁移：

| 资源 | 存储形态 | 新增字段 | 语义 |
|---|---|---|---|
| `project` | SQLite 表 `project` | `node_id` + `local_path`（列，走 `gen-drizzle.sh`） | 项目默认落在哪台机器、该机器 `--root` 白名单内的相对路径 |
| `artifact` | SQLite 表 `artifact` | `node_id`（列，走 `gen-drizzle.sh`） | 文件实际存放在哪台机器的 artifact 根目录 |
| `mcp_servers.json` 条目 | 文件 `<dataDir>/mcp-servers.json`（`features/mcp/adapter-file.ts` 的 `FileEntry` / `McpServerRow`） | `nodeId`（文件字段，无 drizzle 迁移） | 该 MCP 的连接/进程归属哪台机器（`stdio` 在 Node 上拉起；`sse` 从 Node 网络访问） |
| `workflow_execution` | SQLite 表 `workflow_execution` | `node_id`（可空 = 继承项目/Agent 放置；列，走 `gen-drizzle.sh`） | 单次执行的落点；`agent` 节点沿用已有 `default_node_id` 解析 |
| Workflow 定义 | Git 文件 `<dataDir>/workflows/*.workflow.json`（`features/workflow/store.ts`） | 不新增 DB 列；如需可加可选 JSON 字段作默认落点 | 定义仍留 Hub，放置记录在 `workflow_execution.node_id` |
| `skill_pack`（或物化缓存） | SQLite 表 / 节点缓存目录 | 不改身份；按 `hubId` + 版本哈希同步到 Node | Skill 身份仍在 Hub，Node 只持有同步副本 |

**解析顺序（Hub 侧统一函数 `resolvePlacement(resource)`）**：
1. 资源显式 `node_id` 且节点在线 → 该节点；
2. 否则跟随关联的 `project.node_id` / `agent.config.runtime_config.default_node_id`；
3. 都没有 → `local`。
4. **目标节点离线时显式报错（409/503），不回退到 Hub 本机**；仅开发/CI 环境在本地 Node 未连接时保留进程内 fallback（与 ADR 0088 一致）。

### D3 MCP：按节点注入，而不是全部在 Hub 跑

- `mcp_server.node_id` 决定该 MCP 由哪台机器提供。Agent / Workflow 在节点 N 上运行时，Hub 只把 `node_id === N` 的已启用服务器写进该节点的 `.mcp.json` 与 `.oma/product-tools.json`（远程 Node 侧由 `NodeDaemon` 物化到 `<cwd>`）。
- Hub 自带的 `product-tools`（账本、Wiki、Requirement 等）继续走 ADR 0088 已有的 **反向 SSE 隧道**（`/ws/node` → Hub `:3005/sse`），对所有节点可用；其余私有 MCP 由节点本地直连/拉起，不经过 Hub。
- `stdio` MCP 的 `command/args/env` 只落在目标节点；`sse/url` 在目标节点的网络栈解析（因此 `127.0.0.1` 指该节点本机，而不是 Hub）。
- **SSRF 继续只作用于反向隧道**（Hub 侧白名单 `/sse`、`/mcp`、`/messages` + 同源校验）；节点本地直连的 MCP 不走 Hub 代理。

### D4 Project：Git 操作下沉到节点

- 项目 mirror 与 worktree 归 `project.node_id` 的 Node 所有（`<nodeRoot>/<local_path>`，由 Node 按 ADR 0088 的 `roots` 白名单校验）；Hub 只保留项目元数据与 `node_id`。
- `project://` 的 blob/tree/diff、`worktree add/remove`、`push`（ADR 0076 的 `agent/*` 分支）全部经 `node-wire` 的 `workspace.*` 帧转发到目标节点执行；Hub 不读取远程路径。
- 迁移/克隆模式：Node 用本机 Git 凭据 clone `project.repoUrl`；无 `repoUrl` 的本地仓库只能绑定到已有仓库的节点（显式 `local_path`）。

### D5 Artifact：Node 落盘 + Hub 索引

- 产物由 Run 所在节点写入该节点的 artifact 根目录，上传/注册索引到 Hub（`artifact.node_id` 记录来源节点）。
- 读取（Web 预览、下载、`artifacts://` 链接）时 Hub 按 `artifact.node_id` 经 `node-wire` 的 `artifact.get` 转发；节点离线时返回可读的 409/503 错误（不静默回退）。
- 可选（后续）：对 Hub 侧做一份“最近 N 天”的副本用于历史留档；默认以节点为主。

### D6 Skills：按节点同步并重写 `skillRoots`

- Skill 内容仍是 Hub 的权威源（Git packs / builtin / creator / adopt）；Run 派发到节点 N 时，Hub 把角色所需的 skill 目录树（含 `SKILL.md` 与相对路径）经 `node-wire` 的 `skill.sync` 物化到节点缓存目录（`<node cache>/skill-packs/...`，按内容哈希失效）。
- Hub 把传给 ACP 子进程的 `_meta["my-agent-team/skillRoots"]` **改写为节点本地路径**；评测/线上一致。
- `skill://` 只用于展示与链接（`skill://@hub/<packId>/<name>`），不指向节点磁盘。

### D7 Workflow：执行落点随资源

- Workflow 定义仍在 Hub（Git 留痕）；执行时解析 `execution.node_id` → 缺省继承 `project.node_id` / 触发 Agent 的 `default_node_id` → 缺省 `local`。
- `agent` 节点把 `targetNodeId` 透传到 `execution-dispatch`（复用 ADR 0088 已实现的 `nodeAwareSpawn`）；`script` 节点在目标节点沙箱执行；`human` 节点仍在 Hub 等待审批。
- 评测里的 workflow/agent 样例同样按样例的 `projectId` / `fixture` 解析节点，不再默认 Hub。

### D8 node-wire 帧补充（与 ADR 0088 的 `acp.*`/`pty.*`/`mcp.*` 并列）

- `workspace.ensure` / `workspace.status` / `workspace.diff` / `workspace.remove`（Git 操作）
- `skill.sync`（manifest + 内容，或哈希对比后按需推送）
- `artifact.put` / `artifact.get` / `artifact.list` / `artifact.delete`（节点文件读写）
- 所有帧沿用现有 `protocolVersion` 握手与 `connectionGen`；新增能力通过 `capabilities[]` 协商。

### D9 跨机访问与读写权限：谁能读、谁能写、谁只能看

不同机器的资源**不是互相透明可见**的。访问一律经 Hub 中介，权限采用三级角色 + 节点根目录模式，Hub 先鉴权、Node 再按根目录模式二次校验（纵深防御）。角色划分参考 `desplega-ai/agent-fs` 的 `viewer / editor / admin`：

- **viewer**：只读（`artifact.get/list`、`workspace.status/diff`、blob/tree、`skill` 读取）；
- **editor**：读写（`artifact.put/delete`、`workspace.ensure/worktree/commit/push`、skill 采纳、MCP 配置变更中属于工作区写的部分）；
- **admin**：配置与成员级操作（节点 root 变更、MCP 目录增删、Webhook/密钥管理等）。

**1. 节点根目录带模式（Node 侧硬边界）**

`oma node up` 的 `--root` 升级为带模式的白名单项：

- `--root /Users/me/code:rw`（可写工作区）；`--root /srv/docs:ro`（只读参考目录）；
- 为兼容旧用法，裸 `--root <path>` 等价 `:rw`；`roots_json` 存 `{ "path": "...", "mode": "ro" | "rw" }[]`，旧的字符串数组读入时按 `rw` 处理。
- Node **只接受**落在某个 root 内的路径，且写类操作（`artifact.put/delete`、`workspace.*` 写操作、`pty.open` 写 shell、`acp.spawn` cwd 建工作区）要求命中 `rw` root；命中 `ro` root 的写请求由 Node 直接拒绝（`403`），不依赖 Hub 单方面检查。
- `pty.open` / `acp.spawn` 的 cwd 必须在 `rw` root 内；只读资源不能塞进可写终端或工作目录。

**2. 操作分级（角色门槛 + 跨节点边界）**

| 操作 | 最低角色 | 跨节点（访问非本节点资源） |
|---|---|---|
| **读**（`artifact.get/list`、`workspace.status/diff`、blob/tree、`skill` 读取） | `viewer`；拥有该资源读权限的 Run/Workflow | 允许：由 Hub 向**归属节点**转发只读查询（用户预览/排障/评测断言）；Range/ETag 语义可借鉴 agent-fs |
| **写**（`artifact.put/delete`、`workspace.ensure/worktree/commit/push`、skill 采纳） | `editor`；**绑定到该资源归属节点的 Run** | 禁止：写操作只在**归属节点本机**执行。Run 在节点 A 想改节点 B 的 Project，必须先改绑或走 `git push`（ADR 0076），不得跨机直写文件系统 |
| **配置/成员级**（MCP 目录、节点 root、Webhook/密钥） | `admin` | 在 Hub 侧执行；涉及节点配置的下发为 Hub→Node 单向 |
| **执行**（`pty.open`、`acp.spawn`、`mcp` stdio 进程） | 通过 Hub 调度且 cwd 在目标节点 `rw` root 内 | 只在目标节点执行；节点之间不直连、不互开服务 |
| **Skill / MCP 物化** | Hub 单向推送到 Run 所在节点 | Hub→Node 单向写；Node 不反向改 Hub 权威源 |

**3. 归属与最小权限**

- 每个资源有唯一归属节点（D2 的 `node_id`）。**Node 只服务自己名下的资源**：已连接的节点发来的 node-wire 帧若指向别的 `node_id` 的资源，按“不存在该资源”处理（Hub 侧对调用方返回 `404`），不存在“节点 A 代表用户去读节点 B”。
- 跨节点读由 **Hub** 发起（用户请求或 Hub 内部任务）并向归属节点转发，而不是让节点互连；因此 NAT 后的节点无需暴露任何端口（延续 ADR 0088）。
- Run/Workflow 的资源权限默认**只读（viewer）**；只有其工作区绑定到的 Project（及其 rw root）才获得 `editor` 写权限。评测沙箱默认只读基线 + 独立增量层。
- 项目绑到 `ro` root 时：只允许只读评测/检查（例如 lint / 断言），不允许开 coding 终端与写入型 Run；Hub 创建/派发时明确拒绝并提示节点无 rw 权限。

**4. 审计与错误语义（参考 agent-fs 的 no existence oracle）**

- 每次跨节点转发都记录 `actor`（用户 / run / workflow / hub）、资源 URI（含 `@hub`）、归属节点、操作（read/write）、结果到既有观测/审计流（ERA / journal），便于追查“谁读了哪台机器的什么”。
- 错误码约定：调用方无该资源可见权限（含跨节点/跨 Hub 不存在或无权知道）统一 `404`，避免探测；调用方可见但角色不足或命中 `ro` root 返回 `403`；目标节点离线返回 `503`（带 `Retry-After`）或 `409`；资源存在但不在该节点返回 `404`。绝不静默回退到 Hub 本机。

**5. 典型跨机操作场景**

- **Agent 在 A 机、项目在 B 机**：把该 Agent 的 `default_node_id`（或本次 Run 的 placement）设为 B，Hub 把整个 Run 调度到 B 执行——ACP 子进程、`bash` 工具、文件读写、worktree 都在 B 本机完成；项目 URI 仍是 Hub 级 `project://<id>`，不需要写节点名。A 机上的视角只是「看结果 / 看 Trace」，不是让 A 机进程去写 B 的磁盘。
- **A 机 Agent 只读查看 B 机项目**：允许。Hub 向归属节点 B 转发只读 `workspace.status/diff` 与 blob/tree 查询；不提供跨机可写工作区。
- **在 B 机执行 `bash`**：`bash` 是 Run 所在节点的本地工具，不是跨机壳。要在 B 机跑 bash，就把 Run / 子 Agent 放到 B（PA 派单给默认节点为 B 的 Worker，或 `/coding` 在 B 开终端）；**不提供**「A 机 Agent 调一个工具让 B 机执行任意命令」的横向 shell（那会绕过归属、root 白名单与审计）。若未来确实需要远程命令，应显式建模为 Hub 调度的「远程任务/子 Run」（带角色与 rw root 校验、可审计），而不是通用 bash 代理。
- **实现约束（为何现在不做）**：ACP 的 harness 内建工具（`bash` / `read` / `write` / `edit`）由子进程在**它所在的那台机器**执行，Hub 只处理权限请求与事件流，无法把内建工具透明重定向到另一节点。要支持跨机工具调用，要么改 harness 本体（对 `claude` / `omp` / `pi` 等第三方 harness 不可行），要么另做一个显式 MCP 工具（如 `node-tools` 的 `remote_exec` / `remote_read_file`）暴露给模型并逐调用鉴权/审计。本 ADR 明确**不劫持内建工具**，也不把「A 机写 B 机目录」做成透明能力。

### D10 跨机资源交付（Delivery）：显式导出—传输—物化

「不允许跨机直接读写」不等于「资源不能跨机用」。当确实要把机器 A 的资源交给机器 B 时，提供**显式的交付动作**，由 Hub 编排、可审计、可重试；**节点之间仍不直连**，传输经 Hub 中继或共享 Git remote。

| 资源 | 交付方式 | 说明 |
|---|---|---|
| **Project / 代码** | **Git 传输**：A 机 `git push` 到 `project.repoUrl`（或 Hub 侧 bare mirror `<dataDir>/projects/<id>.git`）；B 机 `git fetch/clone` 后建自己的 worktree | 保留提交与分支；没有远端仓库的本地仓库由 Hub bare mirror 充当中继。跨机项目迁移 = 在 B 机 clone 并校验 commit 后把 `project.node_id` 改绑到 B（或 clone 成新 `projectId`）；URI `project://<id>` 不变。 |
| **Artifact / 产物文件** | **`artifact.deliver { artifactUrl, toNode, destPath }`**：Hub 从归属节点 A 流式读（sha256 校验）→ 写入 B 机的 `rw` root（`artifact.put`）→ 在 B 机登记新 artifact（记录 `sourceArtifactUrl` / `deliveredFrom`） | 支持分片续传与校验和；A 离线时进入 `pending` 队列或返回可重试 `503`；目标落在 `ro` root 直接拒绝（`403`）。B 机的 Run/终端随后在本地使用它；只读跨节点转发仍仅用于预览/检查。 |
| **Skill / MCP 配置 / 规则（SOUL、prompt）** | **Hub 单向同步**：`skill.sync`、节点级 `.mcp.json` / `.oma/product-tools.json` 注入 | Hub 是唯一权威源，两端拿到同一版本；Node 不反向改源。 |
| **Wiki / Requirement / Conversation / Workflow 定义** | 不需要交付：只存在 Hub（SQLite / Git 文件） | 任何节点经 Hub API / MCP 读取，天然共享。 |

**传输协议：不做 P2P，全部经 Hub 中继**

- **节点↔Hub**：复用 ADR 0088 的**出站反向 WebSocket `/ws/node`**（WSS + 配对 Token，单条长连接）与 `node-wire` 帧协议，不新开端口、不穿透 NAT、不做节点间直连或打洞（无 WebRTC/QUIC/BitTorrent）。遵循 ADR 0088 D4：**控制通道单帧上限 ≤ 256 KiB**，大流量不得占用控制心跳（10s ping / 5s pong）。
- **Artifact 交付（`artifact.deliver`）**：控制帧走 JSON（`start` 含 path/size/sha256，`end` 含校验结果）；数据走**隔离的二进制流通道**（与 PTY 流同级的已隔离流通道），或按 ADR 0088 的分片节流约定每片 **≤ 256 KiB**、逐片 ack 做背压/流控，逐 offset 续传；`connectionGen` 变化后从最后确认 offset 重连续传；字节流路径是 **A → Hub → B**（两跳，各经过 A/B 自己的出站连接）。在 [ADR 0090](./0090-three-process-node-hub-manager.md) 的三进程形态下，流式拼接在 Hub 进程内完成，大文件不经过 Manager 内存。
- **Git（项目/代码）**：优先走标准 **Git smart protocol**（HTTPS/SSH）到共享 remote（各节点用自己的 git 凭据）；没有远端仓库时由 Hub 的 bare mirror 充当中继，节点通过 `workspace.*` 帧（或 Hub 提供的 git smart-HTTP 端点）push/fetch，仍由 Hub 中介。
- **Skill / MCP 配置**：Hub 经同一条 `/ws/node` 单向推送（`skill.sync` 带内容哈希，命中则跳过；同样受 ≤ 256 KiB 帧上限约束，内容按清单分片）。
- 为什么不是 P2P：节点多在 NAT/内网后；权限与审计必须在 Hub 统一裁决；P2P 需要打洞/中继服务器与逐节点信任，复杂度和攻击面都更高。未来若大文件成为瓶颈，可只把数据面换成 S3 兼容对象存储 + 短时签名 URL（参考 agent-fs 的做法），控制面与鉴权仍在 Hub，而不是让节点互连。

**交付规则：**
- 交付是一个**显式操作**（UI/API 发起，产生一条 `resource_delivery` 记录：id、resource、sourceNode、targetNode、status、bytes、sha256、actor、createdAt），不是后台自动镜像整台机器。
- 权限：调用方需对源资源有 `viewer`、对目标节点目标目录有 `editor`（且命中 `rw` root）；全过程记审计。
- 幂等与冲突：按 `(resource, targetNode, sha256)` 幂等；目标已存在不同内容时默认报冲突，不静默覆盖（显式 `force` 才替换）。
- 失败/离线：节点离线不谎报成功；记录可重试状态，长连接恢复后继续；任何时刻不回退到 Hub 本机假装成功。

**例：A 机产出 HTML，B 机怎么访问（不走 Git）**

Artifact 是「文件」，不是 Git 仓库，跨机访问有两条路径，按“看”还是“用”区分：

1. **只是查看 / 下载（最常用，不复制）**：打开 `artifacts://@hub/<folder>/report.html` → Hub 按 `artifact.node_id` 向 A 机转发只读 `artifact.get` 流，浏览器直接预览（HTML 在无 Cookie 的沙箱 iframe / 严格 CSP 下渲染，避免同源脚本拿到 Hub 凭据）或下载。A 机离线时返回可重试的 `503`，不会拿 Hub 上不存在的文件糊弄。多文件页面（HTML + CSS/JS/图片）在同一 artifact folder 下按相对路径逐个由 Hub 转发，或整目录打包交付。
2. **B 机本地程序/Agent 要真正使用它**：调用 `artifact.deliver { artifactUrl, toNode: B, destPath }` 把文件（或整个目录）经 Hub 中继物化到 B 机的 `rw` root，B 机之后本地读写、起本地服务都行；校验 sha256，可断点续传。这是显式复制，不是同步整个仓库。

只有**项目源码/需要版本历史的内容**才走 Git（D10 表第一行）；单个产物文件（报告、截图、HTML、数据文件）走 Artifact 通道。

---

## 4. 分期实施

| 阶段 | 内容 | 验收 |
|---|---|---|
| **A. URI 语法** | `resource-uri.ts` 增加 `@hub` authority + `skill://`；更新 `formatResourceUri`/`extractResourceUris`；补 `resource-uri.test.ts` | 全量既有 URI 行为不变；新语法往返与非法输入测试通过 |
| **B. Project / Workspace 放置** | `project.node_id` + `local_path` 迁移；`roots_json` 带 `ro/rw` 模式与 Node 侧强制校验；`workspace.*` 帧；project 操作按节点转发并区分读/写 | 远程节点上对 `project://@hub/<id>` 执行只读 status/diff 与 rw 工作区写操作成功；`ro` root 的写请求被 Node 拒绝（403）；本机回归不变 |
| **C. MCP / Skills / Artifacts 物化** | `mcp_server.node_id` + 节点级 `.mcp.json` 注入；`skill.sync` 并重写 `skillRoots`；`artifact.node_id` + 节点读写转发；按 D9 落地跨节点只读转发、非归属节点 403 与离线 409；按 D10 落地 `artifact.deliver` 与 `resource_delivery` 记录 | 远程 Node 的 Run 能挂载节点级 stdio MCP、加载 Hub Skill、产出并回传 artifact；跨节点读仅只读可达、跨节点写被拒、离线节点明确报错；A→B artifact 交付可校验、可重试 |
| **D. Workflow 放置** | `workflow_execution.node_id`；agent/script 节点按目标节点执行 | 含远程仓库与 MCP 的 workflow 在远程节点跑通，human 节点仍在 Hub 审批 |
| **E. 跨 Hub 联邦（后续）** | Hub 注册表 + 跨 Hub `@hub` 解析与鉴权 | 两个 Hub 之间可解析对方资源链接 |

## 5. 待讨论 / 未决

1. Artifact 是否需要“Hub 侧副本”做长期归档（当前设计为节点主、Hub 只存索引）。
2. Project 创建时如何选择节点：显式选择、跟随 `repoUrl` 的已知节点、还是默认 local 再改绑。
3. 跨 Hub（阶段 E）的统一认证与信任模型（沿用配对 Token 还是引入 Hub 间联邦凭据）。
