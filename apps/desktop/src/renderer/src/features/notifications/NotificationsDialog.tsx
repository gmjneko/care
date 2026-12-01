import * as Dialog from '@radix-ui/react-dialog'
import { AlertCircle, Bell, PauseCircle, X } from 'lucide-react'
import { useSessionStore } from '@renderer/stores/session-store'
import { useWorkbenchStore } from '@renderer/stores/workbench-store'

export function NotificationsDialog(): React.JSX.Element {
  const open = useWorkbenchStore((s) => s.notificationsOpen)
  const setOpen = useWorkbenchStore((s) => s.setNotificationsOpen)
  const sessions = useSessionStore((s) => s.sessions)
  const openSession = useSessionStore((s) => s.openSession)

  const pending = sessions.filter(
    (s) => s.status === 'waiting_interaction' || s.status === 'failed' || s.status === 'aborted'
  )

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="care-overlay fixed inset-0 z-50 bg-black/15" />
        <Dialog.Content className="care-dialog fixed left-1/2 top-1/2 z-50 w-[460px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-2xl border border-[var(--border-card)] bg-[var(--bg-surface)] shadow-[var(--shadow-floating)]">
          <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
            <Dialog.Title className="inline-flex items-center gap-2 text-heading font-semibold text-[var(--text-primary)]">
              <Bell className="h-4 w-4 text-[var(--text-secondary)]" />
              <span>待处理提醒</span>
            </Dialog.Title>
            <Dialog.Close className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)]">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          <div className="max-h-[60vh] overflow-y-auto p-3">
            {pending.length === 0 ? (
              <div className="py-10 text-center text-ui text-[var(--text-muted)]">
                暂无等待审批或异常中断的任务
              </div>
            ) : (
              <div className="space-y-1.5">
                {pending.map((session) => (
                  <button
                    key={session.session_id}
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      void openSession(session)
                    }}
                    className="flex w-full items-start gap-2.5 rounded-xl border border-[var(--border-hairline)] p-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {session.status === 'waiting_interaction' ? (
                      <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warning)]" />
                    ) : (
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-danger)]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-ui font-medium text-[var(--text-primary)]">
                        {session.title}
                      </div>
                      <div className="mt-0.5 text-caption text-[var(--text-muted)]">
                        {session.status === 'waiting_interaction'
                          ? '等待你的审批或输入'
                          : session.status === 'failed'
                            ? '执行失败，打开会话可继续对话'
                            : '执行已中止，打开会话可继续对话'}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
