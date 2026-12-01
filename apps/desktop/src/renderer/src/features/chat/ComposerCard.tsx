import { useEffect, useRef, useState } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { ArrowUp, ChevronDown, Settings2, ShieldCheck, Square } from 'lucide-react'
import type { ThinkingLevel, TokenUsage } from '@renderer/sdk/runtime-types'
import { useRuntimeStore } from '@renderer/stores/runtime-store'
import { useSessionStore } from '@renderer/stores/session-store'
import { useWorkbenchStore } from '@renderer/stores/workbench-store'
import { cn } from '@renderer/ui/cn'
import {
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger
} from '@renderer/ui/Menu'

const THINKING_OPTIONS: Array<{ value: ThinkingLevel | null; label: string }> = [
  { value: null, label: '默认推理' },
  { value: 'off', label: '关闭推理' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' }
]

interface ComposerCardProps {
  isRunning?: boolean
  latestUsage?: TokenUsage | null
  placeholder?: string
  value?: string
  onValueChange?: (next: string) => void
  className?: string
}

export function ComposerCard({
  isRunning = false,
  latestUsage = null,
  placeholder,
  value,
  onValueChange,
  className
}: ComposerCardProps): React.JSX.Element {
  const [internalText, setInternalText] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const text = value !== undefined ? value : internalText
  const setText = (next: string): void => {
    if (onValueChange) onValueChange(next)
    else setInternalText(next)
  }

  const settings = useRuntimeStore((s) => s.settings)
  const connection = useRuntimeStore((s) => s.connection)

  const selectedProfile = useWorkbenchStore((s) => s.selectedProfile)
  const setSelectedProfile = useWorkbenchStore((s) => s.setSelectedProfile)
  const selectedThinkingLevel = useWorkbenchStore((s) => s.selectedThinkingLevel)
  const setSelectedThinkingLevel = useWorkbenchStore((s) => s.setSelectedThinkingLevel)
  const approvalEnabled = useWorkbenchStore((s) => s.approvalEnabled)
  const setApprovalEnabled = useWorkbenchStore((s) => s.setApprovalEnabled)
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen)

  const submitting = useSessionStore((s) =>
    Boolean(s.activeSessionId && s.submittingSessionIds[s.activeSessionId])
  )
  const submitPrompt = useSessionStore((s) => s.submitPrompt)
  const sendFollowUp = useSessionStore((s) => s.sendFollowUp)
  const sendSteer = useSessionStore((s) => s.sendSteer)
  const abortActiveTurn = useSessionStore((s) => s.abortActiveTurn)

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [text])

  const profileNames = Object.keys(settings?.profiles ?? {})
  const effectiveProfileName = selectedProfile ?? settings?.active_profile ?? null
  const effectiveProfileLabel = effectiveProfileName
    ? settings?.profiles[effectiveProfileName]?.model || effectiveProfileName
    : '默认模型'
  const defaultProfileModel = settings?.active_profile
    ? settings.profiles[settings.active_profile]?.model || settings.active_profile
    : null
  const selectedThinkingLabel =
    selectedThinkingLevel !== null
      ? (THINKING_OPTIONS.find((o) => o.value === selectedThinkingLevel)?.label ?? null)
      : null

  const selectModelWithThinking = (profile: string | null, level: ThinkingLevel | null): void => {
    setSelectedProfile(profile)
    setSelectedThinkingLevel(level)
  }

  const runtimeReady = connection?.status === 'ready' || connection?.status === 'attached'
  const canSubmit = runtimeReady && !submitting

  const effectivePlaceholder =
    placeholder ??
    (isRunning ? '执行中：Enter 排队，⌘/Ctrl+Enter 插话' : '描述任务，输入 / 调用技能')

  const handleSend = async (mode: 'normal' | 'steer' = 'normal'): Promise<void> => {
    const trimmed = text.trim()
    if (!trimmed || (!isRunning && !canSubmit)) return
    setText('')
    if (isRunning) {
      if (mode === 'steer') {
        await sendSteer(trimmed)
      } else {
        await sendFollowUp(trimmed)
      }
      return
    }
    await submitPrompt(trimmed)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      void handleSend(isRunning ? 'steer' : 'normal')
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSend('normal')
    }
  }

  const formatTokens = (n: number): string => {
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
    return String(n)
  }

  return (
    <div
      className={cn(
        'rounded-[20px] bg-[var(--bg-surface)] shadow-[var(--shadow-composer)] transition-shadow focus-within:shadow-[var(--shadow-composer-focus)]',
        className
      )}
    >
      <div className="px-4 pb-1.5 pt-3.5">
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={!runtimeReady || submitting}
          placeholder={runtimeReady ? effectivePlaceholder : '正在连接本地 Agent Runtime...'}
          className="max-h-[180px] min-h-[42px] w-full resize-none bg-transparent text-body text-black [-webkit-font-smoothing:auto] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-60"
        />
      </div>

      {/* Bottom control bar inside floating composer */}
      <div className="flex items-center justify-between gap-2 px-3 pb-3 pt-1">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setApprovalEnabled(!approvalEnabled)}
            title={
              approvalEnabled
                ? '已开启写入/命令审批门（Pi approval-gate 扩展）'
                : '自动放行工具调用（点击开启写入/命令审批）'
            }
            className={cn(
              'inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-ui font-normal transition-colors',
              approvalEnabled
                ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            )}
          >
            <ShieldCheck className="h-4 w-4" strokeWidth={1.7} />
            <span>{approvalEnabled ? '需要审批' : '自动执行'}</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {/* Compact token usage indicator */}
          {latestUsage && (latestUsage.total_tokens ?? 0) > 0 && (
            <span
              title={`输入 ${latestUsage.input_tokens ?? 0} · 输出 ${latestUsage.output_tokens ?? 0} · 缓存命中 ${latestUsage.cached_input_tokens ?? 0}`}
              className="hidden items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2.5 py-0.5 text-caption text-[var(--text-muted)] sm:inline-flex"
            >
              {formatTokens(latestUsage.total_tokens ?? 0)} tok
            </span>
          )}

          {/* Model Profile selector with per-model thinking intensity submenu */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                className="group inline-flex h-8 max-w-[260px] cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-ui font-normal text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] data-[state=open]:bg-[var(--bg-hover)]"
              >
                <span className="truncate">{effectiveProfileLabel}</span>
                {selectedThinkingLabel && (
                  <span className="shrink-0 text-[var(--text-secondary)]">
                    · {selectedThinkingLabel}
                  </span>
                )}
                <ChevronDown className="care-chevron h-3.5 w-3.5 shrink-0 text-[var(--text-primary)] group-data-[state=open]:rotate-180" />
              </button>
            </DropdownMenu.Trigger>
            <MenuContent align="end" className="min-w-[220px]">
              <MenuSub>
                <MenuSubTrigger
                  label={`使用默认配置${defaultProfileModel ? `（${defaultProfileModel}）` : ''}`}
                  selected={selectedProfile === null}
                />
                <MenuSubContent>
                  <MenuLabel>推理强度</MenuLabel>
                  {THINKING_OPTIONS.map((opt) => (
                    <MenuItem
                      key={String(opt.value)}
                      label={opt.label}
                      selected={selectedProfile === null && selectedThinkingLevel === opt.value}
                      onSelect={() => selectModelWithThinking(null, opt.value)}
                    />
                  ))}
                </MenuSubContent>
              </MenuSub>

              {profileNames.map((name) => {
                const prof = settings!.profiles[name]
                return (
                  <MenuSub key={name}>
                    <MenuSubTrigger
                      label={name}
                      description={prof.model}
                      selected={selectedProfile === name}
                    />
                    <MenuSubContent>
                      <MenuLabel>推理强度</MenuLabel>
                      {THINKING_OPTIONS.map((opt) => (
                        <MenuItem
                          key={String(opt.value)}
                          label={opt.label}
                          selected={selectedProfile === name && selectedThinkingLevel === opt.value}
                          onSelect={() => selectModelWithThinking(name, opt.value)}
                        />
                      ))}
                    </MenuSubContent>
                  </MenuSub>
                )
              })}
              <MenuSeparator />
              <MenuItem
                icon={<Settings2 className="h-4 w-4" strokeWidth={1.65} />}
                label="管理模型配置..."
                muted
                onSelect={() => setSettingsOpen(true)}
              />
            </MenuContent>
          </DropdownMenu.Root>

          {/* Running controls: Steer + Stop OR Idle Send button */}
          {isRunning ? (
            <div className="flex items-center gap-1">
              {text.trim() && (
                <button
                  type="button"
                  onClick={() => void handleSend('steer')}
                  title="立即插话纠偏 (⌘/Ctrl+Enter)"
                  className="inline-flex h-8 items-center rounded-full bg-[var(--bg-subtle)] px-3 text-ui font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-active)]"
                >
                  插话
                </button>
              )}
              <button
                type="button"
                onClick={() => void abortActiveTurn()}
                title="中止当前执行"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] transition-all hover:opacity-85 active:scale-95"
              >
                <Square className="h-3 w-3 fill-current" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void handleSend('normal')}
              disabled={!canSubmit || !text.trim()}
              title="发送 (Enter)"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] transition-all hover:opacity-85 active:scale-95 disabled:bg-[#d7d7d2] disabled:text-white disabled:active:scale-100"
            >
              <ArrowUp className="h-4 w-4" strokeWidth={2} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
