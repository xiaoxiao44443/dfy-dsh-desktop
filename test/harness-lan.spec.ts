import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DevelopmentService } from '../src/main/development-service.js'
import { readDevelopmentSettings, writeDevelopmentSettings } from '../src/main/development-settings.js'
import { harnessLanAddresses, listenHarnessLoopback } from '../src/main/harness-lan.js'
import { buildHarnessArguments, parseHarnessPublishedUrl } from '../src/main/harness-process.js'

const interfaces = vi.hoisted(() => vi.fn())
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), networkInterfaces: interfaces }))
vi.mock('electron', () => ({ dialog: {} }))

const lan = '192.168.1.21'
const nic = (address: string, internal = false) => [{ address, family: 'IPv4', internal } as NetworkInterfaceInfo]
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dfy-harness-lan-'))
  roots.push(root)
  const path = join(root, 'development.json')
  interfaces.mockReturnValue({ Ethernet: nic(lan) })
  await writeDevelopmentSettings(path, { patchPath: 'test.yml' })
  const restartHarness = vi.fn(async () => {})
  const service = new DevelopmentService(path, '11', {
    restartHarness, getWindow: () => undefined, runPlugin: vi.fn(),
  }, { state: {}, refresh: async () => {} } as never)
  await service.initialize()
  return { service, path, restartHarness }
}

describe('Harness LAN access', () => {
  it('selects only concrete local private IPv4 addresses and skips common virtual adapters', () => {
    expect(harnessLanAddresses({
      Loopback: nic('127.0.0.1', true), public: nic('203.0.113.20'), Meta: nic('198.18.0.1'),
      'vEthernet (WSL)': nic('172.20.0.1'), utun1: nic('10.0.0.2'), any: nic('0.0.0.0'),
      'Wi-Fi': nic(lan), en0: nic('10.1.2.3'), Ethernet: nic('172.31.0.1'), invalid: nic('172.32.0.1'),
    })).toEqual([lan, '10.1.2.3', '172.31.0.1'])
  })

  it('only accepts the advertised address of the selected listener', () => {
    const url = `http://${lan}:31000/?token=test`
    expect(parseHarnessPublishedUrl('dsh web: ' + url)).toBeUndefined()
    expect(parseHarnessPublishedUrl('dsh web: ' + url, lan)).toBe(url)
    expect(parseHarnessPublishedUrl('dsh web: ' + url, '192.168.1.22')).toBeUndefined()
    expect(buildHarnessArguments('a', 'b', { lanAddress: lan }, 31000))
      .toEqual(['web', '--patch', 'a', '--patch', 'b', '--no-open', '--host', lan, '--port', '31000'])
  })

  it('persists opt-in independently of patch edits and restarts locally when disabled', async () => {
    const { service, path, restartHarness } = await fixture()
    expect(service.state.lanEnabled).toBe(false)
    await service.setLanEnabled(true)
    expect(restartHarness).toHaveBeenCalledWith({ patchPath: 'test.yml', lanAddress: lan })
    await service.clearPatch()
    expect(await readDevelopmentSettings(path)).toEqual({ lanAddress: lan })
    await service.setLanEnabled(false)
    expect(restartHarness).toHaveBeenLastCalledWith({})
    expect(await readDevelopmentSettings(path)).toEqual({})
    expect(service.state.lanEnabled).toBe(false)
  })

  it('never automatically switches to another interface and stays local when offline', async () => {
    const { service, path, restartHarness } = await fixture()
    await writeDevelopmentSettings(path, { lanAddress: lan })
    interfaces.mockReturnValue({ Ethernet: nic('10.1.2.3') })
    expect(await readDevelopmentSettings(path)).toEqual({})
    interfaces.mockReturnValue({})
    await expect(service.setLanEnabled(true)).rejects.toThrow('未找到可用的局域网地址')
    expect(restartHarness).not.toHaveBeenCalled()
  })

  it('falls back to loopback after an unsuccessful LAN startup', async () => {
    const { service, path, restartHarness } = await fixture()
    restartHarness.mockRejectedValueOnce(new Error('EADDRNOTAVAIL'))
    await service.setLanEnabled(true)
    expect(restartHarness).toHaveBeenLastCalledWith({ patchPath: 'test.yml' })
    expect(service.state).toMatchObject({ lanEnabled: false, restarting: false, lanError: expect.stringContaining('仅本机') })
    expect(await readDevelopmentSettings(path)).toEqual({ patchPath: 'test.yml' })
  })

  // macOS requires an explicitly configured lo0 alias for 127.0.0.2.
  it.skipIf(process.platform === 'darwin')('keeps Host and the login URL intact on a second loopback address and releases the port', async () => {
    const server = createServer((req, res) => res.end(req.headers.host + req.url!))
    server.listen(0, '127.0.0.2')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const local = `127.0.0.1:${address.port}`
    try {
      const close = await listenHarnessLoopback('127.0.0.2', address.port)
      try {
        const response = await fetch(`http://${local}/?token=test`)
        expect(await response.text()).toBe(local + '/?token=test')
      } finally { close() }
      await expect(fetch(`http://${local}/`)).rejects.toThrow()
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
