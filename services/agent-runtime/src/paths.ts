import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const DEFAULT_SETTINGS_FILENAME = 'settings.json'
export const DEFAULT_DB_FILENAME = 'care.sqlite'

export function resolveCareHome(careHome?: string): string {
    const configured = careHome ?? process.env.CARE_HOME?.trim()
    if (configured) {
        return resolve(configured)
    }
    return join(homedir(), '.care')
}

export function settingsPath(careHome?: string): string {
    return join(resolveCareHome(careHome), DEFAULT_SETTINGS_FILENAME)
}

export function runtimeDbPath(careHome?: string): string {
    return join(resolveCareHome(careHome), DEFAULT_DB_FILENAME)
}

export function sessionsDirPath(careHome?: string): string {
    return join(resolveCareHome(careHome), 'sessions')
}

export function globalSkillsDirPath(careHome?: string): string {
    return join(resolveCareHome(careHome), 'skills')
}
