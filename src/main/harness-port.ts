import { createHash } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

// DSH restores the selected conversation and drafts from its own origin's
// localStorage. Keep that origin stable across launches of the same profile.
export function harnessPortPath(userData: string, profilePath: string): string {
  const profile = resolve(profilePath)
  const key = createHash('sha256').update(process.platform === 'win32' ? profile.toLowerCase() : profile).digest('hex')
  return join(userData, `harness-web-${key}.port`)
}

function validPort(text: string): boolean {
  return /^[1-9]\d{3,4}$/u.test(text) && Number(text) >= 1024 && Number(text) <= 65535
}

export async function preferredHarnessPort(path: string): Promise<number> {
  const saved = await readFile(path, 'utf8').catch(() => '')
  const port = saved.trim()
  if (!validPort(port)) return 0

  // Probe by binding locally, never by contacting whatever owns the old port.
  // If unavailable, let the OS assign another port exactly as on first run.
  return await new Promise<number>((resolvePort) => {
    const probe = createServer()
    probe.once('error', () => resolvePort(0))
    probe.listen({ host: '127.0.0.1', port: Number(port), exclusive: true }, () => {
      probe.close(() => resolvePort(Number(port)))
    })
  })
}

export async function rememberHarnessPort(path: string, port: string): Promise<void> {
  if (!validPort(port)) return
  const temporary = `${path}.${process.pid}.tmp`
  try {
    await writeFile(temporary, port, { mode: 0o600 })
    await rename(temporary, path)
  } catch {
    // This preference must never turn a successful launch into a failed update.
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}
