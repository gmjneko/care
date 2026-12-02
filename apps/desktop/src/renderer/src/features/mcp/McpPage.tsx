import { Cpu, Puzzle, Server } from 'lucide-react'
import { useRuntimeStore } from '@renderer/stores/runtime-store'
import { ScrollArea } from '@renderer/ui/ScrollArea'

export function McpPage(): React.JSX.Element {
  const settings = useRuntimeStore((s) => s.settings)
  const connection = useRuntimeStore((s) => s.connection)
  const extensions = settings?.extensions ?? []

  return (
    <ScrollArea className="flex-1 px-8 py-7" contentClassName="mx-auto max-w-[820px] space-y-6">
      <div>
        <h1 className="text-heading font-semibold text-[var(--text-primary)]">
          MCP 与 Pi 扩展插件
        </h1>
        <p className="mt-1 text-ui text-[var(--text-secondary)]">
          运行时基于 TypeScript `pi-sdk`（`@earendil-works/pi-coding-agent`）进程内集成，支持通过
          `ExtensionFactory` 挂载工具审批、自定义工具与 MCP 桥接插件。
        </p>
      </div>

      <div className="rounded-2xl border border-[var(--border-card)] bg-[var(--bg-surface)] p-5">
        <div className="flex items-center gap-2 text-ui font-semibold text-[var(--text-primary)]">
          <Cpu className="h-4 w-4 text-[var(--text-secondary)]" strokeWidth={1.7} />
          <span>运行时引擎</span>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-ui text-[var(--text-secondary)]">
          <span className="rounded-full bg-[var(--bg-subtle)] px-2.5 py-0.5 font-mono text-code text-[var(--text-primary)]">
            pi-sdk
          </span>
          <span>状态：{connection?.status ?? 'stopped'}</span>
          <span>· 内置扩展：approval-gate</span>
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-card)] bg-[var(--bg-surface)] p-5">
        <div className="flex items-center gap-2 text-ui font-semibold text-[var(--text-primary)]">
          <Puzzle className="h-4 w-4 text-[var(--text-secondary)]" strokeWidth={1.7} />
          <span>已配置自定义 Pi 扩展（{extensions.length}）</span>
        </div>
        {extensions.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-[var(--border-card)] bg-[var(--bg-subtle)]/40 py-6 text-center text-ui text-[var(--text-muted)]">
            暂未配置外部 Pi 扩展（可在左下角「工作台设置」中添加扩展路径）
          </div>
        ) : (
          <div className="mt-3 space-y-1.5">
            {extensions.map((extPath) => (
              <div
                key={extPath}
                className="rounded-lg bg-[var(--bg-subtle)]/60 px-3 py-2 font-mono text-code text-[var(--text-primary)]"
              >
                {extPath}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-[var(--border-card)] bg-[var(--bg-surface)] p-5">
        <div className="flex items-center gap-2 text-ui font-semibold text-[var(--text-primary)]">
          <Server className="h-4 w-4 text-[var(--text-secondary)]" strokeWidth={1.7} />
          <span>MCP Servers</span>
        </div>
        <div className="mt-4 rounded-xl border border-dashed border-[var(--border-card)] bg-[var(--bg-subtle)]/40 py-8 text-center text-ui text-[var(--text-muted)]">
          后续将通过内置 `pi-sdk` MCP Extension 统一挂载本地 stdio 与企业 Streamable HTTP MCP Server
        </div>
      </div>
    </ScrollArea>
  )
}
