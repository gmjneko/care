import { once } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, expect, test, vi } from 'vitest'
import type { StartRunRequest, WorkflowInfo } from '@renderer/sdk/runtime-types'
import { useRuntimeStore } from './runtime-store'
import { useSessionStore } from './session-store'
import { useWorkbenchStore } from './workbench-store'

afterEach(() => {
  useRuntimeStore.setState(useRuntimeStore.getInitialState())
  useSessionStore.setState(useSessionStore.getInitialState())
  useWorkbenchStore.setState(useWorkbenchStore.getInitialState())
  vi.unstubAllGlobals()
})

test('new tasks send only workflows in the server catalog', async () => {
  // Custom runtime catalogs previously sent the hardcoded desktop default in POST /runs.
  const review = { name: 'review', description: 'Review changes' }
  const build = { name: 'build', description: 'Build the project' }
  let workflows: WorkflowInfo[] = [review, build]
  const submitted: string[] = []
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json')
    if (request.method === 'POST' && request.url === '/runs') {
      request.setEncoding('utf8')
      let body = ''
      for await (const chunk of request) body += chunk
      submitted.push((JSON.parse(body) as StartRunRequest).workflow_id)
      // This scenario observes the request at the runtime boundary before execution.
      response.writeHead(503).end(JSON.stringify({ error: { message: 'No worker available' } }))
      return
    }
    response.end(JSON.stringify(request.url === '/workflows' ? workflows : []))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing runtime address')
    vi.stubGlobal('window', {
      careDesktop: {
        getRuntimeConnection: async () => ({
          baseUrl: `http://127.0.0.1:${address.port}`,
          status: 'attached',
          authToken: null
        })
      }
    })
    const runtime = useRuntimeStore.getState()
    const session = useSessionStore.getState()
    const workbench = useWorkbenchStore.getState()
    workbench.setSelectedWorkspace(process.cwd())
    await runtime.initialize()
    await session.submitPrompt('First task')
    expect(submitted).toEqual(['review'])

    session.startNewTask()
    workbench.setSelectedWorkflow('build')
    await session.submitPrompt('Explicit choice')
    expect(submitted).toEqual(['review', 'build'])

    session.startNewTask()
    workflows = [review]
    await runtime.refreshMetadata()
    await session.submitPrompt('After the selected workflow is removed')
    expect(submitted).toEqual(['review', 'build', 'review'])

    session.startNewTask()
    workflows = []
    await runtime.refreshMetadata()
    await session.submitPrompt('Empty catalog')
    expect(submitted).toEqual(['review', 'build', 'review'])
    expect(useSessionStore.getState().activeThreadId).toBeNull()
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})
