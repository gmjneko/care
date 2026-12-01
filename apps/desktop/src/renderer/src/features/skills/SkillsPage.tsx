import { useEffect } from 'react'
import { FolderSearch, RefreshCw, Sparkles } from 'lucide-react'
import { useRuntimeStore } from '@renderer/stores/runtime-store'
import { useWorkbenchStore } from '@renderer/stores/workbench-store'
import { ScrollArea } from '@renderer/ui/ScrollArea'

export function SkillsPage(): React.JSX.Element {
  const selectedWorkspaceDir = useWorkbenchStore((s) => s.selectedWorkspaceDir)
  const skills = useRuntimeStore((s) => s.skills)
  const refreshSkills = useRuntimeStore((s) => s.refreshSkills)

  useEffect(() => {
    void refreshSkills(selectedWorkspaceDir)
  }, [selectedWorkspaceDir, refreshSkills])

  return (
    <ScrollArea className="flex-1 px-8 py-7" contentClassName="mx-auto max-w-[820px] space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-heading font-semibold text-[var(--text-primary)]">Skill 管理</h1>
          <p className="mt-1 text-ui text-[var(--text-secondary)]">
            自动扫描并加载 `~/.care/skills/` 与当前工作区 `.agents/skills/` 下的 `SKILL.md`
            技能，通过 `pi-sdk` 的 `DefaultResourceLoader` 注入会话。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshSkills(selectedWorkspaceDir)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-card)] bg-[var(--bg-surface)] px-3 py-1.5 text-ui font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>刷新</span>
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-[var(--border-card)] bg-[var(--bg-surface)] p-4">
          <div className="flex items-center gap-2 text-ui font-medium text-[var(--text-primary)]">
            <Sparkles className="h-4 w-4 text-[var(--text-secondary)]" strokeWidth={1.7} />
            <span>全局个人技能目录</span>
          </div>
          <div className="mt-2 rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1.5 font-mono text-code text-[var(--text-secondary)]">
            ~/.care/skills/
          </div>
          <p className="mt-2 text-caption text-[var(--text-muted)]">
            放置跨项目复用的个人技能（每个子目录包含一份 `SKILL.md`）。
          </p>
        </div>

        <div className="rounded-2xl border border-[var(--border-card)] bg-[var(--bg-surface)] p-4">
          <div className="flex items-center gap-2 text-ui font-medium text-[var(--text-primary)]">
            <FolderSearch className="h-4 w-4 text-[var(--text-secondary)]" strokeWidth={1.7} />
            <span>当前工作区技能目录</span>
          </div>
          <div className="mt-2 truncate rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1.5 font-mono text-code text-[var(--text-secondary)]">
            {selectedWorkspaceDir
              ? `${selectedWorkspaceDir}/.agents/skills/`
              : '<未选择工作区>/.agents/skills/'}
          </div>
          <p className="mt-2 text-caption text-[var(--text-muted)]">
            与团队代码仓一同版本化管理，打开会话时自动注入。
          </p>
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-card)] bg-[var(--bg-surface)] p-5">
        <div className="text-ui font-semibold text-[var(--text-primary)]">
          已发现技能（{skills.length}）
        </div>
        {skills.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-[var(--border-card)] bg-[var(--bg-subtle)]/40 py-8 text-center text-ui text-[var(--text-muted)]">
            当前目录下未发现 `SKILL.md` 技能
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            {skills.map((skill) => (
              <div
                key={skill.path}
                className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-code font-semibold text-[var(--text-primary)]">
                    {skill.name}
                  </span>
                  <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-caption text-[var(--text-secondary)]">
                    {skill.source}
                  </span>
                </div>
                {skill.description && (
                  <p className="mt-1 text-ui text-[var(--text-secondary)]">{skill.description}</p>
                )}
                <div className="mt-1 truncate font-mono text-caption text-[var(--text-muted)]">
                  {skill.path}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </ScrollArea>
  )
}
