import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron'
import type { ContextMenuParams, Session, WebContents, WebFrameMain } from 'electron'
import type { BrowserDisplayMode, BrowserMenuKind, ColorTheme, DesktopApplicationMenuAction, DesktopBrowserMenuAnchor, DesktopBrowserNavigationAction, DesktopBrowserViewBounds, DesktopBrowserViewport, DesktopPlatform, DesktopState, DevelopmentPluginRequest, DfyPluginMutationRequest, HarnessLifecycle, PluginActivationRequest, PluginInitializationFailure, PluginInstallRequest, PluginRemoveRequest, PluginUpdateRequest, TitleMenuAction, WindowAction } from '../shared/contracts.js'
import type { DesktopContextMenuActionRequest, DesktopContextMenuRequest, DesktopPointerInput, PluginContextMenuCollection } from '../shared/context-menu.js'
import { DESKTOP_CONTEXT_MENU_TRANSPORT_KEY, parsePluginContextMenuCollection } from '../shared/context-menu.js'
import { RUNTIME_PREPARATION_PROGRESS_EVENT, type HarnessRuntimeManager } from './harness-runtime.js'
import type { DevelopmentService } from './development-service.js'
import type { PluginManagementService } from './plugin-management.js'
import { parsePluginInitializationFailures, type PluginRecoveryService } from './plugin-recovery.js'
import { appendPluginContextMenuItems, BUILTIN_CONTEXT_MENU_ACTIONS, buildBuiltinContextMenuItems } from './context-menu.js'
import { installWindowMenuDismissal } from './window-menu-dismissal.js'
import { installExternalWindowHandling } from './external-windows.js'
import { BrowserDevToolsController } from './browser-devtools.js'
import { DEFAULT_BROWSER_SETTINGS, type DesktopBrowserService } from './desktop-browser.js'
import { isSupportedBrowserUrl } from '../shared/browser-address.js'
import { openInDefaultBrowser } from './default-browser.js'
import { findContextMenuImagePath, revealContextMenuImage, saveContextMenuImage } from './image-actions.js'
import { installImageContextCapture } from './image-context.js'
import type { DesktopApplicationMenuState } from '../shared/contracts.js'
import type { DesktopUpdateService } from './desktop-update.js'
import { filterHarnessRequestCookies } from './harness-request-cookies.js'
import type { DesktopApprovalDecision, DesktopNotificationApproval } from './desktop-notifications.js'
import type { PluginActivationOutcome } from '../shared/contracts.js'
import { parseHarnessThemePreference, readStartupThemePreference, type ColorThemePreference } from './harness-theme.js'
import { THEME_SYNC_TRANSPORT_KEY } from '../shared/theme-sync.js'
export { parseHarnessThemePreference } from './harness-theme.js'

const STATE_CHANNEL = 'desktop:state'
const CONTEXT_MENU_CHANNEL = 'desktop:context-menu'
const POINTER_INPUT_CHANNEL = 'desktop:pointer-input'
const APPLICATION_MENU_ACTION_CHANNEL = 'desktop:application-menu-action'
const CONTEXT_MENU_TRANSPORT_EXPRESSION = `globalThis[Symbol.for(${JSON.stringify(DESKTOP_CONTEXT_MENU_TRANSPORT_KEY)})]`
const HARNESS_LOAD_TIMEOUT_MS = 45_000
const HARNESS_LOAD_PROBE_INTERVAL_MS = 100
const HARNESS_LOAD_READY_FALLBACK_MS = 3_000
const HARNESS_RELEASES_URL = 'https://github.com/deepseek-ai/deepseek-harness/releases'
const HARNESS_PLUGIN_DOCUMENTATION_URL = 'https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/cli'
const MAX_CLIPBOARD_IMAGE_PIXELS = 100_000_000
const IMAGE_MENU_LOOKUP_TIMEOUT_MS = 500

export function resolveHarnessThemePreference(
  preference: ColorThemePreference,
  systemDark: boolean,
): ColorTheme {
  return preference === 'system' ? systemDark ? 'dark' : 'light' : preference
}

export function resolveHarnessReleaseUrl(version?: string): string {
  const normalized = version?.trim().replace(/^dsh-v/u, '').replace(/^v/u, '')
  if (normalized === undefined || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/u.test(normalized)) return HARNESS_RELEASES_URL
  return `${HARNESS_RELEASES_URL}/tag/${encodeURIComponent(`dsh-v${normalized}`)}`
}

interface PendingHarnessLoad {
  url: string
  resolve: () => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  readyFallback: NodeJS.Timeout
}

interface PendingDesktopContextMenu {
  requestId: string
  frame: WebFrameMain
  contents: WebContents
  x: number
  y: number
  linkURL: string
  srcURL: string
  selectionText: string
  isEditable: boolean
  allowedItemIds: Set<string>
  items: DesktopContextMenuRequest['items']
  imageRevealPath?: string
  canInspectElement?: boolean
  pluginToken?: string
}

export class WindowController {
  private window: BrowserWindow | undefined
  private harnessLifecycle: HarnessLifecycle = 'stopped'
  private harnessMessage: string | undefined
  private runtimePreparationProgress: number | undefined
  private pluginFailures: PluginInitializationFailure[] = []
  private pluginDiagnosticGeneration = 0
  private harnessVersion: string | undefined
  private harnessUrl: string | undefined
  private harnessLoadId = 0
  private harnessOrigin: string | undefined
  private rendererOrigin: string | undefined
  private readonly harnessCookieSessions = new WeakSet<Session>()
  private pendingHarnessLoad: PendingHarnessLoad | undefined
  private harnessLoadProbeTimer: NodeJS.Timeout | undefined
  private harnessLoadProbeInFlight = false
  private ipcRegistered = false
  private theme: ColorTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  private themeProbeTimer: NodeJS.Timeout | undefined
  private themeProbeInFlight = false
  private themeProbeGeneration = 0
  private themePreferenceRevision = 0
  private pluginFailureProbeTimer: NodeJS.Timeout | undefined
  private pluginFailureProbeInFlight = false
  private contextMenuSequence = 0
  private pendingContextMenu: PendingDesktopContextMenu | undefined
  private readonly browserDevTools = new BrowserDevToolsController()

  constructor(
    private readonly runtime: HarnessRuntimeManager,
    private readonly development: DevelopmentService,
    private readonly pluginRecovery?: PluginRecoveryService,
    private readonly browser?: DesktopBrowserService,
    private readonly plugins?: PluginManagementService,
    private readonly rendererUrl?: string,
    private readonly desktopUpdates?: DesktopUpdateService,
    private readonly prepareDesktopInstall?: () => Promise<void>,
  ) {
    this.runtime.on('update-state', () => this.publishState())
    this.runtime.on(RUNTIME_PREPARATION_PROGRESS_EVENT, (progress: unknown) => {
      if (
        this.harnessLifecycle !== 'starting'
        || this.harnessVersion !== undefined
        || typeof progress !== 'number'
        || !Number.isFinite(progress)
      ) return
      this.runtimePreparationProgress = Math.min(100, Math.max(0, Math.round(progress)))
      this.publishState()
    })
    this.development.on('state', () => this.publishState())
    this.desktopUpdates?.on('state', () => this.publishState())
    this.browser?.on('state', () => this.publishState())
    this.browser?.on('context-menu', (params: ContextMenuParams, contents: WebContents, source: 'floating' | 'page') => {
      void this.openBrowserContextMenu(params, contents, source)
    })
    this.browser?.on('context-menu-dismiss', (requestId: string, restoreFocus = true) => {
      void this.dismissContextMenu(requestId, restoreFocus)
    })
    this.browser?.on('menu-interaction', () => this.resetContextMenuPresentation())
    this.browser?.on('application-menu-action', (action: DesktopApplicationMenuAction) => {
      void this.handleApplicationMenuAction(action)
    })
  }

  async create(): Promise<void> {
    if (this.window !== undefined && !this.window.isDestroyed()) {
      this.focus()
      return
    }

    const startupPreference = await readStartupThemePreference(this.runtime.harnessHome, this.development.currentSettings?.patchPath)
    this.theme = this.applyThemePreference(startupPreference)
    this.browserDevTools.setTheme(this.theme)
    this.browser?.setTheme(this.theme)

    const developerToolsEnabled = !app.isPackaged || process.argv.includes('--enable-devtools')
    const isMac = process.platform === 'darwin'
    const platform = this.desktopPlatform()
    const opaqueBackground = this.theme === 'dark' ? '#101114' : '#f4f5f7'
    const window = new BrowserWindow({
      width: 1320,
      height: 860,
      minWidth: 900,
      minHeight: 600,
      show: false,
      ...(isMac
        ? {
            titleBarStyle: 'hiddenInset' as const,
            trafficLightPosition: { x: 14, y: 13 },
          }
        : { frame: false }),
      backgroundColor: process.platform === 'win32' ? '#00FFFFFF' : opaqueBackground,
      ...(process.platform === 'win32' ? { backgroundMaterial: 'acrylic' as const } : {}),
      title: 'DFY DSH Desktop',
      icon: this.resourcePath('app-icon.png'),
      webPreferences: {
        preload: fileURLToPath(new URL('../preload.cjs', import.meta.url)),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        devTools: developerToolsEnabled,
      },
    })
    this.window = window
    const browserSession = window.webContents.session
    if (!this.harnessCookieSessions.has(browserSession)) {
      // Electron keeps only one listener per event. Install once per session,
      // and read the current origin dynamically as Harness restarts.
      browserSession.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1:*/*', 'ws://127.0.0.1:*/*'] }, (details, callback) => {
        callback({ requestHeaders: filterHarnessRequestCookies(details.url, details.requestHeaders, this.harnessOrigin, this.rendererOrigin) })
      })
      this.harnessCookieSessions.add(browserSession)
    }
    installImageContextCapture(window.webContents)
    installWindowMenuDismissal(window, () => {
      this.browser?.closeMenu()
      this.resetContextMenu()
      if (!window.webContents.isDestroyed()) {
        // A native title-bar interaction has no DOM target. Reuse the shell's
        // outside-pointer dismissal without synthesizing a page mouse event.
        window.webContents.send(POINTER_INPUT_CHANNEL, { x: -1, y: -1, button: 'left' } satisfies DesktopPointerInput)
      }
    })

    window.on('maximize', () => this.publishState())
    window.on('unmaximize', () => this.publishState())
    window.on('closed', () => {
      this.stopThemeSync()
      this.stopPluginFailureProbe()
      this.cancelPendingHarnessLoad(new Error('桌面窗口已关闭。'))
      this.pendingContextMenu = undefined
      this.browser?.detachWindow()
      this.window = undefined
    })

    installExternalWindowHandling(window, (url) => this.harnessOrigin !== undefined && this.safeOrigin(url) === this.harnessOrigin)
    if (!developerToolsEnabled) {
      window.webContents.on('devtools-opened', () => window.webContents.closeDevTools())
    }
    window.webContents.on('before-input-event', (event, input) => {
      const key = input.key.toLowerCase()
      // Keep shell reload blocked without swallowing Harness commands such as
      // Ctrl/Cmd+Shift+R (rename) and Ctrl/Cmd+Alt+R (refresh the current panel).
      if (key === 'f5' || (key === 'r' && (input.control || input.meta) && !input.alt && !input.shift)) event.preventDefault()
      if (input.alt || input.meta || key === 'alt' || key === 'meta' || key === 'os' || key === 'super') {
        const contextRequestId = this.browser?.closeMenu()
        if (contextRequestId !== undefined) void this.dismissContextMenu(contextRequestId, false)
      }
    })
    window.webContents.on('before-mouse-event', (_event, input) => {
      if (input.type !== 'mouseDown') return
      if (input.button !== 'left' && input.button !== 'middle' && input.button !== 'right') return
      const contextRequestId = this.browser?.closeMenu()
      if (contextRequestId !== undefined) void this.dismissContextMenu(contextRequestId, true)
      const pointer: DesktopPointerInput = {
        x: Math.round(input.x),
        y: Math.round(input.y),
        button: input.button,
      }
      window.webContents.send(POINTER_INPUT_CHANNEL, pointer)
    })
    window.webContents.on('context-menu', (event, params) => {
      if (!this.isSupportedContextMenu(params)) return
      event.preventDefault()
      void this.openContextMenu(params)
    })
    window.webContents.on('will-frame-navigate', (details) => {
      if (details.isMainFrame) return
      if (this.safeOrigin(details.url) === this.harnessOrigin) return
      details.preventDefault()
      if (details.url.startsWith('https://') || details.url.startsWith('http://')) {
        void shell.openExternal(details.url)
      }
    })
    window.webContents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame) => {
      if (!isMainFrame && this.safeOrigin(url) === this.harnessOrigin) {
        this.handleHarnessFrameLoaded(url)
        void this.detectHarnessPluginFailure()
      }
    })
    window.webContents.on('did-frame-finish-load', (_event, isMainFrame) => {
      if (isMainFrame) return
      const frame = this.findHarnessFrame()
      if (frame !== undefined) {
        this.handleHarnessFrameLoaded(frame.url)
        void this.detectHarnessPluginFailure()
      }
    })
    window.webContents.on('did-fail-load', (_event, code, description, validatedUrl, isMainFrame) => {
      if (isMainFrame || code === -3 || this.safeOrigin(validatedUrl) !== this.harnessOrigin) return
      this.setHarnessError(`页面加载失败：${description} (${code}) ${validatedUrl}`)
    })

    if (!this.ipcRegistered) this.registerIpc()
    const rendererDevUrl = !app.isPackaged
      ? process.env.HARNESS_DESKTOP_RENDERER_URL
      : undefined
    const rendererUrl = rendererDevUrl ?? this.rendererUrl
    this.rendererOrigin = rendererUrl === undefined ? undefined : this.safeOrigin(rendererUrl)
    if (rendererUrl !== undefined) {
      const url = new URL(rendererUrl)
      url.searchParams.set('theme', this.theme)
      url.searchParams.set('platform', platform)
      await window.loadURL(url.toString())
    } else {
      await window.loadFile(join(app.getAppPath(), 'dist', 'renderer', 'index.html'), {
        query: { theme: this.theme, platform },
      })
    }
    await this.browser?.attachWindow(window)
    window.show()
    this.publishState()
  }

  setRuntimePreparing(): void {
    this.resetContextMenu()
    this.stopThemeSync()
    this.stopPluginFailureProbe()
    this.cancelPendingHarnessLoad(new Error('Harness 运行时正在准备。'))
    this.harnessVersion = undefined
    this.harnessUrl = undefined
    this.harnessOrigin = undefined
    this.harnessLifecycle = 'starting'
    this.pluginFailures = []
    this.pluginDiagnosticGeneration += 1
    this.runtimePreparationProgress = undefined
    this.harnessMessage = app.isPackaged && process.platform === 'win32'
      ? '首次启动正在解压 Harness 运行时，请稍候…'
      : '正在准备本地 Harness 运行时…'
    this.publishState()
  }

  setHarnessStarting(version: string): void {
    this.resetContextMenu()
    this.stopThemeSync()
    this.stopPluginFailureProbe()
    this.cancelPendingHarnessLoad(new Error('Harness 启动目标已变更。'))
    this.harnessVersion = version
    this.harnessUrl = undefined
    this.harnessOrigin = undefined
    this.harnessLifecycle = 'starting'
    this.pluginFailures = []
    this.pluginDiagnosticGeneration += 1
    this.runtimePreparationProgress = undefined
    this.harnessMessage = '正在启动 Harness…'
    this.publishState()
  }

  async showHarness(url: string, version: string): Promise<void> {
    this.resetContextMenu()
    this.cancelPendingHarnessLoad(new Error('Harness 页面加载目标已变更。'))
    this.harnessVersion = version
    this.harnessUrl = url
    this.harnessLoadId += 1
    this.harnessOrigin = new URL(url).origin
    this.harnessLifecycle = 'starting'
    this.pluginFailures = []
    this.pluginDiagnosticGeneration += 1
    this.runtimePreparationProgress = undefined
    this.harnessMessage = '正在加载 Harness 界面…'

    const loadPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingHarnessLoad?.url !== url) return
        clearTimeout(this.pendingHarnessLoad.readyFallback)
        this.pendingHarnessLoad = undefined
        this.stopHarnessLoadProbe()
        reject(new Error(`Harness 页面在 ${HARNESS_LOAD_TIMEOUT_MS / 1000} 秒内没有完成加载。`))
      }, HARNESS_LOAD_TIMEOUT_MS)
      const readyFallback = setTimeout(() => this.handleHarnessFrameLoaded(url), HARNESS_LOAD_READY_FALLBACK_MS)
      this.pendingHarnessLoad = { url, resolve, reject, timer, readyFallback }
    })

    this.publishState()
    void this.probeHarnessFrameReady(url)
    await loadPromise
  }

  setHarnessError(message: string): void {
    this.resetContextMenu()
    this.stopThemeSync()
    this.stopPluginFailureProbe()
    this.cancelPendingHarnessLoad(new Error(message))
    this.harnessLifecycle = 'error'
    this.harnessMessage = message
    this.runtimePreparationProgress = undefined
    this.harnessUrl = undefined
    this.harnessOrigin = undefined
    this.publishState()
  }

  async reportPluginFailures(failures: PluginInitializationFailure[]): Promise<void> {
    if (failures.length === 0) return
    const generation = this.pluginDiagnosticGeneration
    const described = await this.pluginRecovery?.describe(failures) ?? failures
    if (generation !== this.pluginDiagnosticGeneration) return
    const combined = new Map(this.pluginFailures.map((failure) => [`${failure.entryId}\0${failure.pluginName}`, failure]))
    for (const failure of described) combined.set(`${failure.entryId}\0${failure.pluginName}`, failure)
    this.pluginFailures = [...combined.values()]
    this.publishState()
  }

  focus(): void {
    const window = this.window
    if (window === undefined || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  getBrowserWindow(): BrowserWindow | undefined {
    const window = this.window
    return window !== undefined && !window.isDestroyed() ? window : undefined
  }

  async setHarnessPluginActive(request: PluginActivationRequest): Promise<PluginActivationOutcome | undefined> {
    // This desktop starts the web Profile. Other Profiles only have durable
    // configuration until a separate Harness process starts them.
    if (request.profile !== 'web') return undefined
    const frame = this.findHarnessFrame()
    if (this.harnessLifecycle !== 'ready' || frame === undefined || !this.isHarnessFrame(frame)) {
      throw new Error('Harness 尚未就绪，请启动后再更改插件启用状态。')
    }
    const result: unknown = await frame.executeJavaScript(`(async () => {
      if (location.origin !== ${JSON.stringify(this.harnessOrigin)}) throw new Error('Harness 页面已变更，请重试。');
      const transport = window[Symbol.for('dsh.desktop.plugin-manager.transport.v1')];
      if (typeof transport?.setBundleEnabled !== 'function') throw new Error('DSH 插件管理器尚未就绪，请稍后重试。');
      return await transport.setBundleEnabled(${JSON.stringify(request.packageName)}, ${JSON.stringify(request.active)});
    })()`)
    if (result === null || typeof result !== 'object') throw new Error('DSH 插件管理器返回了无效结果。')
    const value = result as Partial<PluginActivationOutcome>
    if (value.target !== request.packageName || typeof value.changed !== 'boolean'
      || !['applied', 'restart-required', 'overridden', 'failed', 'cancelled'].includes(String(value.application))) {
      throw new Error('DSH 插件管理器返回了无效结果。')
    }
    return value as PluginActivationOutcome
  }

  focusHarnessSession(sessionId: string): void {
    if (sessionId.length === 0 || sessionId.length > 240 || /[\r\n\0]/u.test(sessionId)) return
    this.focus()
    const frame = this.findHarnessFrame()
    if (frame === undefined) return
    const message = JSON.stringify({
      source: 'dfy-dsh-desktop',
      type: 'notification-click',
      sessionId,
    })
    void frame.executeJavaScript(`window.postMessage(${message}, location.origin)`).catch(() => undefined)
  }

  async answerNotificationApproval(
    request: DesktopNotificationApproval,
    decision: DesktopApprovalDecision,
  ): Promise<'answered' | 'expired'> {
    if (decision !== 'allowed-once' && decision !== 'rejected') return 'expired'
    const frame = this.findHarnessFrame()
    if (frame === undefined || !this.isHarnessFrame(frame)) return 'expired'
    const origin = this.harnessOrigin
    const payload = JSON.stringify({ ...request, decision })
    // Execute only in the current Harness document. The client capability is
    // bound to the original approval and expires on replacement or reload.
    const result: unknown = await frame.executeJavaScript(`(async () => {
      if (location.origin !== ${JSON.stringify(origin)}) return 'expired';
      const transport = window[Symbol.for('dsh.desktop.notification-approval.transport.v1')];
      if (typeof transport?.answer !== 'function') return 'expired';
      return await transport.answer(${payload});
    })()`)
    return result === 'answered' ? 'answered' : 'expired'
  }

  private registerIpc(): void {
    this.ipcRegistered = true
    ipcMain.handle('desktop:get-state', () => this.getState())
    ipcMain.handle('desktop:window-action', (_event, action: WindowAction) => this.windowAction(action))
    ipcMain.handle('desktop:harness-frame-loaded', (event, url: string) => {
      if (event.sender !== this.window?.webContents) return
      this.handleHarnessFrameLoaded(url)
      void this.detectHarnessPluginFailure()
    })
    ipcMain.handle('desktop:harness-theme-changed', (event, value: unknown, loadId: unknown) => {
      if (event.sender !== this.window?.webContents || event.senderFrame !== this.window?.webContents.mainFrame
        || this.harnessOrigin === undefined || loadId !== this.harnessLoadId) return
      const preference = parseHarnessThemePreference(value)
      if (preference === undefined) return
      this.themePreferenceRevision += 1
      this.synchronizeTheme(preference)
    })
    ipcMain.handle('desktop:title-menu-action', (_event, action: TitleMenuAction) => this.titleMenuAction(action))
    ipcMain.handle('desktop:check-update', () => this.runtime.checkForUpdates({ download: false }))
    ipcMain.handle('desktop:install-update-version', (_event, version: string) => this.runtime.installHarnessVersion(version))
    ipcMain.handle('desktop:open-harness-release', async (event, version: string) => {
      if (event.sender !== this.window?.webContents) return
      await shell.openExternal(resolveHarnessReleaseUrl(version))
    })
    ipcMain.handle('desktop:restart-update', async () => {
      if (this.runtime.updateState.status !== 'ready') return
      await this.development.restartHarness()
    })
    ipcMain.handle('desktop:check-application-update', (event) => {
      if (event.sender !== this.window?.webContents) return
      return this.desktopUpdates?.checkForUpdates()
    })
    ipcMain.handle('desktop:download-application-update', (event) => {
      if (event.sender !== this.window?.webContents) return
      return this.desktopUpdates?.downloadUpdate()
    })
    ipcMain.handle('desktop:open-application-release', async (event) => {
      if (event.sender !== this.window?.webContents || this.desktopUpdates === undefined) return
      await shell.openExternal(this.desktopUpdates.releasesUrl)
    })
    ipcMain.handle('desktop:install-application-update', async (event) => {
      if (event.sender !== this.window?.webContents || this.desktopUpdates === undefined) return
      const installerPath = await this.desktopUpdates.installerPath()
      await this.prepareDesktopInstall?.()
      const message = await shell.openPath(installerPath)
      if (message.length > 0) throw new Error(`无法打开桌面端安装包：${message}`)
      app.quit()
    })
    ipcMain.handle('desktop:development-choose-patch', () => this.development.choosePatch())
    ipcMain.handle('desktop:development-clear-patch', () => this.development.clearPatch())
    ipcMain.handle('desktop:development-restart', () => this.development.restartHarness())
    ipcMain.handle('desktop:development-copy-harness-url', (event) => {
      if (event.sender !== this.window?.webContents) return
      if (this.harnessUrl === undefined) throw new Error('Harness 尚未启动。')
      clipboard.writeText(this.harnessUrl)
    })
    ipcMain.handle('desktop:development-open-harness-url', async (event) => {
      if (event.sender !== this.window?.webContents) return
      if (this.harnessUrl === undefined) throw new Error('Harness 尚未启动。')
      await shell.openExternal(this.harnessUrl)
    })
    ipcMain.handle('desktop:development-cli-enabled', (event, enabled: boolean) => {
      if (event.sender !== this.window?.webContents || typeof enabled !== 'boolean') return
      return this.development.setCliEnabled(enabled)
    })
    ipcMain.handle('desktop:development-lan-enabled', (event, enabled: boolean) => {
      if (event.sender !== this.window?.webContents || event.senderFrame !== event.sender.mainFrame || typeof enabled !== 'boolean') return
      return this.development.setLanEnabled(enabled)
    })
    ipcMain.handle('desktop:plugin-recovery-disable', async (_event, entryIds: unknown) => await this.recoverFailedPlugins(entryIds))
    ipcMain.handle('desktop:plugin-recovery-restore', async (_event, entryId: string) => await this.restoreRecoveredPlugin(entryId))
    ipcMain.handle('desktop:development-run-plugin', (_event, request: DevelopmentPluginRequest) => this.development.runPlugin(request))
    ipcMain.handle('desktop:plugins-inventory', (event) => {
      if (event.sender !== this.window?.webContents) return
      return this.plugins?.getInventory()
    })
    ipcMain.handle('desktop:plugins-dfy-catalog', (event) => {
      if (event.sender !== this.window?.webContents) return
      if (this.plugins === undefined) throw new Error('插件管理服务尚未准备完成。')
      return this.plugins.getDfyCatalog()
    })
    ipcMain.handle('desktop:plugins-dfy-mutate', (event, request: DfyPluginMutationRequest) => {
      if (event.sender !== this.window?.webContents) return
      if (this.plugins === undefined) throw new Error('插件管理服务尚未准备完成。')
      return this.plugins.mutateDfyPlugins(request)
    })
    ipcMain.handle('desktop:plugins-choose-local', (event) => {
      if (event.sender !== this.window?.webContents) return
      return this.plugins?.chooseLocalDirectory()
    })
    ipcMain.handle('desktop:plugins-install', (event, request: PluginInstallRequest) => {
      if (event.sender !== this.window?.webContents) return
      if (this.plugins === undefined) throw new Error('插件管理服务尚未准备完成。')
      return this.plugins.install(request)
    })
    ipcMain.handle('desktop:plugins-update', (event, request: PluginUpdateRequest) => {
      if (event.sender !== this.window?.webContents) return
      if (this.plugins === undefined) throw new Error('插件管理服务尚未准备完成。')
      return this.plugins.update(request)
    })
    ipcMain.handle('desktop:plugins-remove', (event, request: PluginRemoveRequest) => {
      if (event.sender !== this.window?.webContents) return
      if (this.plugins === undefined) throw new Error('插件管理服务尚未准备完成。')
      return this.plugins.remove(request)
    })
    ipcMain.handle('desktop:plugins-set-active', (event, request: PluginActivationRequest) => {
      if (event.sender !== this.window?.webContents) return
      if (this.plugins === undefined) throw new Error('插件管理服务尚未准备完成。')
      return this.plugins.setActive(request)
    })
    ipcMain.handle('desktop:plugins-copy-text', (event, text: string) => {
      if (event.sender !== this.window?.webContents) return
      if (typeof text !== 'string' || text.length === 0 || text.length > 4_096 || /[\r\n\0]/u.test(text)) {
        throw new Error('要复制的插件信息无效。')
      }
      clipboard.writeText(text)
    })
    ipcMain.handle('desktop:plugins-open-documentation', async (event) => {
      if (event.sender !== this.window?.webContents) return
      await shell.openExternal(HARNESS_PLUGIN_DOCUMENTATION_URL)
    })
    ipcMain.handle('desktop:plugins-open-dfy-repository', async (event, packageName: unknown) => {
      if (event.sender !== this.window?.webContents) return
      if (this.plugins === undefined) throw new Error('插件管理服务尚未准备完成。')
      await shell.openExternal(this.plugins.getDfyRepositoryUrl(packageName))
    })
    ipcMain.handle('desktop:browser-panel-open', async (event, open: boolean) => {
      if (event.sender !== this.window?.webContents || typeof open !== 'boolean') return
      await this.browser?.setPanelOpen(open)
    })
    ipcMain.handle('desktop:browser-display-mode', async (event, mode: BrowserDisplayMode) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.setDisplayMode(mode)
    })
    ipcMain.handle('desktop:claim-shell-menu', (event) => {
      if (event.sender !== this.window?.webContents) return
      this.browser?.closeMenu()
      this.resetContextMenu()
    })
    ipcMain.handle('desktop:browser-open-menu', async (event, kind: BrowserMenuKind, anchor: DesktopBrowserMenuAnchor) => {
      if (event.sender !== this.window?.webContents) return
      const applicationState: DesktopApplicationMenuState | undefined = kind === 'application'
        ? {
            appVersion: app.getVersion(),
            ...(this.harnessVersion === undefined ? {} : { harnessVersion: this.harnessVersion }),
            updateStatus: this.runtime.updateState.status,
            ...(this.runtime.updateState.version === undefined ? {} : { updateVersion: this.runtime.updateState.version }),
            ...(this.runtime.updateState.latestVersion === undefined ? {} : { updateLatestVersion: this.runtime.updateState.latestVersion }),
            ...(this.runtime.updateState.progress === undefined ? {} : { updateProgress: this.runtime.updateState.progress }),
            desktopUpdate: this.desktopUpdates?.state ?? { status: 'idle' },
            patchEnabled: Boolean(this.development.state.patchPath),
          }
        : undefined
      await this.browser?.openPageMenu(kind, anchor, applicationState)
    })
    ipcMain.handle('desktop:browser-zoom-factor', async (event, factor: number) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.setZoomFactor(factor)
    })
    ipcMain.handle('desktop:browser-device-viewport', async (event, viewport: DesktopBrowserViewport | null) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.setDeviceViewport(viewport)
    })
    ipcMain.handle('desktop:browser-device-preview', async (event, viewport: DesktopBrowserViewport) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.previewDeviceViewport(viewport)
    })
    ipcMain.handle('desktop:browser-view-bounds', async (event, bounds: DesktopBrowserViewBounds | null) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.setViewBounds(bounds)
    })
    ipcMain.handle('desktop:browser-shell-snapshot', async (event) => {
      if (event.sender !== this.window?.webContents) return
      return await this.browser?.refreshShellSnapshot()
    })
    ipcMain.handle('desktop:browser-shell-overlay', async (event, bounds: DesktopBrowserViewBounds | null) => {
      if (event.sender !== this.window?.webContents) return
      return await this.browser?.setShellOverlay(bounds)
    })
    ipcMain.handle('desktop:browser-shell-overlay-commit', async (event) => {
      if (event.sender !== this.window?.webContents) return
      this.browser?.commitShellOverlay()
    })
    ipcMain.handle('desktop:browser-navigate', async (event, value: string) => {
      if (event.sender !== this.window?.webContents || typeof value !== 'string') return
      await this.browser?.navigate(value)
    })
    ipcMain.handle('desktop:browser-navigation-action', async (event, action: DesktopBrowserNavigationAction) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.navigationAction(action)
    })
    ipcMain.handle('desktop:browser-new-tab', async (event) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.createManualTab()
    })
    ipcMain.handle('desktop:browser-select-tab', async (event, tabId: string) => {
      if (event.sender !== this.window?.webContents || typeof tabId !== 'string') return
      await this.browser?.selectTab(tabId)
    })
    ipcMain.handle('desktop:browser-close-tab', async (event, tabId: string) => {
      if (event.sender !== this.window?.webContents || typeof tabId !== 'string') return
      await this.browser?.closeTab(tabId, true)
    })
    ipcMain.handle('desktop:browser-history', (event) => {
      if (event.sender !== this.window?.webContents) return []
      return this.browser?.getHistory() ?? []
    })
    ipcMain.handle('desktop:browser-clear-history', async (event) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.clearHistory()
    })
    ipcMain.handle('desktop:browser-clear-data', async (event) => {
      if (event.sender !== this.window?.webContents) return
      await this.browser?.clearBrowsingData()
    })
    ipcMain.handle('desktop:context-menu-select', async (event, request: DesktopContextMenuActionRequest) => {
      if (event.sender !== this.window?.webContents && this.browser?.ownsMenuWebContents(event.sender) !== true) return
      await this.selectContextMenuItem(request)
    })
    ipcMain.handle('desktop:context-menu-dismiss', async (event, requestId: string, restoreFocus: boolean) => {
      if (event.sender !== this.window?.webContents && this.browser?.ownsMenuWebContents(event.sender) !== true) return
      await this.dismissContextMenu(requestId, restoreFocus !== false)
    })
  }

  private isHarnessContextMenu(params: ContextMenuParams): boolean {
    const frame = params.frame
    return frame !== null && this.isHarnessFrame(frame)
  }

  private isHarnessFrame(frame: WebFrameMain): boolean {
    return !frame.isDestroyed()
      && frame.parent !== null
      && this.harnessOrigin !== undefined
      && this.safeOrigin(frame.url) === this.harnessOrigin
  }

  private isShellFrame(frame: WebFrameMain): boolean {
    const window = this.window
    return window !== undefined
      && !window.isDestroyed()
      && !frame.isDestroyed()
      && frame.parent === null
  }

  private isSupportedContextMenu(params: ContextMenuParams): boolean {
    const frame = params.frame
    return frame !== null && ((params.isEditable && this.isShellFrame(frame)) || this.isHarnessContextMenu(params))
  }

  private async openContextMenu(params: ContextMenuParams): Promise<void> {
    const frame = params.frame
    if (frame === null || !this.isSupportedContextMenu(params)) return
    const window = this.window
    if (window === undefined || window.isDestroyed() || window.webContents.isLoadingMainFrame()) return
    const harnessContext = this.isHarnessFrame(frame)
    this.browser?.closeMenu()
    this.resetContextMenuPresentation()
    const sequence = this.contextMenuSequence

    const builtins = buildBuiltinContextMenuItems(params, {
      embeddedBrowserEnabled: this.browser?.state.settings.enabled === true,
    })
    const pluginCollectionPromise = harnessContext
      ? this.collectPluginContextMenu(frame)
      : Promise.resolve(undefined)

    if (
      builtins.some((entry) => entry.kind === 'item')
      && sequence === this.contextMenuSequence
      && (this.isShellFrame(frame) || this.isHarnessFrame(frame))
    ) {
      const requestId = `menu-${Date.now().toString(36)}-${sequence.toString(36)}`
      this.pendingContextMenu = {
        requestId,
        frame,
        contents: window.webContents,
        x: params.x,
        y: params.y,
        linkURL: params.linkURL,
        srcURL: params.srcURL,
        selectionText: params.selectionText,
        isEditable: params.isEditable,
        items: builtins,
        allowedItemIds: new Set(builtins.flatMap((entry) => entry.kind === 'item' && entry.enabled ? [entry.id] : [])),
      }
      const pending = this.pendingContextMenu
      if (pending.allowedItemIds.has('desktop.copy-image')) {
        if (!await this.prepareImageContextMenu(pending, params, pluginCollectionPromise)) return
        window.webContents.send(CONTEXT_MENU_CHANNEL, {
          requestId, x: params.x, y: params.y, items: pending.items,
        } satisfies DesktopContextMenuRequest)
        return
      }
      const request: DesktopContextMenuRequest = { requestId, x: params.x, y: params.y, items: builtins }
      window.webContents.send(CONTEXT_MENU_CHANNEL, request)
      void pluginCollectionPromise.then((pluginCollection) => {
        this.updateOpenContextMenuWithPlugins(sequence, requestId, frame, params, pluginCollection)
      })
      return
    }

    const pluginCollection = await pluginCollectionPromise
    if (sequence !== this.contextMenuSequence || (!this.isShellFrame(frame) && !this.isHarnessFrame(frame))) {
      if (pluginCollection !== undefined) void this.releasePluginContextMenu({
        frame,
        pluginToken: pluginCollection.token,
      }, false)
      return
    }

    const effectiveLinkURL = params.linkURL || pluginCollection?.linkURL || ''
    const effectiveBuiltins = effectiveLinkURL === params.linkURL
      ? builtins
      : buildBuiltinContextMenuItems({ ...params, linkURL: effectiveLinkURL }, {
        embeddedBrowserEnabled: this.browser?.state.settings.enabled === true,
      })
    const items = appendPluginContextMenuItems(effectiveBuiltins, pluginCollection?.items ?? [])
    if (!items.some((entry) => entry.kind === 'item')) return
    const requestId = `menu-${Date.now().toString(36)}-${sequence.toString(36)}`
    this.pendingContextMenu = {
      requestId,
      frame,
      contents: window.webContents,
      x: params.x,
      y: params.y,
      linkURL: effectiveLinkURL,
      srcURL: params.srcURL,
      selectionText: params.selectionText,
      isEditable: params.isEditable,
      items,
      allowedItemIds: new Set(items.flatMap((entry) => entry.kind === 'item' && entry.enabled ? [entry.id] : [])),
      ...(pluginCollection === undefined ? {} : { pluginToken: pluginCollection.token }),
    }
    const request: DesktopContextMenuRequest = {
      requestId,
      x: params.x,
      y: params.y,
      items,
    }
    window.webContents.send(CONTEXT_MENU_CHANNEL, request)
  }

  private updateOpenContextMenuWithPlugins(
    sequence: number,
    requestId: string,
    frame: WebFrameMain,
    params: ContextMenuParams,
    pluginCollection: PluginContextMenuCollection | undefined,
    publish = true,
  ): void {
    if (pluginCollection === undefined) return
    const pending = this.pendingContextMenu
    if (
      pending === undefined
      || pending.requestId !== requestId
      || sequence !== this.contextMenuSequence
      || frame.isDestroyed()
    ) {
      void this.releasePluginContextMenu({ frame, pluginToken: pluginCollection.token }, false)
      return
    }
    const effectiveLinkURL = params.linkURL || pluginCollection.linkURL || ''
    const effectiveBuiltins = buildBuiltinContextMenuItems({ ...params, linkURL: effectiveLinkURL }, {
      embeddedBrowserEnabled: this.browser?.state.settings.enabled === true,
      imageCanReveal: pending.imageRevealPath !== undefined,
      inspectElementEnabled: pending.canInspectElement === true,
    })
    const items = appendPluginContextMenuItems(effectiveBuiltins, pluginCollection.items)
    pending.linkURL = effectiveLinkURL
    pending.items = items
    pending.allowedItemIds = new Set(items.flatMap((entry) => entry.kind === 'item' && entry.enabled ? [entry.id] : []))
    pending.pluginToken = pluginCollection.token
    if (publish) this.window?.webContents.send(CONTEXT_MENU_CHANNEL, {
      requestId,
      x: pending.x,
      y: pending.y,
      items,
    } satisfies DesktopContextMenuRequest)
  }

  private async openBrowserContextMenu(
    params: ContextMenuParams,
    contents: WebContents,
    source: 'floating' | 'page',
  ): Promise<void> {
    const frame = params.frame
    if (frame === null || frame.isDestroyed() || contents.isDestroyed()) return
    this.browser?.closeMenu()
    this.resetContextMenuPresentation()
    const sequence = this.contextMenuSequence

    const items = buildBuiltinContextMenuItems(params, {
      embeddedBrowserEnabled: true,
      inspectElementEnabled: source === 'page',
    })
      .filter((entry) => entry.kind === 'separator' || entry.id !== 'desktop.open-link-in-browser')
    while (items[0]?.kind === 'separator') items.shift()
    while (items.at(-1)?.kind === 'separator') items.pop()
    if (!items.some((entry) => entry.kind === 'item')) return

    const requestId = `menu-${Date.now().toString(36)}-${sequence.toString(36)}`
    this.pendingContextMenu = {
      requestId,
      frame,
      contents,
      x: params.x,
      y: params.y,
      linkURL: params.linkURL,
      srcURL: params.srcURL,
      selectionText: params.selectionText,
      isEditable: params.isEditable,
      items,
      allowedItemIds: new Set(items.flatMap((entry) => entry.kind === 'item' && entry.enabled ? [entry.id] : [])),
      canInspectElement: source === 'page',
    }
    const pending = this.pendingContextMenu
    if (pending.allowedItemIds.has('desktop.copy-image') && !await this.prepareImageContextMenu(pending, params)) return
    const request: DesktopContextMenuRequest = { requestId, x: params.x, y: params.y, items: pending.items }
    if (await this.browser?.openContextMenu(request, source) !== true) {
      if (this.pendingContextMenu === pending) this.pendingContextMenu = undefined
    }
  }

  private async prepareImageContextMenu(
    pending: PendingDesktopContextMenu,
    params: ContextMenuParams,
    plugins: Promise<PluginContextMenuCollection | undefined> = Promise.resolve(undefined),
  ): Promise<boolean> {
    const documentUrl = pending.frame.url
    const cancel = (): void => {
      if (this.pendingContextMenu === pending) this.resetContextMenu()
    }
    const mouse = (_event: unknown, input: { type: string }): void => {
      if (input.type === 'mouseDown') cancel()
    }
    const key = (_event: unknown, input: { type: string }): void => {
      if (input.type === 'keyDown') cancel()
    }
    pending.contents.on('before-mouse-event', mouse)
    pending.contents.on('before-input-event', key)
    pending.contents.on('did-start-navigation', cancel)
    pending.contents.on('destroyed', cancel)
    try {
      // Assemble image and plugin actions before the first paint, so discovering
      // an original file cannot insert a row into an already visible menu.
      const [path, pluginCollection] = await Promise.all([this.findImageRevealPath(pending), plugins])
      if (this.pendingContextMenu !== pending || pending.contents.isDestroyed()
        || pending.frame.isDestroyed() || pending.frame.url !== documentUrl) {
        cancel()
        if (pluginCollection !== undefined) void this.releasePluginContextMenu({
          frame: pending.frame, pluginToken: pluginCollection.token,
        }, false)
        return false
      }
      if (path !== undefined) {
        pending.imageRevealPath = path
        const reveal = buildBuiltinContextMenuItems(params, {
          imageCanReveal: true,
          inspectElementEnabled: pending.canInspectElement === true,
        })
          .find((entry) => entry.kind === 'item' && entry.id === 'desktop.reveal-image')
        if (reveal !== undefined) {
          const copyIndex = pending.items.findIndex((entry) => entry.kind === 'item' && entry.id === 'desktop.copy-image')
          pending.items = [...pending.items.slice(0, copyIndex + 1), reveal, ...pending.items.slice(copyIndex + 1)]
          pending.allowedItemIds.add('desktop.reveal-image')
        }
      }
      this.updateOpenContextMenuWithPlugins(this.contextMenuSequence, pending.requestId, pending.frame, params, pluginCollection, false)
      return true
    } finally {
      pending.contents.off('before-mouse-event', mouse)
      pending.contents.off('before-input-event', key)
      pending.contents.off('did-start-navigation', cancel)
      pending.contents.off('destroyed', cancel)
    }
  }

  private async findImageRevealPath(pending: PendingDesktopContextMenu): Promise<string | undefined> {
    // Looking for an existing original must not download arbitrary web images on right-click.
    if (!/^file:/iu.test(pending.srcURL)) {
      if (!this.isHarnessFrame(pending.frame)) return
      if (/^https?:/iu.test(pending.srcURL) && this.safeOrigin(pending.srcURL) !== this.harnessOrigin) return
    }
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        findContextMenuImagePath(pending, this.runtime.harnessHome).catch(() => undefined),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), IMAGE_MENU_LOOKUP_TIMEOUT_MS) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private async collectPluginContextMenu(frame: WebFrameMain): Promise<PluginContextMenuCollection | undefined> {
    const collection = frame.executeJavaScript(`${CONTEXT_MENU_TRANSPORT_EXPRESSION}?.collect?.() ?? null`)
      .catch(() => undefined)
    const timeout = new Promise<undefined>((resolve) => {
      setTimeout(resolve, 75)
    })
    return parsePluginContextMenuCollection(await Promise.race([collection, timeout]))
  }

  private async selectContextMenuItem(request: DesktopContextMenuActionRequest): Promise<void> {
    if (request === null || typeof request !== 'object') return
    if (typeof request.requestId !== 'string' || typeof request.itemId !== 'string') return
    const pending = this.pendingContextMenu
    if (pending === undefined || pending.requestId !== request.requestId || !pending.allowedItemIds.has(request.itemId)) return
    this.pendingContextMenu = undefined
    this.browser?.closeMenu()

    const builtin = BUILTIN_CONTEXT_MENU_ACTIONS[request.itemId]
    if (builtin !== undefined) {
      try {
        await this.executeBuiltinContextMenuAction(pending, builtin)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await dialog.showMessageBox(this.mustWindow(), { type: 'error', title: '操作失败', message })
      } finally {
        await this.releasePluginContextMenu(pending, false)
      }
      return
    }
    if (request.itemId.startsWith('plugin.') && pending.pluginToken !== undefined) {
      await this.executePluginContextMenuItem(pending, request.itemId)
    }
  }

  private async dismissContextMenu(requestId: string, restoreFocus: boolean): Promise<void> {
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) return
    const pending = this.pendingContextMenu
    if (pending === undefined || pending.requestId !== requestId) return
    this.pendingContextMenu = undefined
    this.browser?.closeMenu()
    if (restoreFocus) await this.focusContextMenuFrame(pending.frame)
    await this.releasePluginContextMenu(pending, restoreFocus)
  }

  private async executeBuiltinContextMenuAction(
    pending: PendingDesktopContextMenu,
    action: (typeof BUILTIN_CONTEXT_MENU_ACTIONS)[string],
  ): Promise<void> {
    if (action === 'inspect-element') {
      if (pending.canInspectElement !== true || pending.contents.isDestroyed() || pending.frame.isDestroyed()
        || [pending.x, pending.y].some((value) => !Number.isInteger(value) || value < 0 || value > 2_147_483_647)) return
      // Keep the original page and viewport coordinates even if another tab is now active.
      await this.browserDevTools.open(pending.contents)
      if (!pending.contents.isDestroyed() && !pending.frame.isDestroyed()) {
        pending.contents.inspectElement(pending.x, pending.y)
      }
      return
    }
    if (action === 'open-link-in-browser') {
      if (isSupportedBrowserUrl(pending.linkURL) && this.browser?.state.settings.enabled === true) {
        await this.browser.setPanelOpen(true)
        await this.browser.navigate(pending.linkURL, false)
      }
      return
    }
    if (action === 'open-link') {
      if (isSupportedBrowserUrl(pending.linkURL)) await openInDefaultBrowser(pending.linkURL)
      return
    }
    if (action === 'copy-link') {
      if (isSupportedBrowserUrl(pending.linkURL)) clipboard.writeText(pending.linkURL)
      return
    }
    if (action === 'copy-image') {
      if (await this.copyContextMenuImage(pending)) return
      await new Promise((resolve) => setTimeout(resolve, 16))
      if (!pending.contents.isDestroyed()) pending.contents.copyImageAt(pending.x, pending.y)
      return
    }
    if (action === 'save-image') {
      await saveContextMenuImage(pending, this.mustWindow())
      return
    }
    if (action === 'reveal-image') {
      if (pending.imageRevealPath !== undefined) await revealContextMenuImage(pending.imageRevealPath)
      return
    }
    if (pending.frame.isDestroyed()) return

    const command = action === 'select-all' ? 'selectAll' : action
    let executed = false
    try {
      executed = await pending.frame.executeJavaScript(`(() => {
        window.focus()
        const active = document.activeElement
        if (active instanceof HTMLElement) active.focus({ preventScroll: true })
        return document.execCommand(${JSON.stringify(command)})
      })()`) === true
    } catch {
      // The frame may navigate while the menu is open. The webContents fallback
      // below still handles the common case where Chromium kept its edit target.
    }
    if (executed) return

    const contents = pending.contents
    if (contents.isDestroyed()) return
    if (action === 'undo') contents.undo()
    else if (action === 'redo') contents.redo()
    else if (action === 'cut') contents.cut()
    else if (action === 'copy') {
      // Editable fields can transform copied text (e.g. the readable URL bar).
      // Preserve their native copy event instead of writing the display snapshot.
      if (pending.isEditable) contents.copy()
      else if (pending.selectionText.length > 0) clipboard.writeText(pending.selectionText)
      else contents.copy()
    } else if (action === 'paste') contents.paste()
    else if (action === 'select-all') contents.selectAll()
  }

  private async copyContextMenuImage(pending: PendingDesktopContextMenu): Promise<boolean> {
    if (pending.srcURL.length === 0 || pending.frame.isDestroyed()) return false
    try {
      const dataURL = await pending.frame.executeJavaScript(`(async () => {
        const response = await fetch(${JSON.stringify(pending.srcURL)})
        if (!response.ok) throw new Error('Unable to read image')
        const blob = await response.blob()
        const objectURL = URL.createObjectURL(blob)
        try {
          const image = document.createElement('img')
          image.src = objectURL
          await image.decode()
          const width = image.naturalWidth
          const height = image.naturalHeight
          if (width < 1 || height < 1 || width * height > ${MAX_CLIPBOARD_IMAGE_PIXELS}) return null
          const canvas = document.createElement('canvas')
          canvas.width = width
          canvas.height = height
          const context = canvas.getContext('2d')
          if (context === null) return null
          context.drawImage(image, 0, 0)
          return canvas.toDataURL('image/png')
        } finally {
          URL.revokeObjectURL(objectURL)
        }
      })()`)
      if (typeof dataURL !== 'string' || !dataURL.startsWith('data:image/png;base64,')) return false
      const image = nativeImage.createFromDataURL(dataURL)
      if (image.isEmpty()) return false
      clipboard.writeImage(image)
      return true
    } catch {
      // Remote images without CORS access and frames that navigate while the
      // menu is open still get Electron's coordinate-based fallback.
      return false
    }
  }

  private async executePluginContextMenuItem(pending: PendingDesktopContextMenu, itemId: string): Promise<void> {
    const token = pending.pluginToken
    if (token === undefined || pending.frame.isDestroyed()) return
    await pending.frame.executeJavaScript(
      `${CONTEXT_MENU_TRANSPORT_EXPRESSION}?.execute?.(${JSON.stringify(token)}, ${JSON.stringify(itemId)})`,
    ).catch(() => undefined)
  }

  private async focusContextMenuFrame(frame: WebFrameMain): Promise<void> {
    if (frame.isDestroyed()) return
    await frame.executeJavaScript(`(() => {
      window.focus()
      const active = document.activeElement
      if (active instanceof HTMLElement) active.focus({ preventScroll: true })
    })()`).catch(() => undefined)
  }

  private async releasePluginContextMenu(
    pending: Pick<PendingDesktopContextMenu, 'frame' | 'pluginToken'>,
    restoreFocus: boolean,
  ): Promise<void> {
    const token = pending.pluginToken
    if (token === undefined || pending.frame.isDestroyed()) return
    await pending.frame.executeJavaScript(
      `${CONTEXT_MENU_TRANSPORT_EXPRESSION}?.dismiss?.(${JSON.stringify(token)}, ${JSON.stringify(restoreFocus)})`,
    ).catch(() => undefined)
  }

  private resetContextMenuPresentation(): void {
    this.resetContextMenu()
    const contents = this.window?.webContents
    if (contents !== undefined && !contents.isDestroyed()) {
      contents.send(POINTER_INPUT_CHANNEL, { x: -1, y: -1, button: 'left' } satisfies DesktopPointerInput)
    }
  }

  private resetContextMenu(): void {
    this.contextMenuSequence += 1
    const pending = this.pendingContextMenu
    this.pendingContextMenu = undefined
    if (pending !== undefined) void this.releasePluginContextMenu(pending, false)
  }

  private windowAction(action: WindowAction): void {
    const window = this.mustWindow()
    if (action === 'minimize') window.minimize()
    else if (action === 'toggle-maximize') window.isMaximized() ? window.unmaximize() : window.maximize()
    else if (action === 'close') window.close()
  }

  private handleHarnessFrameLoaded(url: string): void {
    if (this.safeOrigin(url) !== this.harnessOrigin) return
    const pending = this.pendingHarnessLoad
    if (pending === undefined || pending.url !== this.harnessUrl) return
    clearTimeout(pending.timer)
    clearTimeout(pending.readyFallback)
    this.pendingHarnessLoad = undefined
    this.stopHarnessLoadProbe()
    this.harnessLifecycle = 'ready'
    this.harnessMessage = undefined
    this.runtimePreparationProgress = undefined
    this.startThemeSync()
    this.startPluginFailureProbe()
    this.publishState()
    pending.resolve()
  }

  private async titleMenuAction(action: TitleMenuAction): Promise<void> {
    const update = this.runtime.updateState
    if (action === 'update') {
      if (update.status === 'checking' || update.status === 'downloading') return
      if (update.status === 'ready') {
        await this.development.restartHarness()
      } else {
        await this.runtime.checkForUpdates({ download: false })
      }
    } else if (action === 'open-changes') {
      await shell.openExternal(resolveHarnessReleaseUrl(this.harnessVersion))
    }
  }

  private async handleApplicationMenuAction(action: DesktopApplicationMenuAction): Promise<void> {
    await this.browser?.setPanelOpen(false)
    const window = this.window
    if (window === undefined || window.isDestroyed() || window.webContents.isDestroyed()) return
    window.webContents.send(APPLICATION_MENU_ACTION_CHANNEL, action)
  }

  private getState(): DesktopState {
    const update = this.runtime.updateState
    const updateVersions = update.versions ?? []
    return {
      appVersion: app.getVersion(),
      platform: this.desktopPlatform(),
      theme: this.theme,
      ...(this.harnessVersion !== undefined ? { harnessVersion: this.harnessVersion } : {}),
      ...(this.harnessUrl !== undefined ? { harnessUrl: this.harnessUrl } : {}),
      harnessLoadId: this.harnessLoadId,
      harnessLifecycle: this.harnessLifecycle,
      ...(this.harnessMessage !== undefined ? { harnessMessage: this.harnessMessage } : {}),
      ...(this.runtimePreparationProgress !== undefined
        ? { runtimePreparationProgress: this.runtimePreparationProgress }
        : {}),
      ...(this.pluginFailures.length > 0 ? { pluginFailures: this.pluginFailures.map((failure) => ({ ...failure })) } : {}),
      disabledPlugins: this.pluginRecovery?.disabledPlugins ?? [],
      updateStatus: update.status,
      ...(update.version !== undefined ? { updateVersion: update.version } : {}),
      ...(update.latestVersion !== undefined ? { updateLatestVersion: update.latestVersion } : {}),
      ...(updateVersions.length === 0 ? {} : { updateVersions }),
      ...(update.progress !== undefined ? { updateProgress: update.progress } : {}),
      ...(update.message !== undefined ? { updateMessage: update.message } : {}),
      desktopUpdate: this.desktopUpdates?.state ?? { status: 'idle' },
      development: this.development.state,
      browser: this.browser?.state ?? {
        settings: { ...DEFAULT_BROWSER_SETTINGS },
        panelOpen: false,
        loading: false,
        url: '',
        title: '浏览器',
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        tabs: [],
      },
      isMaximized: this.window?.isMaximized() ?? false,
    }
  }

  private publishState(): void {
    const window = this.window
    if (window === undefined || window.isDestroyed() || window.webContents.isLoadingMainFrame()) return
    window.webContents.send(STATE_CHANNEL, this.getState())
  }

  private resourcePath(name: string): string {
    return app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), name)
  }

  private findHarnessFrame(): WebFrameMain | undefined {
    const window = this.window
    if (window === undefined || window.isDestroyed() || this.harnessOrigin === undefined) return undefined
    return window.webContents.mainFrame.framesInSubtree.find((frame) => {
      if (frame.parent === null || frame.isDestroyed()) return false
      return frame.name === 'harness-frame' || this.safeOrigin(frame.url) === this.harnessOrigin
    })
  }

  private async probeHarnessFrameReady(url: string): Promise<void> {
    if (this.pendingHarnessLoad?.url !== url) return
    if (this.harnessLoadProbeInFlight) {
      this.scheduleHarnessLoadProbe(url)
      return
    }
    this.harnessLoadProbeInFlight = true
    try {
      const frame = this.findHarnessFrame()
      if (frame !== undefined && this.safeOrigin(frame.url) === this.harnessOrigin) {
        const readyState = await Promise.race([
          frame.executeJavaScript('document.readyState'),
          new Promise<undefined>((resolve) => setTimeout(resolve, 1_000)),
        ])
        if (readyState === 'interactive' || readyState === 'complete') {
          this.handleHarnessFrameLoaded(frame.url)
          return
        }
      }
    } catch {
      // The iframe may be replaced while Harness restarts; retry against the
      // newly attached frame until the normal page-load timeout expires.
    } finally {
      this.harnessLoadProbeInFlight = false
    }
    if (this.pendingHarnessLoad?.url !== url) return
    this.scheduleHarnessLoadProbe(url)
  }

  private scheduleHarnessLoadProbe(url: string): void {
    if (this.harnessLoadProbeTimer !== undefined) clearTimeout(this.harnessLoadProbeTimer)
    this.harnessLoadProbeTimer = setTimeout(() => {
      this.harnessLoadProbeTimer = undefined
      void this.probeHarnessFrameReady(url)
    }, HARNESS_LOAD_PROBE_INTERVAL_MS)
  }

  private stopHarnessLoadProbe(): void {
    if (this.harnessLoadProbeTimer !== undefined) clearTimeout(this.harnessLoadProbeTimer)
    this.harnessLoadProbeTimer = undefined
  }

  private async recoverFailedPlugins(entryIds: unknown): Promise<void> {
    if (this.pluginRecovery === undefined) throw new Error('插件恢复服务不可用。')
    if (!Array.isArray(entryIds) || entryIds.length === 0 || entryIds.some((id) => typeof id !== 'string')) throw new Error('请选择要临时禁用的报错插件。')
    const failures = [...new Set(entryIds)].map((id) => {
      const matches = this.pluginFailures.filter((failure) => failure.entryId === id)
      if (matches.length !== 1 || !matches[0]?.recoverable) throw new Error('所选插件已不在可恢复的错误列表中，请刷新后重试。')
      return matches[0]
    })
    await this.pluginRecovery.disableMany(failures)
    await this.development.restartHarness()
  }

  private async restoreRecoveredPlugin(entryId: string): Promise<void> {
    if (this.pluginRecovery === undefined) throw new Error('插件恢复服务不可用。')
    await this.pluginRecovery.restore(entryId)
    await this.development.restartHarness()
  }

  private startPluginFailureProbe(): void {
    this.stopPluginFailureProbe()
    const deadline = Date.now() + 5_000
    const probe = (): void => {
      if (Date.now() >= deadline) {
        this.stopPluginFailureProbe()
        return
      }
      void this.detectHarnessPluginFailure()
    }
    probe()
    this.pluginFailureProbeTimer = setInterval(probe, 200)
  }

  private stopPluginFailureProbe(): void {
    if (this.pluginFailureProbeTimer !== undefined) clearInterval(this.pluginFailureProbeTimer)
    this.pluginFailureProbeTimer = undefined
  }

  private async detectHarnessPluginFailure(): Promise<void> {
    if (this.pluginFailureProbeInFlight || this.harnessOrigin === undefined) return
    const frame = this.findHarnessFrame()
    if (frame === undefined) return
    this.pluginFailureProbeInFlight = true
    const generation = this.pluginDiagnosticGeneration
    try {
      const text = await frame.executeJavaScript(`(document.body?.innerText ?? '').slice(0, 32000)`) as string
      const failures = parsePluginInitializationFailures(text)
      if (failures.length === 0 || generation !== this.pluginDiagnosticGeneration) return
      this.setHarnessError(`有 ${failures.length} 个插件加载失败，请查看下方原因。`)
      await this.reportPluginFailures(failures)
    } catch {
      // The Harness iframe can be replaced while a restart is in progress.
    } finally {
      this.pluginFailureProbeInFlight = false
    }
  }

  private startThemeSync(): void {
    this.stopThemeSync()
    const generation = this.themeProbeGeneration
    const probe = async (): Promise<void> => {
      if (this.themeProbeInFlight) return
      const frame = this.findHarnessFrame()
      if (frame === undefined) return
      this.themeProbeInFlight = true
      const revision = this.themePreferenceRevision
      try {
        const preference = await this.readConfiguredThemePreference()
        if (generation !== this.themeProbeGeneration || frame !== this.findHarnessFrame()
          || revision !== this.themePreferenceRevision) return
        this.synchronizeTheme(preference)
      } catch {
        // Navigation may replace the iframe while a probe is running; the next probe retries.
      } finally {
        if (generation === this.themeProbeGeneration) this.themeProbeInFlight = false
      }
    }
    void probe()
    this.themeProbeTimer = setInterval(() => { void probe() }, 300)
  }

  private async readConfiguredThemePreference(): Promise<ColorThemePreference> {
    try {
      // The DOM theme source briefly becomes the default `system` while DSH's
      // settings load. Mirror the live theme only after the official form is
      // ready, so it cannot override the saved startup preference in between.
      const frame = this.findHarnessFrame()
      if (frame !== undefined) {
        const value: unknown = await frame.executeJavaScript(`globalThis[Symbol.for(${JSON.stringify(THEME_SYNC_TRANSPORT_KEY)})]?.readPreference?.()`)
        const preference = parseHarnessThemePreference(value)
        if (preference !== undefined) return preference
      }
    } catch {
      // Keep the last preference while Harness loads or replaces its frame.
    }
    return nativeTheme.themeSource
  }

  private async readConfiguredTheme(): Promise<ColorTheme> {
    const preference = await this.readConfiguredThemePreference()
    return this.applyThemePreference(preference)
  }

  private applyThemePreference(preference: ColorThemePreference): ColorTheme {
    // Native window frames follow Electron's theme source. Restore 'system'
    // before reading its color so a previous explicit override cannot stick.
    if (nativeTheme.themeSource !== preference) nativeTheme.themeSource = preference
    return resolveHarnessThemePreference(preference, nativeTheme.shouldUseDarkColors)
  }

  private synchronizeTheme(preference: ColorThemePreference): void {
    const theme = this.applyThemePreference(preference)
    if (theme === this.theme) return
    this.theme = theme
    this.browserDevTools.setTheme(theme)
    this.browser?.setTheme(theme)
    this.publishState()
  }

  private stopThemeSync(): void {
    this.themeProbeGeneration += 1
    if (this.themeProbeTimer !== undefined) clearInterval(this.themeProbeTimer)
    this.themeProbeTimer = undefined
    this.themeProbeInFlight = false
  }

  private cancelPendingHarnessLoad(error: Error): void {
    this.stopHarnessLoadProbe()
    const pending = this.pendingHarnessLoad
    if (pending === undefined) return
    clearTimeout(pending.timer)
    clearTimeout(pending.readyFallback)
    this.pendingHarnessLoad = undefined
    pending.reject(error)
  }

  private safeOrigin(url: string): string | undefined {
    try {
      return new URL(url).origin
    } catch {
      return undefined
    }
  }

  private desktopPlatform(): DesktopPlatform {
    if (process.platform === 'darwin') return 'macos'
    if (process.platform === 'win32') return 'windows'
    return 'linux'
  }

  private mustWindow(): BrowserWindow {
    if (this.window === undefined || this.window.isDestroyed()) throw new Error('Desktop window is not available')
    return this.window
  }
}
