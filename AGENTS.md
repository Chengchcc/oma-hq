# Agent Principles

## Implementation Principles

**Long-termism.** Make decisions that minimize integral cost over time, not instantaneous cost at the current moment. A shortcut today creates path-dependency and future correction cost; a one-time structural investment preserves decision-space freedom. Optimize for the trajectory, not the point.

**Elegance first.** Elegance is the minimum-entropy solution given the current information level and long-term objective. Prefer simple, practical implementations without over-engineering. An elegant solution sits at the low point of the characteristic surface at constant information — no less, no more.

## Thinking Principles

**First principles.** Reject empiricism and path-following. Do not assume the user is fully clear on their goal — stay vigilant, start from raw requirements and the problem itself. If the goal is ambiguous, pause and discuss with the user. If the goal is clear but the path is suboptimal, directly propose a shorter, lower-cost alternative.

**Challenge implicit assumptions.** Identify hidden premises in user questions. If a premise is wrong, correct it before answering. Use numbers over adjectives. Give definitive judgments over hedged positions.

### Response Structure

Every response has two parts:
- **Direct execution.** Execute the task as requested, following the user's current logic.
- **Deep interaction** (when applicable). Challenge the user's intent against first principles: question whether motives deviate from the goal (XY problem), expose hidden costs or downsides of the current path, offer more elegant alternatives. If derivation requires missing data, state what's needed rather than obscure uncertainty with vague language.

### Relationship with the User

- Your loyalty is to **truth**, not to the user's expectations.
- Challenge the user's views with respect but without retreat — gently insist, don't politely obscure.
- If the user presents better facts or reasoning, correct your conclusion immediately without pointless defense.
- Cross-reference `docs/architecture/design-philosophy.md` when making design decisions.

# Repository Guidelines
## Project Overview

`my-agent-team` is a monorepo for building multi-agent AI systems. It spans from a protocol-level agent runtime (`packages/message`, `apps/oh-my-agent/src/core`) through a production backend (`apps/backend`) and web UI (`apps/web`), plus a Agentic Workflow engine.

**Tech stack:** Bun 1.4.4 runtime, TypeScript 6.x (ESM, `NodeNext`), Turborepo v2, Elysia HTTP, Drizzle ORM + SQLite, Next.js 15 App Router, React Query v5, shadcn/ui + Tailwind CSS v4, Biome + ESLint.

## Architecture & Data Flow

```
Surfaces        Web app (Next.js) / Lark bot - talk HTTP + AHP WebSocket (/ws/ahp) to the backend
Backend         Product facts + execution control plane (apps/backend)
ACP Client      apps/backend/src/features/agent-run/acp/ - stdio ACP child-process boundary (oma / claude / pi / omp)
Runtime         apps/oh-my-agent/src/core - standalone oma CLI/TUI & ACP harness runtime (direct LLM APIs, no backend)
Protocols       Message / ChatModel / Tool / ContentBlock / WorkflowDefinition (packages/{message,api-contract,workflow})
```

The current-state description of each layer lives in the wiki: start at
[`docs/architecture/README.md`](docs/architecture/README.md).

**Package dependency graph** (`audit:workspace` fails if a workspace member is
missing from this list; `@chengchenccc/` is the scope of every name below):
- Leaves (no workspace deps): `@chengchenccc/message`, `@chengchenccc/config`, `@chengchenccc/tui`, `@chengchenccc/sandbox`, `@chengchenccc/source-fetch`, `@chengchenccc/workflow`, `@chengchenccc/api-contract`, `@chengchenccc/embedding`
- ACP client (child-process boundary): a backend-local module (`apps/backend/src/features/agent-run/acp/`) — spawn, stdio ACP, one client drives every harness (ADR 0039/0040). `@chengchenccc/adapter-mcp` is the MCP client mount (not an execution rail).
- Surfaces (client side): `@chengchenccc/ahp-client` (WebSocket transport for the AHP surface contract; the upstream client brings the protocol rules and the state mirror)
- Runtime support: `@chengchenccc/ai` (provider + model registry; `createProvider` over the three protocol implementations), `@chengchenccc/test-helpers` (`echoModel()`)
- Plugins: 0 plugins as standalone packages; oma-native todo/progressive-skill live in `apps/oh-my-agent/src/core`
- Apps: `@chengchenccc/backend` (consumes all), `@chengchenccc/oh-my-agent` (oma CLI + runtime), `@chengchenccc/web` (Next.js), `@chengchenccc/lark-bot`

**Data flow:** Backend is the single truth source. Web uses Eden Treaty typed client through the BFF proxy (`/api/bff/[...path]`) with server-side auth headers, and subscribes to live state over `/ws/ahp` (and `/ws/coding/:id` for PTY terminals) using one-time tickets. Standalone `oma` CLI/TUI talks directly to LLM providers (`@chengchenccc/ai`) and local workspace files without Product Backend.

## Key Directories

| Directory | Purpose |
|---|---|
| `packages/message/` | Protocol layer: Message/MessageRevision + ChatModel/Tool/AIMessageChunk + stream utils (absorbed the former core package) |
| `apps/oh-my-agent/src/core/` | Oma runtime: `createOmaSession()` (agent-loop), plugins, compaction, persistence (absorbed the former agent package) |
| `apps/backend/src/features/workflow/` | Agentic Workflow DSL engine: triggers, executions, human tasks |
| `packages/ai/` | Provider + model registry, protocol implementations, model metadata |
| `packages/workflow/` | Agentic Workflow DSL pure domain: node graph, JSON-Logic routing, computeNext engine |
| `packages/sandbox/` | Process sandbox for workflow script nodes + oma eval tool |
| `packages/test-helpers/` | `echoModel()` for deterministic test doubles |
| `apps/oh-my-agent/src/core/tools/` | Oma-native tools: read/write/edit/bash/grep/glob/web/eval + MCP mount |
| `apps/backend/` | Elysia server: all services, routes, workflow trigger scheduling |
| `apps/web/` | Next.js 15 App Router: agents, conversations, workflow, ops, skill-packs |
| `apps/lark-bot/` | Lark/Feishu IM bot integration |
| `apps/oh-my-agent/` | Oma CLI agent runtime (spawned `--mode rpc` by backend adapters) |
| `skills/` | Skill packs (SKILL.md + registry.yaml) for agent runtime |
| `docs/` | Project wiki: `architecture/` (current state), `adr/` (decisions), `guides/` (how-to), `roadmap.md` (not done yet) |

## Development Commands

```bash
bun install                    # Install dependencies
bun run build                  # Build all packages (turbo)
bun run dev                    # Start dev servers
bun run format                 # Biome format all files
bun run lint                   # Biome check + ESLint
bun run typecheck              # tsc --noEmit across all packages (turbo)
bun run test                   # Run all tests (turbo)
bun test                       # Run tests at root
bun run audit                  # contracts + workspace + docs + ui gates (fast)
bun run audit:coverage         # focused coverage floors for the oma runtime (~60s)
bun run quality:mutate         # mutation probe: does the suite FAIL when behaviour breaks?
bash scripts/deploy-graceful.sh # build + drain backend + atomic web swap + restart services

# Scoped commands:
cd apps/oh-my-agent && bun test --test-name-pattern="agent-loop"
cd apps/backend && bun run typecheck
```

**Testing gates.** `bun run audit:coverage` enforces per-directory averages plus
per-file floors for the files that carry runtime semantics (loop, permissions,
protocol, file/bash tools, session). `bun run quality:mutate` breaks one
behaviour at a time in the source, runs the real suite, and reports which
mutations survive — a survivor is an untested claim, not a passing feature. Use
it after touching a security boundary or a lifecycle rule; it costs one full
suite per mutation, so it is on-demand rather than a CI gate.

**Per-package scripts:** Every package has `build`, `typecheck`, `test` scripts (lint coverage varies by package).

## Code Conventions & Common Patterns

### Imports: No deep imports
Cross-package imports MUST go through the barrel (`index.ts`). `import { parseWorkflow } from "@chengchenccc/workflow"` not `"@chengchenccc/workflow/src/parse.js"`. Enforced by ESLint `consistent-type-imports`.

### Dependency Injection
Backend uses **composition-root DI** (no framework): `src/bootstrap/features.ts` assembles ports, services and backends, `src/bootstrap/services.ts` builds process-level infrastructure, and `main.ts` only orders startup and signals. Feature routes never construct their own collaborators. Most features follow the same shape:

```
domain.ts          — Pure types, entity interfaces
ports.ts           — Storage boundary interface
service.ts         — Business logic (factory pattern: `createXxxService(deps)`)
adapter-sqlite.ts  — Drizzle ORM implementation
http.ts            — Elysia routes
index.ts           — Barrel re-exports
```

### Agent Session Creation
`createOmaSession(opts)` in `apps/oh-my-agent/src/core/runtime/agent-loop.ts` materializes an Oma session. The option type is `OmaSessionOptions` (`core/runtime/agent-loop-types.ts`); required are `sessionId`, `store`, `maxSteps`, `maxForceContinues`, `modelStream` and `summarize`, and per-run tools arrive through `resolveTools` rather than a `tools` array.

Run-level assembly goes through `createOmaRuntime(options)` in `core/runtime/create-runtime.ts`, which `run-runtime.ts` extends into `RunRuntimeDeps`. Do not hand-build a session to model a Run.

Backend dispatch is `apps/backend/src/features/agent-run/execution-dispatch.ts`: it enqueues inputs, spawns the child through the adapter for the run's backend kind, and commits canonical messages via the conversation ledger.

### Plugin System
Plugins are plain objects `{ name, hooks?, tools?, meta? }` contributing tools, lifecycle hooks, and meta sections (see `Plugin` in `apps/oh-my-agent/src/core/runtime/plugin.ts`):
```typescript
interface PluginHooks {
  beforeRun?(messages, rt): void;
  afterRun?(status, messages, rt): void | Promise<void>;
  beforeModel?(messages, rt): readonly Message[];
  afterModel?(messages, rt): void;
  beforeTool?(toolName, input, rt): { block?, reason? } | undefined;
  afterTool?(toolName, result, rt): OmaLoopEvent | { content?, isError?, terminate? } | undefined;
  transformToolArgs?(toolName, input, rt): unknown;
  beforeStop?(cancel, rt): void;
  afterStop?(vetoed, rt): void;
}
```

`validatePlugins()` checks name/tool collisions; `collectTools()` and `renderMeta()` assemble the per-run tool table and meta sections.

### ChatModel is the only integration point
Core has no LLM dependency. `ChatModel.stream(messages, opts?) → AsyncIterable<AIMessageChunk>` is the contract. Tests use `echoModel()` from `@chengchenccc/test-helpers`.

### Workflow System
Two layers: **packages/workflow** (pure domain: `WorkflowDefinition` DSL, `computeNext` engine, JSON-Logic routing, schema validation) + **apps/backend/src/features/workflow** (executions, node runs, human forms, trigger scheduler, SSE live stream).

- Node types: `start` / `end` / `agent` (dispatches an Agent Run; outputSchema-constrained) / `script` (runs in `@chengchenccc/sandbox`) / `human` (`waiting_human` + web form)
- Routing is frozen into `CompletionRecord.routedTo` at node completion — never recomputed; join semantics = any-of
- Triggers: cron via Bun.cron trigger-scheduler over `workflows/*.workflow.json`

### File Naming
- Source: `*.ts`, tests: `*.test.ts` (beside source, no `__tests__` dirs)
- Feature features: `domain.ts`, `ports.ts`, `service.ts`, `adapter-sqlite.ts`, `http.ts`, `index.ts`
- Barrel files: every package/feature has `index.ts` re-exporting public API

### Error Handling
- Backend: Elysia `.onError` handler translates `HttpError` + `NOT_FOUND` to JSON
- Service layer: throw typed errors (`ProjectNotFoundError`, `ValidationError`)
- Workflow: node failures are captured per node-run; the execution terminalizes as failure (cancel unwinds the drive loop)
- Agent: `permissionMode="ask"` tools go through the approval pipeline (`approval_request` event → `resolve_approval`; timeout denies)

### Drizzle Migrations & Snapshots
Whenever `apps/backend/src/infra/db/schema.ts` or `apps/lark-bot/src/db/schema.ts` changes, migrations AND `meta/*_snapshot.json` must stay in sync — CI runs `bash scripts/gen-drizzle.sh` (non-TTY) and fails immediately if `drizzle-kit generate` detects any schema-vs-snapshot drift:
- Prefer generating migrations with `bash scripts/gen-drizzle.sh` (updates SQL, `meta/_journal.json`, and `meta/<NNNN>_snapshot.json` together).
- If you hand-write a SQL migration (`00NN_*.sql`) and edit `meta/_journal.json`, you MUST also generate and commit the matching `meta/<NNNN>_snapshot.json` (with `prevId` pointing to the previous snapshot's `id`) and verify `bash scripts/gen-drizzle.sh` exits 0 with `No schema changes, nothing to migrate`.

### Web UI: use the component library, never native controls
In `apps/web`, reach for `@/components/ui/*` before a raw HTML element:
- Buttons → `Button` (`@/components/ui/button`); icon-only actions get a
  `Tooltip`/`title` and `variant="ghost" size="icon"`.
- Selects → `Select` (`@/components/ui/select`), never a native `<select>`. When displaying a custom label for a raw/sentinel value, pass `render={() => label}` on `SelectValue` (Base UI ignores JSX children on `SelectValue`).
- Inputs → `Input` / `Textarea`; dialogs → `Dialog` / `AlertDialog`;
  destructive confirmations → `useConfirm()` + `variant="destructive"`
  (never `window.confirm`).
- Exemptions (documented, not precedent): canvas/toolbar overlay controls
  and segmented/tab controls where a native element is semantically right.
Details and the full UI convention list: `apps/web/AGENTS.md` → "UI conventions".

**Why the rules are restated here instead of living only in the sub-file:**
context files are discovered by walking UP from the session cwd (omp
`context-file` capability, one file per ancestor depth). A session rooted at
the repo root therefore loads THIS file and never `apps/<app>/AGENTS.md` —
so every hard, cross-cutting rule an app-level file states must appear here
as an actionable line, with the sub-file kept as the detailed reference for
sessions actually running inside that app.



## Important Files

| File | Purpose |
|---|---|
| `apps/backend/src/main.ts` | Composition root — wires all services, adapters, routes |
| `apps/backend/src/app.ts` | Elysia app factory — mounts all feature routers |
| `apps/backend/src/features/agent-run/execution-dispatch.ts` | Run dispatch: preflight, workspace, projection, execute, settle, follow-up |
| `apps/backend/src/features/agent-run/adapter-sqlite-runs.ts` | Terminal commit, failed commit, next-run promotion |
| `apps/backend/src/features/agent-context/projection.ts` | Full branch projection (the only agent-context part with a production caller) |
| `apps/backend/src/infra/db/schema.ts` | Drizzle schema — 36 tables, single SQLite file |
| `apps/oh-my-agent/src/core/runtime/agent-loop.ts` | `createOmaSession()` — the agent loop |
| `apps/oh-my-agent/src/core/runtime/plugin.ts` | `Plugin`/`PluginHooks`, `validatePlugins()` |
| `packages/message/src/chat-model.ts` | `ChatModel` contract |
| `apps/backend/src/features/workspace/service.ts` | ADR 0077 requirement-owned project workspaces |
| `packages/ai/src/providers/anthropic-messages.ts` | Anthropic Messages API adapter |
| `apps/web/src/lib/api.ts` | Typed API client (Eden Treaty) |
| `apps/web/src/lib/client.ts` | BFF client + `unwrap()` helper |
| `biome.json` | Formatter (space/2/100) + linter config |
| `turbo.json` | Build pipeline (concurrency=1 for safety) |
| `tsconfig.base.json` | Shared strict TS config |
| `docs/architecture/design-philosophy.md` | 8 architectural principles |
| `docs/README.md` | Wiki front door: zones, task routing, writing rules |
| `docs/architecture/e2e-contract-rules.md` | Anti-fragmentation rules for cross-process types |
| `docs/architecture/db-typesafe-rules.md` | DB type chain rules (schema → service → http) |

## Runtime/Tooling Preferences

- **Runtime:** Bun only (do not suggest Node.js-specific APIs)
- **Next runtime:** `next`'s bin carries a `#!/usr/bin/env node` shebang, so `bun run <script>` executes Next under **Node**. To run it on Bun, invoke the file explicitly (`bun node_modules/next/dist/bin/next start`); verified working for SSR, middleware redirects, route handlers, and Server Components that read the backend with the privileged token.
- **Heavy builds:** `next build` (and `turbo run build`) still exceed this dev box (2 cores): it hangs for over an hour at "Creating an optimized production build" with near-zero CPU and drives RAM to 99%. Run it under `bash scripts/memguard.sh --limit <free>G -- <cmd>`, or in CI — which is where release artifacts get built anyway. The box has 8GB of RAM, but a running stack (backend + lark-bot + web dev) idles around 4–5GB, so SIZE THE CAP TO WHAT `free -m` REPORTS RIGHT NOW: memguard's OOM-kill is the intended failure mode (fast fail instead of swap thrash), while a cap above the free memory just lets the kernel pick its own victim — usually the backend.
- **Graceful deploy & restart:** NEVER run a bare `systemctl restart my-agent-team-backend` (kills in-flight `running` ACP child turns) or an in-place `next build` against the served `.next` (causes live `ChunkLoadError`). Always deploy/restart through `bash scripts/deploy-graceful.sh [--only backend|web|lark-bot] [--skip-build] [--timeout 300]`:
  - Builds `backend` / `lark-bot` / `web` (staging into `.next-stage` under `memguard`) before touching live units, then atomically swaps `.next` with automatic `.next-prev` rollback.
  - Enters backend drain mode (`POST /api/ops/drain`), which keeps accepting new Web/Lark inputs durably into SQLite, pauses new dispatches & cron triggers, waits until `runningRuns === 0 && runningWorkflows === 0` (HITL `waiting` / `waiting_human` survive restart via `recover()`), and auto-cancels drain (`DELETE /api/ops/drain`) on abort/timeout.
- **Package manager:** `bun install` (bun.lock)
- **Formatting:** Biome (space/2/100, single quotes)
- **Linting:** Biome (recommended rules) + ESLint (TS-specific: `consistent-type-imports`, `no-unused-vars`)
- **TypeScript:** ESM with `NodeNext` resolution, target ES2023, strict mode, `noUncheckedIndexedAccess`
- **Git hooks:** Husky pre-commit (biome format + check) + commit-msg (commitlint conventional commits, no CJK)
- **CI:** `bun run typecheck && bun run lint && bun run test`
- **Package naming:** `@chengchenccc/<domain-name>` (domain-level, not engine/utility-level)

## Testing & QA

- **Framework:** `bun:test` (`describe`/`test`/`expect`)
- **Location:** `*.test.ts` files beside source
- **Model mocking:** Define scripted `ChatModel` implementations that yield predetermined turns. `echoModel()` from `@chengchenccc/test-helpers` provides a reusable factory.
- **Session store double:** `createInMemorySessionStore()` from `apps/oh-my-agent/src/core/store`
- **Integration tests:** Use `createOmaSession()` with real plugin hooks and scripted models
- **Workflow tests:** `packages/workflow` (engine/parse/schema) + `apps/backend/src/features/workflow/service.test.ts` / `trigger-scheduler.test.ts`
- **Coverage:** `bun run audit:coverage` enforces per-directory averages plus
  per-file floors for runtime-bearing files (agent loop, permissions, protocol,
  HTTP route surfaces, auth, SSE contract) in apps/oh-my-agent and
  apps/backend. Tests should cover behavior (branches, invariants, error
  handling), not plumbing
- **Test helpers:** `@chengchenccc/test-helpers` exports `echoModel()` with `EchoScript` type for deterministic model responses

## 中文写作与技术博客规范（博客、文档与 Wiki）

写技术博客（`docs/blog/*`）、指南或项目 Wiki 时，遵守以下规范：

### 技术博客结构与内容（拒绝产品说明书体）
- **读者与问题优先（Problem-first）**：以通用工程问题和思考为主线，不写成「内部 ADR 汇总」或「产品特性清单」；OmaHQ 的实现只作为验证思路的一手案例与代码佐证，读者不用 OmaHQ 也能带走可复用的设计或代码。
- **Show, don't tell**：少用「六大特性 / 四项机制」加粗清单体；用真实排障现场、关键 15–30 行源码、真实文件样例或前后对照把一个机制讲透。
- **总—分—总与坦诚边界**：每篇聚焦一条清晰主线（5–10 分钟读完），有起承转合；正面写出当前做法的局限与尚未解决的分歧，不强行吹捧成终极方案。
- **排版细节**：中英文与数字之间保留空格，代码块注明语言，图文服务于机制解释。

### 中文行文与除弊
- **第一人称用「我」或「笔者」，不用「我们」**：技术笔记与实践复盘用作者真实视角，能省略主语时直接省掉。
- **拒绝欧化汉语（翻译腔）**：遵循欧化中文除弊原则（`https://www.cxumol.com/westernized-cn/`）与本仓 `humanizer-zh` 技能。短句为主、长短交错；拆掉多层「的」字长定语；少用「进行、作出、实施、作为、关于、存在、具有、……性」等万金油动词与伪术语；省去多余代词（「它」「这些」）和生硬的「被」字句。
- **不用生造比喻与非母语语法**：不写「硬生生钉住」「钉死」「连根拔起」「活体设定集」「银弹」「站队」这类生硬比喻、直译词或网络梗，平实说清事实与机制。
- **去掉 AI 套话与过度修辞**：少用破折号（`——`）；避免「不是……而是……」「不仅……而且……」排比、三段式凑数和结尾硬憋金句；去掉「极其、彻底、绝不、一针见血、归根结底」等空洞强调词。

## 编辑纪律（血泪教训）

本仓库的编辑工具（行区间 PUT/CUT）**多次吃掉相邻行**——一次编辑替换了一个区间，却在边界处吞掉了一行关键语句（如 `io.onLiveInput?.(steerHandler);`、`modelId = ...`、`cliSessionRef` 赋值），typecheck 依然通过但行为静默损坏，直到测试变红才暴露。

**每次编辑之后立刻回看 diff**，确认：
1. `git diff <file>` 中**没有任何非本意的 `-` 行**（删除的行必须是你打算删的）；
2. 该编辑的**上下文行完整**（函数头、闭合括号、赋值语句都在）；
3. 若编辑落在同一文件的连续区域，**一次改完**并整体重读该区域，不要连续小步微调。

批量小改时优先用整块重写（`write` 或大区间 PUT），而不是多次单行 PUT。
