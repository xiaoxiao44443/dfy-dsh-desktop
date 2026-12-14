import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { harnessLanAddresses } from './harness-lan.js'

export interface DevelopmentSettings {
  patchPath?: string
  lanAddress?: string
}

export async function readDevelopmentSettings(path: string): Promise<DevelopmentSettings> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const settings: DevelopmentSettings = {}
    if (typeof parsed.patchPath === 'string' && parsed.patchPath.trim()) settings.patchPath = parsed.patchPath
    if (typeof parsed.lanAddress === 'string' && harnessLanAddresses().includes(parsed.lanAddress)) {
      settings.lanAddress = parsed.lanAddress
    }
    return settings
  } catch {
    return {}
  }
}

export async function writeDevelopmentSettings(path: string, settings: DevelopmentSettings): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.tmp`
  const normalized = { patchPath: settings.patchPath, lanAddress: settings.lanAddress }
  await writeFile(temporaryPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  await rename(temporaryPath, path)
}
