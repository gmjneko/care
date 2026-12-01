# CARE Agent Runtime 详细设计文档（TypeScript + Hono + `pi-sdk`）

> **文档状态**：已落地（`services/agent-runtime` v0.1.0）  
> **关联文档**：[总体架构设计文档](../architecture.md) · [桌面端前端架构设计](../desktop/desktop-frontend-design.md)

---

## 1. 设计目标与技术选型

`services/agent-runtime` 是 CARE 的同构 AI Agent 执行服务，采用 **TypeScript + Node.js 22+ + Hono + Node 原生 `node:sqlite` + `@mariozechner/pi-coding-agent` (`pi-sdk`)** 构建：

1. **零子进程胶水**：进程内直接调用 `pi-sdk` 的 `createAgentSession()`，取消 `pi --mode rpc` 子进程管理、JSONL 字节分帧、临时 `models.json` 目录与跨平台进程树回收。
2. **极简领域模型**：以 **`Session`** 作为唯一顶层资源（事件信封携带轻量 `turn_id` 用于归组每轮对话，以及会话级单调 `seq`），无 Workflow 图引擎与冗余 `Run` 资源层。未来多智能体（Subagent / Agent Team）可直接以多个关联 `Session` 并行建模。
3. **原生插件化**：通过 `DefaultResourceLoader` 的 `extensionFactories`（代码级内联工厂）与 `additionalExtensionPaths`（外部 `.ts/.js` 路径）无缝接入工具审批、MCP 与自定义扩展。
4. **可插拔双层存储**：应用元数据与非瞬时事件通过 `RuntimeStore`（默认 `node:sqlite`）存储，Pi 原始会话树通过 `PiSessionHistoryStore` 抽象，当前默认落盘 `~/.care/sessions/*.jsonl`（策略 A），为云端统一入库（策略 B）预留干净接缝。

---

## 2. 模块结构

```text
services/agent-runtime/
├── package.json
├── src/
│   ├── cli.ts                       # CLI 与 @hono/node-server 启动入口、SIGINT/SIGTERM 优雅退出
│   ├── config.ts                    # MODE=local|cloud、HOST/PORT、RUNTIME_AUTH_TOKEN、CORS 配置解析
│   ├── server.ts                    # Hono 路由、Bearer 鉴权中间件、Zod 脱敏错误处理、SSE 流式推送
│   ├── errors.ts                    # 显式 HTTP 领域异常（400 / 401 / 404 / 409）
│   ├── paths.ts                     # ~/.care/ 路径约定（支持 CARE_HOME 覆盖）
│   ├── redaction.ts                 # Bearer / URL 凭据 / sk- Key / JSON 密钥脱敏与截断
│   ├── settings.ts                  # ~/.care/settings.json 原子读写（0600）与 api_key 三态合并
│   ├── skills.ts                    # 复用 pi-sdk loadSkillsFromDir() 的只读 SKILL.md 发现
│   ├── runtime/
│   │   ├── session-pool.ts          # HotSessionPool：热 AgentSession 缓存、配置/密钥指纹与 TTL 回收
│   │   ├── session-stream.ts        # SessionStreamHub：会话级单调 seq 分配、当前 Turn 缓冲与多订阅 SSE 扇出
│   │   └── session-service.ts       # SessionService：并发占坑、配置与云端安全校验、协调 Pool / StreamHub / Store
│   ├── pi/
│   │   ├── session-factory.ts       # 组装 AuthStorage / ModelRegistry / DefaultResourceLoader / AgentSession
│   │   ├── event-bridge.ts          # PiEventNormalizer：AgentSessionEvent -> Canonical RuntimeEventPayload
│   │   ├── ui-bridge.ts             # PiUiBridge：ExtensionUIContext -> 内存 Promise HITL 交互挂起/放行
│   │   └── extensions/
│   │       ├── index.ts             # 统一内置扩展装配点（CareExtensionContext / CareTurnFlags）
│   │       └── approval-gate.ts     # 内置扩展：拦截 bash / edit / write 工具调用并触发人工审批
│   └── storage/
│       ├── types.ts                 # RuntimeStore & PiSessionHistoryStore 抽象接口
│       ├── sqlite-store.ts          # SqliteRuntimeStore（Node 原生 node:sqlite + WAL）
│       └── file-history-store.ts    # FileSessionHistoryStore（策略 A：~/.care/sessions/*.jsonl）
└── tests/
    ├── e2e/runtime.e2e.test.ts      # 真实 HTTP/SSE + node:sqlite + pi-sdk + 本地 Fake OpenAI SSE Server 端到端测试
    └── unit/pure-helpers.test.ts    # 工具增量切片、凭据脱敏与失败分类失败模式测试
```

---

## 3. HTTP + SSE 接口契约

所有契约类型与 Zod 校验定义在共享包 [packages/protocol](file:///Users/atri/DevLab/Agents/CARE/packages/protocol/src/index.ts) 中。除 `/healthz` 外，全部接口在配置 `RUNTIME_AUTH_TOKEN` 时强制校验 `Authorization: Bearer <token>`。

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /healthz` | 健康探活（返回 `mode`、`version`、`engine: "pi-sdk"`） |
| `GET /sessions` | 会话列表（支持 `workspace_dir`、`limit` 过滤） |
| `GET /sessions/:sessionId` | 查询单个会话最新摘要（`status`、`last_seq` 等） |
| `DELETE /sessions/:sessionId` | 删除空闲会话并同步清理其持久化历史 |
| `GET /sessions/:sessionId/events` | 获取会话已持久化的非瞬时 `RuntimeEvent[]`（支持 `?after_seq=`，供前端回放） |
| `GET /sessions/:sessionId/stream` | SSE 实时事件流，支持 `after_seq` / `Last-Event-ID` 断点续传与 `: keepalive` 心跳 |
| `POST /sessions/:sessionId/prompt` | 向会话发起一轮对话（首次自动建会话，续聊可省略 `workspace_dir`，返回 `202` `{ session_id, turn_id, status, last_seq }`） |
| `POST /sessions/:sessionId/steer` | 运行中插话纠偏（直接调用 `session.steer()`） |
| `POST /sessions/:sessionId/follow-up` | 运行中排队追加消息（直接调用 `session.followUp()`） |
| `POST /sessions/:sessionId/abort` | 中止当前执行（先取消挂起审批，再调用 `session.abort()`） |
| `POST /sessions/:sessionId/interactions` | 回复阻塞型审批或提问弹窗（按 `request_id` 唤醒内存 Promise） |
| `GET /skills` | 扫描 `~/.care/skills/`、`<workspace>/.agents/skills/` 与配置路径中的 `SKILL.md` |
| `GET / PUT /settings` | 本地模式读写 `~/.care/settings.json`（`api_key` 支持省略保留 / 传新值轮换 / 传 `null` 清除三态） |

---

## 4. 关键机制设计

### 4.1 统一事件流与双通道分离

`RuntimeEvent` 信封包含 `{ seq, timestamp, session_id, turn_id, is_ephemeral, payload }`（`seq` 在单个会话内全局单调递增）：

- **瞬时增量事件（`is_ephemeral = true`）**：`text.delta`、`thinking.delta`、`tool.output_delta`。仅通过 SSE 实时推送，**不写入 `care_session_events` 表**。
- **持久化权威事件（`is_ephemeral = false`）**：`turn.started`、`turn.completed`、`runtime.error`、`message.completed`、`tool.started`、`tool.completed`、`compaction`、`retry`、`usage.updated`、`interaction.request`、`interaction.resolved`。全量落盘 SQLite，保障刷新与重启后前后端回放一致。

### 4.2 内存凭据注入与热会话复用

- 当请求传入自定义 `endpoint` 或命中本地 Profile 时，`PiSessionFactory` 使用 `AuthStorage.inMemory()` + `ModelRegistry.inMemory(authStorage)` 动态注册模型，**零临时文件、零明文密钥落盘**。
- `HotSessionPool` 按 `session_id` 缓存活跃 `ManagedPiSession`（默认 15 分钟空闲 TTL 自动 `dispose()`）。若模型、API Key 哈希、工作目录、工具策略或扩展列表发生变化，配置指纹自动失效并基于持久化历史重建会话。

### 4.3 内置插件与热审批闭环

- `DefaultResourceLoader` 默认设置 `noExtensions: true` 防止宿主机 `~/.pi/agent/extensions` 意外污染，仅显式挂载 CARE 内置 `extensionFactories` 与用户配置的扩展路径。
- 内置 `approval-gate` 监听 `pi.on('tool_call')`：当本轮对话开启 `approval_enabled: true` 且命中 `bash` / `edit` / `write` 时，经 `PiUiBridge` 发出 `interaction.request(kind="approval", tool_name, arguments)` 并挂起当前工具调用 Promise；用户批准后原地放行，拒绝则向模型返回 `{ block: true, reason }` 并由模型自行调整方案。

### 4.4 存储抽象与策略 B 演进路径

`PiSessionHistoryStore` 定义三个方法：`open({ sessionId, workspaceDir, existingRef })`、`flush?({ sessionId, historyRef, sessionManager })` 与 `delete?({ sessionId, historyRef })`：

- **策略 A（当前默认）**：`FileSessionHistoryStore` 经 `SessionManager.create/open` 读写 `~/.care/sessions/*.jsonl`。
- **策略 B（云端演进）**：新建实现类，在 `open()` 中用 `SessionManager.inMemory()` 从 SQLite / PostgreSQL / OSS 还原历史 entries，在 `flush()` 中将更新后的 entries 写回统一存储，上层 `SessionService` 与 `PiSessionFactory` **零改动**。

### 4.5 崩溃恢复

`SessionService` 启动时调用 `store.reconcileInterruptedSessions()`：自动将上次异常退出遗留的 `running` / `waiting_interaction` 会话置为 `aborted` 并补记终态事件。由于 Pi 历史已持久化，用户重新打开会话发送下一句即可无缝继续。

---

## 5. 测试策略

遵循仓库 `e2e-first-testing` 规范：

- **外部边界替身**：`tests/e2e/runtime.e2e.test.ts` 启动本地真实 HTTP Fake OpenAI SSE Server，通过生产 `endpoint.base_url` 注入，完整走通 `Hono HTTP/SSE -> SessionService -> PiSessionFactory -> pi-sdk -> 真实文件系统工具 -> approval-gate 扩展 -> node:sqlite -> ~/.care/sessions/*.jsonl`。
- **纯算法失败模式测试**：`tests/unit/pure-helpers.test.ts` 覆盖工具滚动输出增量切片、各类密钥脱敏与错误分类。
