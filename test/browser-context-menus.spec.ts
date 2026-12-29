import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

function setup(stat = vi.fn(), modern = true) {
  const menus = new Map<string, { resolve(target: unknown, signal: AbortSignal): any }>()
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ opened: true }) }))
  let plugin: any
  runInNewContext(readFileSync(new URL('../resources/dsh-desktop-browser/lib/client.js', import.meta.url), 'utf8'), {
    URL, fetch,
    window: { __ModuleLoader__: { load: (entry: any) => { plugin = entry.factory(() => ({})) } } },
  })
  const byId = {
    original: { cwd: 'E:\\old', projectionValues: { workingDirectory: 'E:\\项目 文件' } },
    other: { cwd: '/home/project/' },
    share: { cwd: '\\\\server\\share\\' },
  }
  const dispose = plugin.installBrowserContextMenus({
    workspaces: modern ? { environments: {} } : {},
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    remote: { workspaceFiles: { stat } },
    contextMenus: { register: (contribution: any) => {
      menus.set(contribution.target, contribution)
      return () => menus.delete(contribution.target)
    } },
  })
  return { menus, fetch, dispose, stat }
}

describe('desktop destinations in official context menus', () => {
  it('preserves a captured URL and removes contributions on unload', async () => {
    const { menus, fetch, dispose } = setup()
    const menu = menus.get('url')!
    const target = { url: 'https://example.com/?q=%E4%B8%AD#item' }
    const [action] = menu.resolve(target, new AbortController().signal)
    target.url = 'https://other.example/'
    await action.run()
    expect(fetch).toHaveBeenCalledWith('/api/dsh-desktop/browser/open', expect.objectContaining({
      body: JSON.stringify({ url: 'https://example.com/?q=%E4%B8%AD#item' }),
    }))
    for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'file:///C:/x.exe']) {
      expect(menu.resolve({ url }, new AbortController().signal)).toEqual([])
    }
    dispose()
    expect(menus.size).toBe(0)
  })

  it('resolves HTML in its captured session and rejects cancelled metadata', async () => {
    const stat = vi.fn(async () => ({ ok: true, value: { absolutePath: 'E:\\项目 文件\\页面 #1.html' } }))
    const { menus, fetch } = setup(stat)
    const signal = new AbortController().signal
    const menu = menus.get('file')!
    const [action] = await menu.resolve({ sessionId: 'original', path: '页面 #1.html' }, signal)
    expect(stat).toHaveBeenCalledWith('original', { path: 'E:\\项目 文件\\页面 #1.html' }, signal)
    await action.run()
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ url: 'E:\\项目 文件\\页面 #1.html' })
    expect(await menu.resolve({ sessionId: 'other', path: 'notes.txt' }, signal)).toEqual([])
    stat.mockResolvedValueOnce({ ok: false } as never)
    expect(await menu.resolve({ sessionId: 'other', path: 'missing.html' }, signal)).toEqual([])
    await expect(menu.resolve({ sessionId: 'other', path: 'page.html' }, AbortSignal.abort(new Error('closed')))).rejects.toThrow('closed')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['other', './folder/page.htm', '/home/project/folder/page.htm'],
    ['share', '.\\page.xhtml', '\\\\server\\share\\page.xhtml'],
    ['unlisted', 'D:/project/page.html', 'D:/project/page.html'],
    ['unlisted', '/project/page.html', '/project/page.html'],
  ])('resolves the local location of %s, %s', async (sessionId, path, absolutePath) => {
    const { menus, stat } = setup(vi.fn().mockResolvedValue({ ok: true, value: { absolutePath } }))
    const signal = new AbortController().signal
    expect(await menus.get('file')!.resolve({ sessionId, path }, signal)).toHaveLength(1)
    expect(stat).toHaveBeenCalledWith(sessionId, { path: absolutePath }, signal)
  })

  it('never guesses a local file for an execution host or an unknown relative path', async () => {
    const { menus, stat } = setup()
    const signal = new AbortController().signal
    const menu = menus.get('file')!
    expect(await menu.resolve({ sessionId: 'original', hostId: 'ssh', path: '/project/page.html' }, signal)).toEqual([])
    expect(await menu.resolve({ sessionId: 'unlisted', path: 'page.html' }, signal)).toEqual([])
    expect(stat).not.toHaveBeenCalled()
    stat.mockRejectedValueOnce(new Error('offline'))
    expect(await menu.resolve({ sessionId: 'original', path: 'page.html' }, signal)).toEqual([])
    expect(stat).toHaveBeenCalledTimes(1)
  })

  it('lets DSH 0.3 resolve relative path strings itself', async () => {
    const { menus, stat } = setup(vi.fn().mockResolvedValue({ ok: true, value: { absolutePath: '/tmp/page.html' } }), false)
    const signal = new AbortController().signal
    expect(await menus.get('file')!.resolve({ sessionId: 'unlisted', path: 'page.html' }, signal)).toHaveLength(1)
    expect(stat).toHaveBeenCalledWith('unlisted', 'page.html', signal)
  })
})
