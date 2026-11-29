import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Collapsible from '@radix-ui/react-collapsible'
import {
  AlertCircle,
  Check,
  ChevronRight,
  Copy,
  Loader2,
  MoreHorizontal,
  Pencil
} from 'lucide-react'
import {
  formatDurationZh,
  formatStageLabel,
  projectEventsToTimeline,
  type ProjectedTurn,
  type ProjectedTurnItem
} from '@renderer/sdk/event-projection'
import { useSessionStore } from '@renderer/stores/session-store'
import { cn } from '@renderer/ui/cn'
import { MarkdownRenderer } from '@renderer/ui/markdown/MarkdownRenderer'
import { ComposerCard } from './ComposerCard'
import { InteractionBanner } from './InteractionBanner'
import { ActivityCluster, type ActivityStep } from './ToolGroupSummary'

type NonStageItem = Exclude<ProjectedTurnItem, { kind: 'stage' }>

type GroupedRenderBlock =
  | { id: string; kind: 'activity'; steps: ActivityStep[] }
  | Extract<NonStageItem, { kind: 'text' | 'notice' }>

interface StageSegment {
  id: string
  stage: Extract<ProjectedTurnItem, { kind: 'stage' }> | null
  items: NonStageItem[]
}

function splitByStage(items: ProjectedTurnItem[]): StageSegment[] {
  const segments: StageSegment[] = []
  let current: StageSegment | null = null

  for (const item of items) {
    if (item.kind === 'stage') {
      current = { id: item.id, stage: item, items: [] }
      segments.push(current)
    } else {
      if (!current) {
        current = { id: 'default', stage: null, items: [] }
        segments.push(current)
      }
      current.items.push(item)
    }
  }

  return segments
}

/**
 * Merge consecutive silent thinking + tool_group steps into a single collapsible ActivityCluster,
 * while preserving exact chronological interleaving around visible narration texts and notices.
 */
function groupConsecutiveActivity(items: NonStageItem[]): GroupedRenderBlock[] {
  const blocks: GroupedRenderBlock[] = []
  for (const item of items) {
    if (item.kind === 'thinking' || item.kind === 'tool_group') {
      const last = blocks[blocks.length - 1]
      if (last && last.kind === 'activity') {
        last.steps.push(item)
      } else {
        blocks.push({ id: `cluster:${item.id}`, kind: 'activity', steps: [item] })
      }
    } else {
      blocks.push(item)
    }
  }
  return blocks
}

function StageDivider({
  stage
}: {
  stage: Extract<ProjectedTurnItem, { kind: 'stage' }>
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 py-1 select-none">
      <div className="h-px flex-1 bg-[var(--border-hairline)]" />
      <span className="text-caption font-medium text-[var(--text-muted)]">
        {formatStageLabel(stage.nodeId, stage.role)}
      </span>
      <div className="h-px flex-1 bg-[var(--border-hairline)]" />
    </div>
  )
}

function TurnItemList({ items }: { items: NonStageItem[] }): React.JSX.Element {
  const blocks = useMemo(() => groupConsecutiveActivity(items), [items])

  return (
    <div className="space-y-3">
      {blocks.map((block) => {
        switch (block.kind) {
          case 'activity':
            return <ActivityCluster key={block.id} steps={block.steps} />
          case 'text':
            return <MarkdownRenderer key={block.id} content={block.text} />
          case 'notice':
            return (
              <div key={block.id} className="flex flex-wrap gap-1.5">
                <span className="rounded-full bg-[var(--bg-subtle)] px-2.5 py-0.5 text-caption text-[var(--text-muted)]">
                  {block.text}
                </span>
              </div>
            )
        }
      })}
    </div>
  )
}

function formatMessageTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function UserMessageBubble({
  text,
  startedAt,
  canEdit
}: {
  text: string
  startedAt: string
  canEdit: boolean
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  const timeLabel = useMemo(() => formatMessageTime(startedAt), [startedAt])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = (): void => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        setCopied(false)
        timerRef.current = null
      }, 1600)
    })
  }

  return (
    <div className="flex justify-end">
      <div className="group/user flex max-w-[78%] flex-col items-end">
        <div className="rounded-2xl bg-[#f5f5f5] px-4 py-2.5 text-body text-black [-webkit-font-smoothing:auto] whitespace-pre-wrap">
          {text}
        </div>
        <div
          className={cn(
            'flex items-center gap-0.5 pt-1 pr-0.5 text-caption text-[var(--text-secondary)] transition-opacity duration-150',
            copied
              ? 'opacity-100'
              : 'opacity-0 group-hover/user:opacity-100 focus-within:opacity-100'
          )}
        >
          {timeLabel && <span className="mr-1.5 tabular-nums select-none">{timeLabel}</span>}
          <button
            type="button"
            onClick={handleCopy}
            title={copied ? '已复制' : '复制'}
            aria-label={copied ? '已复制' : '复制'}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copied ? (
              <Check className="h-4 w-4 text-[var(--text-primary)]" strokeWidth={1.85} />
            ) : (
              <Copy className="h-4 w-4" strokeWidth={1.85} />
            )}
          </button>
          {canEdit && (
            <button
              type="button"
              title="编辑消息"
              aria-label="编辑消息"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Pencil className="h-4 w-4" strokeWidth={1.85} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function ReplyActionBar({ content }: { content: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = (): void => {
    void navigator.clipboard.writeText(content).then(() => {
      setCopied(true)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        setCopied(false)
        timerRef.current = null
      }, 1600)
    })
  }

  return (
    <div className="-ml-1.5 flex items-center gap-1 pt-0.5">
      <button
        type="button"
        onClick={handleCopy}
        title={copied ? '已复制' : '复制'}
        aria-label={copied ? '已复制' : '复制'}
        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        {copied ? (
          <Check className="h-4 w-4 text-[var(--text-primary)]" strokeWidth={1.85} />
        ) : (
          <Copy className="h-4 w-4" strokeWidth={1.85} />
        )}
      </button>
      <button
        type="button"
        title="更多操作"
        aria-label="更多操作"
        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <MoreHorizontal className="h-4 w-4" strokeWidth={1.85} />
      </button>
    </div>
  )
}

function StageSegmentView({
  segment,
  isRunning,
  durationMs
}: {
  segment: StageSegment
  isRunning: boolean
  durationMs: number | null
}): React.JSX.Element {
  const [processOpen, setProcessOpen] = useState(false)
  const lastItem = segment.items[segment.items.length - 1]
  const finalItem = !isRunning && lastItem?.kind === 'text' ? lastItem : null

  const durationText = formatDurationZh(durationMs)
  const collapsedLabel = durationText ? `用时 ${durationText}` : '执行过程'

  return (
    <div className="space-y-3">
      {segment.stage && <StageDivider stage={segment.stage} />}

      {finalItem && segment.items.length > 1 && (
        <Collapsible.Root
          open={processOpen}
          onOpenChange={setProcessOpen}
          className="border-b border-[var(--border-hairline)] pb-3"
        >
          <Collapsible.Trigger className="inline-flex items-center gap-1 rounded-lg py-0.5 text-body text-[var(--text-muted)] transition-colors hover:text-[var(--text-secondary)]">
            <span>{collapsedLabel}</span>
            <ChevronRight className={cn('care-chevron h-4 w-4', processOpen && 'rotate-90')} />
          </Collapsible.Trigger>
          <Collapsible.Content className="care-collapsible">
            <div className="pt-3">
              <TurnItemList items={segment.items.slice(0, -1)} />
            </div>
          </Collapsible.Content>
        </Collapsible.Root>
      )}

      {/* Keep the keyed reply in the same list when the preceding process folds away. */}
      {segment.items.length > 0 && <TurnItemList items={finalItem ? [finalItem] : segment.items} />}
      {finalItem && <ReplyActionBar content={finalItem.text} />}
    </div>
  )
}

const TurnItem = memo(function TurnItem({
  turn,
  canEditUserMessage
}: {
  turn: ProjectedTurn
  canEditUserMessage: boolean
}): React.JSX.Element {
  const isRunning = turn.status === 'running'
  const segments = useMemo(() => splitByStage(turn.items), [turn.items])

  return (
    <div className="space-y-2">
      {/* Right-aligned soft user message bubble with hover actions */}
      {turn.userText && (
        <UserMessageBubble
          text={turn.userText}
          startedAt={turn.startedAt}
          canEdit={canEditUserMessage}
        />
      )}

      {/* Assistant turn output */}
      <div className="space-y-4">
        {segments.map((segment, idx) => (
          <StageSegmentView
            key={segment.id}
            segment={segment}
            isRunning={isRunning && idx === segments.length - 1}
            durationMs={segments.length === 1 ? turn.durationMs : null}
          />
        ))}

        {/* Failure / RuntimeError block */}
        {(turn.failure || turn.runtimeError) && (
          <div className="flex items-start gap-2 rounded-xl border border-[#f2c6c6] bg-[#fff5f5] px-3.5 py-2.5 text-ui text-[var(--status-danger)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <div className="font-medium">
                {turn.failure?.failure_class || turn.runtimeError?.code}
              </div>
              <div className="mt-0.5">{turn.failure?.message || turn.runtimeError?.message}</div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
})

export function ConversationView(): React.JSX.Element {
  const activeThreadId = useSessionStore((s) => s.activeThreadId)
  const events = useSessionStore((s) => s.events)
  const activeRunId = useSessionStore((s) => s.activeRunId)
  const threadState = useSessionStore((s) => s.threadState)
  const loadingSession = useSessionStore((s) => s.loadingSession)
  const error = useSessionStore((s) => s.error)

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const positionedThreadRef = useRef<string | null>(null)
  const timeline = useMemo(() => projectEventsToTimeline(events), [events])

  const isRunning = Boolean(activeRunId) || timeline.isRunning
  const isResumable =
    !isRunning && (threadState ? threadState.resumable : timeline.workflowInterrupts.length > 0)
  const pendingInterrupts = !isResumable
    ? []
    : threadState
      ? threadState.interrupts
      : timeline.workflowInterrupts
  const isAwaitingInput =
    isResumable && pendingInterrupts.some((item) => item.kind === 'awaiting_input')

  const lastUserTurnId = useMemo(() => {
    for (let i = timeline.turns.length - 1; i >= 0; i--) {
      if (timeline.turns[i].userText) return timeline.turns[i].id
    }
    return null
  }, [timeline.turns])

  // Keep native vertical rubber-band bounce even on short threads while hiding the 1px shim's scrollbar thumb.
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current
    const content = contentRef.current
    if (!scroller || !content) return

    const syncOverflowAttr = (): void => {
      if (content.offsetHeight > scroller.clientHeight) {
        delete scroller.dataset.noOverflow
      } else {
        scroller.dataset.noOverflow = 'true'
      }
    }

    syncOverflowAttr()
    const observer = new ResizeObserver(syncOverflowAttr)
    observer.observe(scroller)
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  // Instant bottom-snap before paint on thread switch; smooth follow only for live updates near bottom.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current
    if (!el) return
    if (loadingSession) {
      positionedThreadRef.current = null
      return
    }
    if (positionedThreadRef.current !== activeThreadId) {
      el.scrollTop = el.scrollHeight
      positionedThreadRef.current = activeThreadId
      return
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distanceFromBottom < 180) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    }
  }, [activeThreadId, loadingSession, events.length, pendingInterrupts.length])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Scrollable conversation stream (symmetric scrollbar gutters keep 0px alignment with composer) */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none px-6 [scrollbar-gutter:stable_both-edges]"
      >
        <div className="mx-auto min-h-[calc(100%+1px)] max-w-[760px]">
          <div ref={contentRef} className="space-y-8 py-6">
            {loadingSession ? (
              <div className="flex items-center justify-center gap-2 py-16 text-ui text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在加载历史会话...</span>
              </div>
            ) : (
              timeline.turns.map((turn) => (
                <TurnItem
                  key={turn.id}
                  turn={turn}
                  canEditUserMessage={turn.id === lastUserTurnId && !isRunning}
                />
              ))
            )}

            {error && (
              <div className="rounded-xl border border-[#f2c6c6] bg-[#fff5f5] px-3.5 py-2.5 text-ui text-[var(--status-danger)]">
                {error}
              </div>
            )}

            <div className="h-4" />
          </div>
        </div>
      </div>

      {/* Floating bottom composer / unified HITL interaction dock */}
      <div className="shrink-0 px-[30px] pb-3 pt-1">
        <div className="mx-auto max-w-[760px]">
          <InteractionBanner
            liveInteractions={timeline.liveInteractions}
            pendingInterrupts={pendingInterrupts}
            resumable={isResumable}
          >
            <ComposerCard
              isRunning={isRunning}
              isAwaitingInput={isAwaitingInput}
              latestUsage={timeline.latestUsage}
            />
          </InteractionBanner>
          <div className="mt-1.5 text-center text-caption text-[var(--text-muted)]">
            内容由 AI 生成，请注意核实
          </div>
        </div>
      </div>
    </div>
  )
}
