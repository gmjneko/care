# CARE 双模 AI Agent 工作台 — 总体架构设计文档

> **文档状态**：v2.0（纯 TypeScript + `pi-sdk` 精简架构，已落地本地闭环）  
> **适用范围**：桌面端（Electron / React / TypeScript）、Agent 运行时（Node.js / Hono / `pi-sdk`）、后续云端控制面演进

---

## 1. 项目定位与架构取舍

CARE 是一套面向本地高效创作与未来企业云端托管的 **双模 AI Agent 工作台**。

在 v2.0 重构中，系统主动做了结构性减法：

1. **极简单一顶层模型（`Session`）**：移除重型 Workflow / LangGraph 编排层与多余的 `Run` 顶层资源，回归以 **`Session`（单 Agent 上下文会话）** 为唯一顶层资源的极简模型（事件信封仅用轻量 `turn_id` 区分每轮对话与会话内单调 `seq`）。未来支持 Subagent 或 Agent Team 多智能体协作时，本质上就是多个关联 `Session` 并行协作。
2. **全栈 TypeScript Monorepo**：前端、协议与 `services/agent-runtime` 统一采用 TypeScript + `pnpm` 管理，直接共享 `@care/protocol`（Zod Schema + TS 类型），彻底消除 Python 打包与跨语言契约同步开销。
3. **进程内 `pi-sdk` 集成**：以 `@mariozechner/pi-coding-agent` SDK 替代 `pi --mode rpc` 子进程 JSONL 通信，原生获得 **代码级 TS 插件（`ExtensionFactory`）**、**纯内存密钥注入（`AuthStorage.inMemory`）**、**纯内存 Promise 热审批（`ExtensionUIContext`）** 与 **可插拔会话存储抽象（`PiSessionHistoryStore`）**。

---

## 2. 总体架构总览

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                        客户端层 (apps/desktop 等)                           │
│   Electron Renderer (React + Zustand + Shell/Features 注册表)               │
│          │ HTTP + SSE (Bearer Token)         │ Preload IPC (白名单)         │
│          ▼                                   ▼                             │
│   RuntimeClient (@care/protocol)      Electron Main Process                │
│          │                            ├─ SidecarManager (ELECTRON_RUN_AS_NODE)
│          │                            └─ 本地 Git Diff / 文件预览 / 外部 IDE │
└──────────┼─────────────────────────────────────────────────────────────────┘
           │ 127.0.0.1:<随机端口> (本地)  或  HTTPS/SSE (云端沙箱)
           ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                同构 Agent 运行时 (services/agent-runtime)                   │
│   TypeScript + Node.js 22+ + Hono HTTP/SSE                                 │
│   ├─ SessionService（单 Session 串行锁、热会话池、Turn 生命周期与 SSE 扇出）  │
│   ├─ PiSessionFactory（pi-sdk: createAgentSession / DefaultResourceLoader） │
│   │    ├─ 内置扩展：approval-gate（后续扩展 MCP / 上下文 / 子 Agent 工具）     │
│   │    ├─ PiEventNormalizer（AgentSessionEvent -> Canonical RuntimeEvent）  │
│   │    └─ PiUiBridge（ExtensionUIContext -> 内存 Promise 审批/提问）         │
│   └─ 可插拔存储层 (storage/)                                                 │
│        ├─ RuntimeStore：默认 Node 原生 node:sqlite（sessions + events）      │
│        └─ PiSessionHistoryStore：本地策略 A (~/.care/sessions/*.jsonl)       │
│                                  云端策略 B (预留接口，统一落 DB/OSS)         │
└────────────────────────────────────────────────────────────────────────────┘
```

### 2.1 三大核心边界

| 模块 | 职责定位 | 严守边界 |
| :--- | :--- | :--- |
| **`packages/protocol`** | 唯一协议真相源（Zod Schema + TS 类型） | 零运行时副作用；`apps/desktop` 与 `services/agent-runtime` 直接引用，后续对接企业后端时再按需导出 JSON Schema。 |
| **`services/agent-runtime`** | 无 UI 依赖的同构 HTTP + SSE Agent 服务 | 本地以 Electron 内置 Node（`ELECTRON_RUN_AS_NODE=1`）拉起单进程 Sidecar，云端直接以精简 `node:22-slim` 容器运行。 |
| **`apps/desktop`** | macOS/Windows 桌面工作台壳层与交互 UI | Renderer 严禁直接触碰 Node/FS；壳层（`shell/`）与业务功能（`features/`）通过三大声明式注册表彻底解耦。 |

---

## 3. 仓库目录结构

```text
CARE/
├── package.json                       # 根目录统一脚本 (dev / check / test / build)
├── pnpm-workspace.yaml                # apps/*, packages/*, services/*
├── docs/
│   ├── architecture.md                # 总体架构（本文档）
│   ├── agent-runtime/
│   │   └── agent-runtime-design.md    # TS agent-runtime 与 pi-sdk 详细设计
│   └── desktop/
│       └── desktop-frontend-design.md # Electron 桌面端前端架构与界面设计
├── packages/
│   └── protocol/                      # @care/protocol: 事件、Session/Settings/Skill 契约
├── services/
│   └── agent-runtime/                 # @care/agent-runtime: Hono + node:sqlite + pi-sdk
└── apps/
    └── desktop/                       # @care/desktop: Electron + React + Tailwind v4
```

---

## 4. 本地数据目录与存储演进

本地数据默认统一收口在 `~/.care/`（支持 `CARE_HOME` 环境变量覆盖）：

```text
~/.care/
├── settings.json        # 本地模型 Profile、自定义 Skills 与 Pi 扩展路径（POSIX 0600 原子写入）
├── care.sqlite          # Node 原生 node:sqlite (WAL)：care_sessions 元数据与非瞬时事件日志
├── sessions/            # 策略 A：Pi 原生树状会话历史 *.jsonl
└── skills/              # 用户全局个人 SKILL.md 目录
```

### 本地 → 云端存储演进接缝

* **应用元数据与事件（`RuntimeStore`）**：本地使用 `SqliteRuntimeStore`（零 C++ 编译依赖），云端可无缝切换为 PostgreSQL / 控制面 API 实现。
* **Pi 对话历史（`PiSessionHistoryStore`）**：
  * **当前策略 A（`FileSessionHistoryStore`）**：直接由 `pi-sdk` `SessionManager.open/create` 落盘到 `~/.care/sessions/*.jsonl`，100% 兼容原生树状分支与压缩。
  * **未来云端策略 B（已预留 `open / flush / delete` 接口）**：通过 `SessionManager.inMemory()` 接管会话树，在每次 Turn 结束后由 `flush()` 将 entries 统一写入数据库或对象存储，彻底消除散落 `.jsonl` 文件并支持 Local ↔ Cloud 跨端无缝迁移。

---

## 5. 演进路线

1. **Phase 1（已完成）**：纯 TS Monorepo、`@care/protocol`、`services/agent-runtime`（Hono + `node:sqlite` + `pi-sdk` + `approval-gate` 扩展 + Skill 发现 + 端到端测试）与 `apps/desktop` 本地工作台全链路闭环。
2. **Phase 2（插件与工具生态）**：在 `services/agent-runtime/src/pi/extensions/` 落地内置 MCP 桥接扩展（支持本地 stdio 与远程 Streamable HTTP MCP）、自定义工具与桌面端 Skill/MCP 可视化配置管理。
3. **Phase 3（云端托管与团队协同）**：实现策略 B `PiSessionHistoryStore` 与云端 `RuntimeStore`，对接企业控制面（鉴权、AI Gateway、云端隔离容器与移动端/IM 审批卡片）。
