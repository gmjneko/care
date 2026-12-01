import { useSessionStore } from '@renderer/stores/session-store'
import { ConversationView } from './ConversationView'
import { EmptyWelcomeView } from './EmptyWelcomeView'

export function ChatPage(): React.JSX.Element {
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  return activeSessionId ? <ConversationView /> : <EmptyWelcomeView />
}
