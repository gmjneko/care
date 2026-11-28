import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Pencil,
  ShieldAlert,
  X
} from 'lucide-react'
import type { InteractionRequestEvent, PendingInterrupt } from '@renderer/sdk/runtime-types'
import { useSessionStore } from '@renderer/stores/session-store'
import { cn } from '@renderer/ui/cn'

interface InteractionBannerProps {
  liveInteractions: Array<{ nodeId: string | null; request: InteractionRequestEvent }>
  pendingInterrupts: PendingInterrupt[]
  resumable: boolean
  children: ReactNode
}

interface UnifiedOption {
  id: string
  label: string
  description?: string
  recommended?: boolean
  onSelect: () => void
}

interface UnifiedCard {
  id: string
  kind: 'approval' | 'user_input' | 'awaiting_input' | 'recovery'
  title: string
  subtitle?: string
  badge?: string
  toolPreview?: {
    name: string
    arguments?: Record<string, unknown> | null
  }
  options: UnifiedOption[]
  inputPlaceholder: string
  submitLabel: string
  onSubmitCustom: (text: string) => void
  skipLabel?: string
  onSkip?: () => void
}

/**
 * Bottom-docked HITL interaction card that overlays the composer slot for:
 * - Blocking tool/permission approvals (hot & cold)
 * - Agent user_input questions (select & free text)
 * - Interactive workflow gates (e.g., plan_and_execute planner awaiting_input)
 * - Suspended / failed / crashed resumable checkpoints
 */
export function InteractionBanner({
  liveInteractions,
  pendingInterrupts,
  resumable,
  children
}: InteractionBannerProps): React.JSX.Element {
  const [customText, setCustomText] = useState('')
  const [pageIndex, setPageIndex] = useState(0)
  const [activeSelection, setActiveSelection] = useState<{ cardId: string; index: number } | null>(
    null
  )
  const [collapsedSignature, setCollapsedSignature] = useState<string | null>(null)
  const [answeredRequestIds, setAnsweredRequestIds] = useState<Record<string, true>>({})
  const inputRef = useRef<HTMLInputElement | null>(null)

  const submitting = useSessionStore((s) => s.submitting)
  const completeAwaitingNode = useSessionStore((s) => s.completeAwaitingNode)
  const resumeWithPrompt = useSessionStore((s) => s.resumeWithPrompt)
  const respondInteraction = useSessionStore((s) => s.respondInteraction)
  const discardActiveThread = useSessionStore((s) => s.discardActiveThread)

  const cards = useMemo<UnifiedCard[]>(() => {
    const buildInteractionCard = (
      request: InteractionRequestEvent,
      nodeId: string | null,
      prefix: string
    ): UnifiedCard => {
      const respond = (
        decision: 'approve' | 'deny' | 'cancel',
        value?: string,
        feedback?: string
      ): void => {
        setAnsweredRequestIds((prev) => ({ ...prev, [request.request_id]: true }))
        void respondInteraction(
          {
            request_id: request.request_id,
            decision,
            value: value ?? null,
            feedback: feedback ?? null
          },
          nodeId ?? undefined
        )
        setCustomText('')
      }

      if (request.kind === 'user_input') {
        const opts = (request.options ?? []).map<UnifiedOption>((opt, idx) => ({
          id: `${request.request_id}:opt:${idx}`,
          label: opt,
          recommended: idx === 0,
          onSelect: () => respond('approve', opt)
        }))
        return {
          id: `${prefix}:${request.request_id}`,
          kind: 'user_input',
          title: request.title || request.message || '需要你的输入',
          subtitle: request.title && request.message ? request.message : undefined,
          badge: nodeId ?? undefined,
          options: opts,
          inputPlaceholder: opts.length > 0 ? '或输入自定义回答...' : '输入你的回复...',
          submitLabel: '提交',
          onSubmitCustom: (text) => respond('approve', text),
          skipLabel: '跳过',
          onSkip: () => respond('cancel')
        }
      }

      return {
        id: `${prefix}:${request.request_id}`,
        kind: 'approval',
        title: request.title || '操作审批请求',
        subtitle: request.message || undefined,
        badge: nodeId ?? undefined,
        toolPreview: request.tool_name
          ? { name: request.tool_name, arguments: request.arguments }
          : undefined,
        options: [
          {
            id: `${request.request_id}:approve`,
            label: '批准执行',
            description: request.tool_name
              ? `允许调用工具 ${request.tool_name} 并继续运行`
              : '同意当前操作并继续运行',
            recommended: true,
            onSelect: () => respond('approve')
          },
          {
            id: `${request.request_id}:deny`,
            label: '拒绝本次操作',
            description: '阻止执行，让 Agent 重新调整方案',
            onSelect: () => respond('deny')
          }
        ],
        inputPlaceholder: '否，并告诉 Agent 应该如何做得不同',
        submitLabel: '发送',
        onSubmitCustom: (text) => respond('deny', undefined, text)
      }
    }

    // 1. Live blocking interactions (hot path)
    const activeLive = liveInteractions.filter(
      (item) => !answeredRequestIds[item.request.request_id]
    )
    if (activeLive.length > 0) {
      return activeLive.map((item) => buildInteractionCard(item.request, item.nodeId, 'live'))
    }

    if (!resumable || pendingInterrupts.length === 0) {
      return []
    }

    // 2. Cold paused interrupts
    return pendingInterrupts.map<UnifiedCard>((intr, idx) => {
      if (intr.interaction) {
        return buildInteractionCard(intr.interaction, intr.node_id, `cold:${idx}`)
      }

      if (intr.kind === 'awaiting_input') {
        const isPlanner = intr.node_id === 'planner'
        return {
          id: `awaiting:${intr.interrupt_id ?? intr.node_id}:${idx}`,
          kind: 'awaiting_input',
          title: isPlanner ? '规划阶段等待确认' : `节点「${intr.node_id}」等待继续或收口`,
          options: [
            {
              id: 'confirm',
              label: isPlanner ? '确认计划并开始执行' : '完成当前阶段',
              description: isPlanner
                ? '锁定当前方案并自动进入执行阶段'
                : '确认当前节点输出并推进工作流',
              recommended: true,
              onSelect: () => {
                setCustomText('')
                void completeAwaitingNode()
              }
            },
            {
              id: 'discard',
              label: '放弃本轮',
              description: '结束当前等待状态，不再继续执行',
              onSelect: () => {
                setCustomText('')
                void discardActiveThread()
              }
            }
          ],
          inputPlaceholder: isPlanner
            ? '提出修改意见，继续打磨计划...'
            : '输入补充指令，继续微调当前阶段...',
          submitLabel: '发送',
          onSubmitCustom: (text) => {
            setCustomText('')
            void resumeWithPrompt(text)
          }
        }
      }

      return {
        id: `recovery:${intr.interrupt_id ?? intr.node_id}:${idx}`,
        kind: 'recovery',
        title: `任务在节点「${intr.node_id}」暂停`,
        subtitle: intr.failure?.message || '已保留断点与会话现场，可一键恢复继续执行或放弃本轮。',
        badge: intr.kind,
        options: [
          {
            id: 'resume',
            label: '恢复继续',
            description: '从当前断点恢复会话现场并继续执行',
            recommended: true,
            onSelect: () => {
              setCustomText('')
              void resumeWithPrompt('')
            }
          },
          {
            id: 'discard',
            label: '放弃并收口',
            description: '清理当前挂起状态并结束本轮任务',
            onSelect: () => {
              setCustomText('')
              void discardActiveThread()
            }
          }
        ],
        inputPlaceholder: '可选：补充指令后恢复执行...',
        submitLabel: '恢复',
        onSubmitCustom: (text) => {
          setCustomText('')
          void resumeWithPrompt(text)
        }
      }
    })
  }, [
    liveInteractions,
    answeredRequestIds,
    resumable,
    pendingInterrupts,
    respondInteraction,
    completeAwaitingNode,
    discardActiveThread,
    resumeWithPrompt
  ])

  const cardsSignature = cards.map((c) => c.id).join('|')
  const isCollapsed = collapsedSignature !== null && collapsedSignature === cardsSignature
  const safePageIndex = cards.length > 0 ? Math.min(pageIndex, cards.length - 1) : 0
  const current = cards[safePageIndex] ?? null

  const activeIdx =
    current && activeSelection?.cardId === current.id
      ? Math.min(activeSelection.index, Math.max(0, current.options.length - 1))
      : 0

  // Keyboard navigation (1-9 quick pick, ↑/↓ move, Enter confirm, ←/→ page, Esc collapse)
  useEffect(() => {
    if (!current || isCollapsed || submitting) return

    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      const inEditable =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)

      if (e.key === 'Escape') {
        e.preventDefault()
        setCollapsedSignature(cardsSignature)
        return
      }

      if (inEditable) return

      if (e.key === 'ArrowDown' && current.options.length > 0) {
        e.preventDefault()
        setActiveSelection({
          cardId: current.id,
          index: (activeIdx + 1) % current.options.length
        })
        return
      }
      if (e.key === 'ArrowUp' && current.options.length > 0) {
        e.preventDefault()
        setActiveSelection({
          cardId: current.id,
          index: (activeIdx - 1 + current.options.length) % current.options.length
        })
        return
      }
      if (e.key === 'Enter' && current.options[activeIdx]) {
        e.preventDefault()
        current.options[activeIdx].onSelect()
        return
      }
      if (e.key === 'ArrowLeft' && cards.length > 1) {
        e.preventDefault()
        setPageIndex((prev) => (prev - 1 + cards.length) % cards.length)
        return
      }
      if (e.key === 'ArrowRight' && cards.length > 1) {
        e.preventDefault()
        setPageIndex((prev) => (prev + 1) % cards.length)
        return
      }

      if (!e.metaKey && !e.ctrlKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const picked = Number.parseInt(e.key, 10) - 1
        if (current.options[picked]) {
          e.preventDefault()
          current.options[picked].onSelect()
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [current, isCollapsed, submitting, activeIdx, cards.length, cardsSignature])

  if (!current) {
    return <>{children}</>
  }

  // Collapsed state: slim restore bar above normal composer
  if (isCollapsed) {
    return (
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setCollapsedSignature(null)}
          className="care-fade-up flex w-full cursor-pointer items-center justify-between gap-3 rounded-[14px] border border-[var(--border-card)] bg-[var(--bg-surface)] px-4 py-2 text-left text-ui text-[var(--text-primary)] shadow-xs transition-colors hover:bg-[var(--bg-hover)]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-primary)]" />
            <span className="truncate font-medium">{current.title}</span>
            {cards.length > 1 && (
              <span className="shrink-0 text-caption text-[var(--text-muted)]">
                共 {cards.length} 项待处理
              </span>
            )}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-caption text-[var(--text-secondary)]">
            <span>展开处理</span>
            <ChevronUp className="h-3.5 w-3.5" />
          </span>
        </button>
        {children}
      </div>
    )
  }

  const trimmedCustom = customText.trim()

  const handleSubmitCustom = (): void => {
    if (!trimmedCustom || submitting) return
    current.onSubmitCustom(trimmedCustom)
  }

  return (
    <div className="care-fade-up rounded-[20px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] shadow-[var(--shadow-composer)]">
      {/* Header: title + optional pager + minimize */}
      <div className="flex items-start justify-between gap-3 px-5 pb-2.5 pt-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {current.kind === 'approval' && (
              <ShieldAlert
                className="h-4 w-4 shrink-0 text-[var(--status-warning)]"
                strokeWidth={1.8}
              />
            )}
            <span className="text-body font-medium text-[var(--text-primary)]">
              {current.title}
            </span>
            {current.badge && (
              <span className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-caption text-[var(--text-secondary)]">
                {current.badge}
              </span>
            )}
          </div>
          {current.subtitle && (
            <p className="mt-1 text-ui text-[var(--text-secondary)]">{current.subtitle}</p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 pt-0.5 text-[var(--text-secondary)]">
          {cards.length > 1 && (
            <div className="mr-1 flex items-center gap-1 text-caption tabular-nums">
              <button
                type="button"
                aria-label="上一项"
                onClick={() => setPageIndex((prev) => (prev - 1 + cards.length) % cards.length)}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="px-0.5">
                {safePageIndex + 1} of {cards.length}
              </span>
              <button
                type="button"
                aria-label="下一项"
                onClick={() => setPageIndex((prev) => (prev + 1) % cards.length)}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <button
            type="button"
            title="收起并切换回输入框 (Esc)"
            aria-label="收起"
            onClick={() => setCollapsedSignature(cardsSignature)}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {/* Tool call payload preview (for approval requests) */}
      {current.toolPreview && (
        <div className="mx-4 mb-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/75 px-3.5 py-2.5">
          <div className="font-mono text-code font-medium text-[var(--text-primary)]">
            {current.toolPreview.name}
          </div>
          {current.toolPreview.arguments &&
            Object.keys(current.toolPreview.arguments).length > 0 && (
              <pre className="mt-1.5 max-h-[140px] overflow-auto font-mono text-code text-[var(--text-secondary)]">
                {JSON.stringify(current.toolPreview.arguments, null, 2)}
              </pre>
            )}
        </div>
      )}

      {/* Numbered interactive option rows */}
      {current.options.length > 0 && (
        <div className="space-y-0.5 px-3 pb-1">
          {current.options.map((opt, idx) => {
            const isActive = idx === activeIdx
            return (
              <button
                key={opt.id}
                type="button"
                disabled={submitting}
                onMouseEnter={() => setActiveSelection({ cardId: current.id, index: idx })}
                onClick={opt.onSelect}
                className={cn(
                  'flex w-full cursor-pointer items-center justify-between gap-3 rounded-[12px] px-3 py-2.5 text-left transition-colors disabled:cursor-default disabled:opacity-50',
                  isActive
                    ? 'bg-[var(--bg-subtle)]'
                    : 'bg-transparent hover:bg-[var(--bg-subtle)]/60'
                )}
              >
                <div className="flex min-w-0 items-start gap-3">
                  <span
                    className={cn(
                      'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] text-caption font-medium tabular-nums transition-colors',
                      isActive
                        ? 'bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                    )}
                  >
                    {idx + 1}
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-ui font-medium text-[var(--text-primary)]">
                        {opt.label}
                      </span>
                      {opt.recommended && (
                        <span className="rounded-[6px] bg-[var(--bg-active)] px-1.5 py-0.5 text-caption font-normal text-[var(--text-secondary)]">
                          推荐
                        </span>
                      )}
                    </div>
                    {opt.description && (
                      <div className="mt-0.5 text-ui font-normal leading-snug text-[var(--text-secondary)]">
                        {opt.description}
                      </div>
                    )}
                  </div>
                </div>

                {isActive && (
                  <ArrowRight
                    className="h-4 w-4 shrink-0 text-[var(--text-secondary)]"
                    strokeWidth={1.75}
                  />
                )}
              </button>
            )
          })}
        </div>
      )}

      {/* Bottom free-text override / feedback row */}
      <div className="mx-3 mt-1 flex items-center gap-2.5 border-t border-[var(--border-hairline)] px-2 py-2.5">
        <Pencil className="h-4 w-4 shrink-0 text-[var(--text-muted)]" strokeWidth={1.65} />
        <input
          ref={inputRef}
          type="text"
          value={customText}
          disabled={submitting}
          onChange={(e) => setCustomText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              handleSubmitCustom()
            }
          }}
          placeholder={current.inputPlaceholder}
          className="min-w-0 flex-1 bg-transparent text-ui font-normal text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-50"
        />
        {trimmedCustom ? (
          <button
            type="button"
            disabled={submitting}
            onClick={handleSubmitCustom}
            className="shrink-0 cursor-pointer rounded-full bg-[var(--accent-primary)] px-3.5 py-1 text-ui font-normal text-[var(--accent-primary-fg)] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {current.submitLabel}
          </button>
        ) : current.onSkip ? (
          <button
            type="button"
            disabled={submitting}
            onClick={current.onSkip}
            className="shrink-0 cursor-pointer rounded-full border border-[var(--border-card)] bg-[var(--bg-surface)] px-3.5 py-1 text-ui font-normal text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {current.skipLabel ?? '跳过'}
          </button>
        ) : null}
      </div>
    </div>
  )
}
