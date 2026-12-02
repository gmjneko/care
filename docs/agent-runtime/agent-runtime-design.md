# CARE Agent Runtime 详细设计文档（TypeScript + Hono + `pi-sdk`）

> **文档状态**：已落地（`services/agent-runtime` v0.1.0，极简零语义损失架构）  
> **关联文档**：[总体架构设计文档](../architecture.md) · [桌面端前端架构设计](../desktop/desktop-frontend-design.md)

---

## 1. 设计目标与技术选型

`services/agent-runtime` 是 CARE 对 `@earendil-works/pi-coding-agent`（`pi-sdk`）的**极薄事件驱动封装层**，采用 **TypeScript + Node.js 22+ + Hono + Node 原生 `node:sqlite` + 进程内 `pi-sdk`** 构建：

1. **零子进程胶水**：单 Node 进程内直接调用 `pi-sdk` 的 `createAgentSession()` 并发运行多个 `AgentSession` 实例，无子进程管理与 JSONL 分帧开销。
2. **点分命名 + 零语义损失事件流**：通过极薄的 [event-mapper.ts](file:///Users/atri/DevLab/Agents/CARE/services/agent-runtime/src/agent/event-mapper.ts) 将 `pi-sdk` 全部原生 `AgentSessionEvent` 一一映射为 `大类型.小类型`（`agent.*`、`turn.*`、`message.*`、`text.delta`、`thinking.delta`、`toolcall.delta`、`tool.*`、`session.*`、`compaction.*`、`retry.*`）并完整保留所有原始字段；运行时补充 `interaction.requested`、`interaction.resolved`、`extension.error` 与终态 `run.ended`。
3. **原生插件化**：通过 `DefaultResourceLoader` 的 `extensionFactories`（代码级内联扩展）与 `additionalExtensionPaths`（外部 `.ts/.js` 扩展）直接接入工具审批、MCP 与自定义扩展。
4. **单一数据库真相源（取代 `.jsonl`）**：彻底移除 `~/.care/sessions/*.jsonl` 与重复的事件表。通过纯异步 `SessionStore` 接口（`sessions` + `session_entries` 两张表）直接接管 `pi-sdk` 原生 `SessionEntry` 树；本地默认 `SqliteSessionStore`（`node:sqlite` + WAL），服务端/云端可直接实现 `MysqlSessionStore` / `PostgresSessionStore` 替换。

---

## 2. 模块结构

```text
services/agent-runtime/
├── package.json
├── src/
│   ├── index.ts                      # 包统一导出入口
│   ├── cli.ts                        # CLI 与 @hono/node-server 启动入口、SIGINT/SIGTERM 优雅退出
│   ├── server/                       # HTTP / SSE 传输壳层
│   │   ├── config.ts                 # MODE=local|cloud、HOST/PORT、RUNTIME_AUTH_TOKEN、CORS 配置解析
│   │   ├── errors.ts                 # 显式 HTTP 领域异常（400 / 401 / 404 / 409）
│   │   └── server.ts                 # 极薄 Hono 路由、Bearer 鉴权与 SSE 流式推送
│   ├── agent/                        # Pi SDK 核心对接与插件层
│   │   ├── runtime.ts                # 会话生命周期编排与控制入口
│   │   ├── pi-session.ts             # Pi SDK 会话装配（ModelRuntime / ResourceLoader / createAgentSession）
│   │   ├── session-stream.ts         # 有界实时事件缓冲与多订阅 SSE 扇出（SessionStreamHub）
│   │   ├── event-mapper.ts           # Pi AgentSessionEvent -> domain.event 1:1 零损失映射
│   │   ├── ui-bridge.ts              # PiUiBridge：ExtensionUIContext -> 内存 Promise 审批/提问
│   │   └── extensions/
│   │       ├── index.ts              # 内置扩展统一装配点（CareExtensionContext）
│   │       └── approval-gate.ts      # 内置扩展：拦截 bash / edit / write 工具调用并触发人工审批
│   ├── store/                        # 单一数据库存储层（支持切换 MySQL / PostgreSQL）
│   │   ├── types.ts                  # 异步 SessionStore 接口
│   │   ├── sqlite.ts                 # SqliteSessionStore（sessions + session_entries，WAL 模式）
│   │   └── db-session-manager.ts     # 水合 SessionManager.inMemory() 并实时将 SessionEntry 写入 DB
│   └── local/                        # 本地模式专属配置与技能发现
│       ├── paths.ts                  # ~/.care/ 路径约定（settings.json / care.sqlite / skills/）
│       ├── settings.ts               # ~/.care/settings.json 原子读写（0600）与 api_key 三态合并
│       └── skills.ts                 # 复用 pi-sdk loadSkillsFromDir() 的只读 SKILL.md 发现
└── tests/
    └── e2e/runtime.e2e.test.ts       # 真实 HTTP/SSE + node:sqlite + pi-sdk + 本地 Fake OpenAI Server 端到端测试
```

---

## 3. HTTP + SSE 接口契约

所有契约类型与 Zod 校验定义在共享包 [packages/protocol](file:///Users/atri/DevLab/Agents/CARE/packages/protocol/src/index.ts) 中。除 `/healthz` 外，全部接口在配置 `RUNTIME_AUTH_TOKEN` 时强制校验 `Authorization: Bearer <token>`。

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /healthz` | 健康探活（返回 `mode`、`version`、`engine: "pi-sdk"`） |
| `GET /sessions` | 会话列表（支持 `workspace_dir`、`limit` 过滤） |
| `GET /sessions/:sessionId` | 查询单个会话摘要（含 `status`、`leaf_id`、`active_base_entry_seq`） |
| `DELETE /sessions/:sessionId` | 删除空闲会话并级联删除 `session_entries` |
| `GET /sessions/:sessionId/entries` | 获取会话已持久化的原生 `pi-sdk` `SessionEntry[]`（支持 `?after_seq=`、`?before_seq=`） |
| `GET /sessions/:sessionId/stream` | SSE 实时事件流，原样推送 `AgentSessionEvent` 及 HITL / `run_end` 事件，支持 `after_seq` / `Last-Event-ID` |
| `POST /sessions/:sessionId/start` | 启动一轮会话运行（首次自动建会话，续聊可省略 `workspace_dir`，返回 `202` `{ session_id, status }`） |
| `POST /sessions/:sessionId/steer` | 运行中插话纠偏（直接调用 `session.steer()`） |
| `POST /sessions/:sessionId/follow-up` | 运行中排队追加消息（直接调用 `session.followUp()`） |
| `POST /sessions/:sessionId/abort` | 中止当前执行（先取消挂起审批，再调用 `session.abort()`） |
| `POST /sessions/:sessionId/interactions` | 回复阻塞型审批或提问弹窗（按 `request_id` 唤醒内存 Promise） |
| `GET /skills` | 扫描 `~/.care/skills/`、`<workspace>/.agents/skills/` 与配置路径中的 `SKILL.md` |
| `GET / PUT /settings` | 本地模式读写 `~/.care/settings.json`（`api_key` 支持省略保留 / 传新值轮换 / 传 `null` 清除三态） |

---

## 4. 关键机制设计

### 4.1 单一数据库真相源（零 `.jsonl`）

[db-session-manager.ts](file:///Users/atri/DevLab/Agents/CARE/services/agent-runtime/src/store/db-session-manager.ts) 基于 `SessionManager.inMemory(workspaceDir)` 水合数据库中的 `session_entries`（保留完整 `id`、`parentId`、`timestamp` 与 `leaf_id` 树结构），并拦截 `SessionManager` 的持久化钩子，将每条新增的 `SessionEntry`（`message` / `compaction` / `model_change` / `thinking_level_change` / `branch_summary` / `custom` / `session_info` / `label`）按顺序写入数据库。

- **每次运行按需水合与释放**：发起 `prompt` 时从 `SessionStore` 水合会话，运行结束 `flush()` 落库后即 `dispose()`，天然免去配置指纹缓存、密钥轮换失效和空闲内存驻留问题。
- **MySQL / PostgreSQL 切换**：仅需实现异步 [SessionStore](file:///Users/atri/DevLab/Agents/CARE/services/agent-runtime/src/store/types.ts) 接口并在 [cli.ts](file:///Users/atri/DevLab/Agents/CARE/services/agent-runtime/src/cli.ts) 替换注入，上层运行时与前端零改动。

### 4.2 点分命名与零语义损失事件流

`RuntimeEvent` 信封为 `{ seq, timestamp, session_id, event }`：

- `pi-sdk` `session.subscribe()` 产出的全部原生 `AgentSessionEvent` 经 [event-mapper.ts](file:///Users/atri/DevLab/Agents/CARE/services/agent-runtime/src/agent/event-mapper.ts) 1:1 映射为 `domain.event` 点分命名（流式增量展开为 `text.delta` / `thinking.delta` / `toolcall.delta`，同时完整保留原始 `message` 与 `assistantMessageEvent`）；
- 运行时补充 4 类事件：`interaction.requested`、`interaction.resolved`、`extension.error` 与终态标记 `run.ended`。
- 内存中仅对活跃及最近少量会话保留有界事件缓冲，防止长任务内存膨胀；持久化历史全部直接查询 `GET /sessions/:sessionId/entries`。

### 4.3 崩溃恢复

服务启动时 `runtime.init()` 调用 `store.reconcileInterruptedSessions()`，将上次异常退出遗留的 `running` / `waiting_interaction` 会话重置为 `aborted`。由于每条完成的 `SessionEntry` 已实时落库，重新发送消息即可无缝续聊。
