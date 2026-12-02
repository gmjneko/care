import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent'
import type { SkillInfo } from '@care/protocol'
import { globalSkillsDirPath } from './paths.ts'

function collectFromDir(
    dir: string,
    source: SkillInfo['source'],
    seenDirs: Set<string>,
    out: SkillInfo[]
): void {
    const resolvedDir = resolve(dir)
    if (!existsSync(resolvedDir)) return
    const { skills } = loadSkillsFromDir({ dir: resolvedDir, source })
    for (const skill of skills) {
        const key = resolve(skill.baseDir)
        if (seenDirs.has(key)) continue
        seenDirs.add(key)
        out.push({
            name: skill.name,
            description: skill.description,
            path: key,
            source
        })
    }
}

/**
 * Read-only local discovery of `SKILL.md` directories using `pi-sdk`'s native
 * `loadSkillsFromDir()` so UI discovery rules match runtime skill loading 100%.
 */
export function discoverLocalSkills(options: {
    careHome?: string
    workspaceDir?: string | null
    configuredSkills?: readonly string[]
}): SkillInfo[] {
    const seenDirs = new Set<string>()
    const out: SkillInfo[] = []

    collectFromDir(globalSkillsDirPath(options.careHome), 'global', seenDirs, out)

    if (options.workspaceDir) {
        collectFromDir(join(options.workspaceDir, '.agents', 'skills'), 'workspace', seenDirs, out)
    }

    for (const rawPath of options.configuredSkills ?? []) {
        const dir = rawPath.endsWith('SKILL.md') ? resolve(rawPath, '..') : resolve(rawPath)
        collectFromDir(dir, 'configured', seenDirs, out)
    }

    return out.sort((a, b) => a.name.localeCompare(b.name))
}
