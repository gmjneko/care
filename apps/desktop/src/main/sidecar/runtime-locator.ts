import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { app } from 'electron'

export interface RuntimeLaunchSpec {
  command: string
  args: string[]
  cwd: string
  env?: Record<string, string>
}

function findAgentRuntimeDir(): string | null {
  const candidates = [process.cwd(), app.getAppPath(), __dirname]
  for (const start of candidates) {
    let current = resolve(start)
    for (let depth = 0; depth < 8; depth += 1) {
      const target = join(current, 'services', 'agent-runtime')
      if (existsSync(join(target, 'package.json'))) {
        return target
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return null
}

/**
 * Resolve the executable command and arguments for spawning the local TypeScript/Node Sidecar.
 *
 * - Packaged Electron builds run the bundled `resources/runtime/cli.js` using Electron's embedded
 *   Node runtime (`ELECTRON_RUN_AS_NODE=1`) — zero external Node/Python/CLI dependencies.
 * - Local development uses the same Node runtime and loads the TypeScript entry through `tsx`.
 */
export function resolveSidecarLaunchSpec(port: number): RuntimeLaunchSpec {
  const runtimeArgs = ['--mode', 'local', '--host', '127.0.0.1', '--port', String(port)]
  const overrideEntry = process.env.CARE_RUNTIME_ENTRY?.trim()
  if (overrideEntry) {
    return {
      command: process.execPath,
      args: [overrideEntry, ...runtimeArgs],
      cwd: app.getPath('home'),
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }
  }

  const packagedEntry = join(process.resourcesPath ?? '', 'runtime', 'cli.js')
  if (app.isPackaged && existsSync(packagedEntry)) {
    return {
      command: process.execPath,
      args: [packagedEntry, ...runtimeArgs],
      cwd: app.getPath('home'),
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }
  }

  const runtimeDir = findAgentRuntimeDir()
  if (!runtimeDir) {
    throw new Error(
      'Unable to locate services/agent-runtime directory. Set CARE_RUNTIME_URL to connect to an external runtime.'
    )
  }

  const entry = join(runtimeDir, 'src', 'cli.ts')
  return {
    command: process.execPath,
    args: ['--import', 'tsx', entry, ...runtimeArgs],
    cwd: runtimeDir,
    env: { ELECTRON_RUN_AS_NODE: '1' }
  }
}
