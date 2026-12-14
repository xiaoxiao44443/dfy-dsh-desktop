import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HarnessProcess } from '../src/main/harness-process.js'
import * as lan from '../src/main/harness-lan.js'
import { harnessPortPath, preferredHarnessPort, rememberHarnessPort } from '../src/main/harness-port.js'
import { DesktopPluginLinkError } from '../src/main/harness-plugin-links.js'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

const roots: string[] = []
const harnesses: HarnessProcess[] = []
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.stop()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.mocked(spawn).mockReset()
})

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: string | null = null
  kill(signal: string) {
    this.signalCode = signal
    queueMicrotask(() => this.emit('exit', null, signal))
    return true
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'desktop-process-links-'))
  roots.push(root)
  const profilePath = join(root, '.dsh', 'profiles', 'web')
  const pluginRootPath = join(root, 'resources', 'dsh-desktop-bridge')
  const browserPluginRootPath = join(root, 'resources', 'dsh-desktop-browser')
  for (const [name, target] of [['dsh-desktop-bridge', pluginRootPath], ['dsh-desktop-browser', browserPluginRootPath]]) {
    await mkdir(join(target!, 'lib'), { recursive: true })
    await writeFile(join(target!, 'package.json'), JSON.stringify({ name, version: '0.1.0' }))
    await writeFile(join(target!, 'lib', 'index.js'), '')
    await writeFile(join(target!, 'lib', 'client.js'), '')
  }
  const candidate = { entryPath: join(root, 'runtime', 'bin.js'), version: '0.1.2-rc.1', source: 'bundled' as const, pending: false }
  const harness = new HarnessProcess(process.execPath, root, 'http://localhost/picker', {
    prepare: async () => ({ binPath: join(root, 'bin'), pnpmEntry: join(root, 'pnpm.cjs'), dshCommand: 'dsh', pnpmCommand: 'pnpm' }),
  } as never, {
    profilePath, pluginRootPath, browserPluginRootPath,
    patchPath: join(root, 'desktop.patch.json'), controlUrl: 'http://localhost/control', controlToken: 'test-token',
  }, join(root, 'recovery.patch.json'))
  harnesses.push(harness)
  vi.mocked(spawn).mockImplementation(() => {
    const child = new FakeChild()
    queueMicrotask(() => child.stdout.write('dsh web: http://127.0.0.1:32100/\n'))
    return child as never
  })
  vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200 })))
  return {
    harness, candidate, profilePath, pluginRootPath,
    portPath: harnessPortPath(root, profilePath),
    link: join(profilePath, 'node_modules', 'dsh-desktop-bridge'),
  }
}

async function bindPort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing TCP port')
  return { port: String(address.port), close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

describe('Harness web storage across launches', () => {
  it('keeps the same desktop URL and credentials while the selected LAN listener is active', async () => {
    const f = await fixture()
    const address = '192.168.1.21'
    const close = vi.fn()
    vi.spyOn(lan, 'harnessLanAddresses').mockReturnValue([address])
    const listen = vi.spyOn(lan, 'listenHarnessLoopback').mockResolvedValue(close)
    vi.mocked(spawn).mockImplementationOnce(() => {
      const child = new FakeChild()
      queueMicrotask(() => child.stdout.write(`dsh web: http://${address}:32100/?token=fixture\n`))
      return child as never
    })
    const running = await f.harness.start(f.candidate, { lanAddress: address })
    expect(listen).toHaveBeenCalledWith(address, 32100)
    expect(running.url).toBe('http://127.0.0.1:32100/?token=fixture')
    expect(fetch).toHaveBeenCalledWith(running.url, expect.anything())
    expect(f.harness.servingLan).toBe(true)
    await f.harness.start(f.candidate)
    expect(f.harness.servingLan).toBe(false)
    expect(close).toHaveBeenCalledOnce()
    expect(vi.mocked(spawn).mock.calls[1]?.[1]).not.toContain('--host')
  })

  it('retains only a healthy listener port, with a fresh URL and token on restart', async () => {
    const f = await fixture()
    const listener = await bindPort()
    await listener.close()
    const ports: string[] = []
    vi.mocked(spawn).mockImplementation((_executable, args) => {
      ports.push((args as string[]).at(-1)!)
      const child = new FakeChild()
      queueMicrotask(() => child.stdout.write(`dsh web: http://127.0.0.1:${listener.port}/?token=login-${ports.length}\n`))
      return child as never
    })
    await f.harness.start(f.candidate)
    expect(await readFile(f.portPath, 'utf8')).toBe(listener.port)
    const running = await f.harness.start({ ...f.candidate, version: '0.3.0-rc.2' })
    expect(ports).toEqual(['0', listener.port])
    expect(running.url).toContain('token=login-2')
  })

  it('avoids a port in use by a different program and records the new listener', async () => {
    const f = await fixture()
    const listener = await bindPort()
    try {
      await rememberHarnessPort(f.portPath, listener.port)
      await f.harness.start(f.candidate)
      expect(vi.mocked(spawn).mock.calls[0]?.[1]).toContain('0')
      expect(await readFile(f.portPath, 'utf8')).toBe('32100')
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally { await listener.close() }
  })

  it('retries a race at bind exactly once without reporting an unexpected exit', async () => {
    const f = await fixture()
    const listener = await bindPort()
    await listener.close()
    await rememberHarnessPort(f.portPath, listener.port)
    const exits: Array<{ expected: boolean }> = []
    f.harness.on('exit', event => exits.push(event))
    vi.mocked(spawn).mockImplementationOnce(() => {
      const child = new FakeChild()
      queueMicrotask(() => {
        child.stderr.write(`Error: listen EADDRINUSE: address already in use 127.0.0.1:${listener.port}\n`)
        child.exitCode = 1
        child.emit('exit', 1, null)
      })
      return child as never
    })
    await f.harness.start(f.candidate)
    expect(vi.mocked(spawn).mock.calls.map(call => (call[1] as string[]).at(-1))).toEqual([listener.port, '0'])
    expect(exits).toEqual([{ code: 1, signal: null, expected: true }])
    expect(await readFile(f.portPath, 'utf8')).toBe('32100')
  })

  it('isolates profile preferences and ignores invalid or unwritable state', async () => {
    const f = await fixture()
    expect(harnessPortPath(roots[0]!, join(f.profilePath, '..', 'another'))).not.toBe(f.portPath)
    for (const value of ['-1', '80', '65536', '1234 --host=example.net', 'http://127.0.0.1:2000/?token=old']) {
      await writeFile(f.portPath, value)
      expect(await preferredHarnessPort(f.portPath)).toBe(0)
    }
    await unlink(f.portPath)
    await mkdir(f.portPath)
    await expect(f.harness.start(f.candidate)).resolves.toMatchObject({ url: 'http://127.0.0.1:32100/' })
  })
})

describe('desktop links across the Harness lifecycle', () => {
  it('repairs links before launch, after Profile bootstrap, and when switching runtime', async () => {
    const f = await fixture()
    vi.stubGlobal('fetch', vi.fn(async () => {
      // Model the first-start dependency install pruning a pre-existing link.
      expect(await realpath(f.link)).toBe(await realpath(f.pluginRootPath))
      await unlink(f.link)
      return { status: 200 }
    }))
    await f.harness.start(f.candidate)
    expect(await realpath(f.link)).toBe(await realpath(f.pluginRootPath))
    await unlink(f.link)
    await f.harness.start({ ...f.candidate, source: 'managed', version: '0.1.2-alpha.3' })
    expect(await realpath(f.link)).toBe(await realpath(f.pluginRootPath))
  })

  it.each(['plugin', 'pnpm'])('repairs links even after a failing %s command', async (command) => {
    const f = await fixture()
    await f.harness.start(f.candidate)
    vi.mocked(spawn).mockImplementationOnce(() => {
      const child = new FakeChild()
      void unlink(f.link).then(() => {
        child.exitCode = 1
        child.stderr.write('fixture install failed')
        child.emit('exit', 1, null)
      })
      return child as never
    })
    const result = command === 'plugin'
      ? await f.harness.runPlugin('web', ['add', 'fixture'])
      : await f.harness.runPnpm('web', ['add', 'fixture'])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('fixture install failed')
    expect(await realpath(f.link)).toBe(await realpath(f.pluginRootPath))
  })

  it('reports link conflicts as a desktop error before spawning a runtime', async () => {
    const f = await fixture()
    await mkdir(f.link, { recursive: true })
    await expect(f.harness.start(f.candidate)).rejects.toBeInstanceOf(DesktopPluginLinkError)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('preserves the error type and stops the child if bootstrap creates a conflicting directory', async () => {
    const f = await fixture()
    const exits: Array<{ expected: boolean }> = []
    f.harness.on('exit', (event) => exits.push(event))
    vi.stubGlobal('fetch', vi.fn(async () => {
      await unlink(f.link)
      await mkdir(f.link)
      return { status: 200 }
    }))
    await expect(f.harness.start(f.candidate)).rejects.toBeInstanceOf(DesktopPluginLinkError)
    expect(exits).toEqual([{ code: null, signal: 'SIGTERM', expected: true }])
    await expect(readFile(f.portPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
