import { app, dialog, nativeTheme, shell, systemPreferences } from 'electron'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { HarnessProcess } from './harness-process.js'
import { DESKTOP_PNPM_VERSION, HarnessRuntimeManager } from './harness-runtime.js'
import { WindowController } from './window-controller.js'
import { DirectoryPickerBridge } from './directory-picker-bridge.js'
import { HarnessToolchainManager } from './harness-toolchain.js'
import { DevelopmentService } from './development-service.js'
import type { DevelopmentSettings } from './development-settings.js'
import { HarnessDesktopBridgeHost } from './harness-desktop-bridge.js'
import { DesktopNotificationService } from './desktop-notifications.js'
import { PluginInitializationError, PluginRecoveryService } from './plugin-recovery.js'
import { DesktopPluginLinkError } from './harness-plugin-links.js'
import { DesktopBrowserService } from './desktop-browser.js'
import { DshCliIntegration } from './dsh-cli-integration.js'
import { PluginManagementService } from './plugin-management.js'
import { DesktopRendererHost } from './desktop-renderer-host.js'
import { DesktopUpdateService } from './desktop-update.js'
import { SessionFormatCompatibilityError } from './session-format-compat.js'
import { DesktopTray } from './desktop-tray.js'
import { handleNotificationProtocolArguments, notificationProtocolScheme } from './notification-protocol.js'
import { ensureWindowsNotificationProtocol } from './windows-notification-protocol.js'
import { DESKTOP_NOTIFICATION_APP_ID } from './windows-notification-history.js'

// Chromium may not propagate macOS' dark color-scheme media query into the
// cross-origin Harness iframe. Preserve explicit Harness light/dark choices,
// but make its default `system` preference resolve to the current dark OS
// appearance from the first paint.
const macSystemDark = process.platform === 'darwin'
  && (() => {
    try {
      return systemPreferences.getUserDefault('AppleInterfaceStyle', 'string') === 'Dark'
    } catch {
      return nativeTheme.shouldUseDarkColors
    }
  })()
if (macSystemDark) {
  app.commandLine.appendSwitch('force-dark-mode')
}

app.setName('DFY DSH Desktop')
if (process.platform === 'win32') app.setAppUserModelId(DESKTOP_NOTIFICATION_APP_ID)

const desktopDataRoot = join(app.getPath('home'), '.saltfish')
const desktopUserDataPath = join(
  desktopDataRoot,
  'dfy-dsh-desktop',
)
const legacyDesktopUserDataPath = join(desktopDataRoot, 'deepseek-harness-desktop')

// Keep desktop-owned state portable and clearly separate from Harness' official
// ~/.dsh home on Windows, macOS, and Linux. Preserve existing installations by
// moving the legacy product directory before Electron opens Chromium state.
if (!existsSync(desktopUserDataPath) && existsSync(legacyDesktopUserDataPath)) {
  try {
    renameSync(legacyDesktopUserDataPath, desktopUserDataPath)
  } catch {
    // The old directory may be locked or live on a different filesystem. In
    // that case the new product starts clean and leaves legacy data untouched.
  }
}
mkdirSync(desktopUserDataPath, { recursive: true })
app.setPath('userData', desktopUserDataPath)
app.setPath('sessionData', desktopUserDataPath)

// GUI applications may inherit a short-lived terminal pipe when launched by a
// package runner. Once that runner exits, writing to stdout/stderr emits EPIPE.
// Never let a diagnostic stream take down the desktop main process.
for (const stream of [process.stdout, process.stderr]) {
  stream?.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') {
      // There is deliberately no fallback write here: it could recurse through
      // the same broken stream. Runtime failures are surfaced in the window.
    }
  })
}

const debugLog = (...values: unknown[]): void => {
  if (!app.isPackaged) console.log(...values)
}

const debugError = (...values: unknown[]): void => {
  if (!app.isPackaged) console.error(...values)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let harness: HarnessProcess | undefined
  let windows: WindowController | undefined
  let runtime: HarnessRuntimeManager | undefined
  let directoryPicker: DirectoryPickerBridge | undefined
  let development: DevelopmentService | undefined
  let desktopBridge: HarnessDesktopBridgeHost | undefined
  let browser: DesktopBrowserService | undefined
  let rendererHost: DesktopRendererHost | undefined
  let desktopUpdates: DesktopUpdateService | undefined
  let tray: DesktopTray | undefined
  let notifications: DesktopNotificationService | undefined
  let quitting = false
  const notificationScheme = notificationProtocolScheme(app.isPackaged)

  const showMainWindow = async (): Promise<void> => {
    if (quitting) return
    await windows?.create()
    const window = windows?.getBrowserWindow()
    if (window !== undefined) tray?.attachWindow(window)
  }
  const reopen = (): void => { void showMainWindow().catch((error) => debugError('[desktop] reopen failed', error)) }
  app.on('second-instance', (_event, commandLine) => {
    if (process.platform === 'win32' && handleNotificationProtocolArguments(
      commandLine, notificationScheme, (url) => notifications?.handleProtocolActivation(url),
    )) {
      debugLog('[desktop] notification protocol activation received')
      return
    }
    reopen()
  })
  app.on('before-quit', () => {
    quitting = true
    tray?.dispose()
    runtime?.stopAutomaticChecks()
    desktopUpdates?.stopAutomaticChecks()
    void harness?.stop()
    void directoryPicker?.stop()
    void desktopBridge?.stop()
    void rendererHost?.stop()
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !tray?.isActive) app.quit() })
  app.on('activate', reopen)

  const bootstrap = async (): Promise<void> => {
    debugLog('[desktop] waiting for Electron ready')
    await app.whenReady()
    debugLog('[desktop] Electron ready; resolving Harness runtime')
    const usesPackagedRuntimeDirectory = app.isPackaged && process.platform === 'darwin'
    const bundledRuntimeRoot = app.isPackaged
      ? usesPackagedRuntimeDirectory
        ? join(process.resourcesPath, 'harness-runtime')
        : join(app.getPath('userData'), 'harness-runtime', 'bundled', app.getVersion())
      : undefined
    const bundledArchivePath = app.isPackaged && !usesPackagedRuntimeDirectory
      ? join(process.resourcesPath, 'harness-runtime.tgz')
      : undefined
    const packagedPnpmCli = app.isPackaged
      ? join(bundledRuntimeRoot as string, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
      : undefined
    runtime = new HarnessRuntimeManager(
      app.getPath('userData'),
      process.execPath,
      bundledRuntimeRoot,
      bundledArchivePath,
      packagedPnpmCli,
    )
    const pluginRecovery = new PluginRecoveryService(
      join(app.getPath('userData'), 'plugin-recovery.patch.json'),
    )
    await pluginRecovery.initialize()
    const toolchain = new HarnessToolchainManager(app.getPath('userData'), process.execPath)
    const cliIntegration = new DshCliIntegration(toolchain.binPath, toolchain.dshCommandPath)
    const launchHarness = async (settings: DevelopmentSettings): Promise<void> => {
      if (runtime === undefined || windows === undefined || harness === undefined) {
        throw new Error('桌面运行时尚未准备完成。')
      }
      // Close an active LAN listener even if the next runtime fails preflight.
      if (harness.servingLan) await harness.stop()
      let started = false
      const failures: string[] = []
      let pluginFailure: PluginInitializationError | undefined
      for (const candidate of await runtime.launchCandidates()) {
        windows.setHarnessStarting(candidate.version)
        try {
          await pluginRecovery.setDiagnosticContext({ executable: process.execPath, harnessEntry: candidate.entryPath, profilePath: join(runtime.harnessHome, 'profiles', 'web') })
          await runtime.assertSessionCompatibility(candidate)
          const running = await harness.start(candidate, settings)
          await runtime.markHealthy(candidate)
          development?.setHarnessVersion(candidate.version)
          await development?.refreshCli()
          await windows.showHarness(running.url, candidate.version)
          await windows.reportPluginFailures(running.pluginFailures)
          debugLog(`[desktop] Harness ${candidate.version} ready at ${new URL(running.url).origin}`)
          started = true
          break
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          failures.push(`${candidate.version} (${candidate.source}): ${message}`)
          if (settings.lanAddress) {
            await harness.stop()
            // Retry locally before treating this as a broken Harness version.
            throw error
          }
          if (error instanceof DesktopPluginLinkError) break
          // An older managed candidate may be incompatible with the user's
          // data. Check the next candidate independently, including the bundle.
          if (error instanceof SessionFormatCompatibilityError) continue
          if (error instanceof PluginInitializationError) {
            pluginFailure = error
            break
          }
          // A user-supplied patch can fail independently from the runtime. Do
          // not blacklist an otherwise healthy auto-updated Harness version.
          if (settings.patchPath === undefined) await runtime.markFailed(candidate, message)
        }
      }
      if (!started) {
        const message = pluginFailure === undefined
          ? `无法启动 DeepSeek Harness。${failures.join('；')}`
          : `有 ${pluginFailure.failures.length} 个插件加载失败，请查看下方原因。`
        windows.setHarnessError(message)
        if (pluginFailure !== undefined) await windows.reportPluginFailures(pluginFailure.failures)
        throw new Error(message)
      }
    }

    development = new DevelopmentService(
      join(app.getPath('userData'), 'development.json'),
      DESKTOP_PNPM_VERSION,
      {
        getWindow: () => windows?.getBrowserWindow(),
        restartHarness: launchHarness,
        runPlugin: async (profile, args) => {
          if (harness === undefined) throw new Error('Harness 尚未启动。')
          return await harness.runPlugin(profile, args)
        },
      },
      cliIntegration,
    )
    await development.initialize()
    browser = new DesktopBrowserService(join(app.getPath('userData'), 'browser'))
    await browser.initialize()
    const desktopUpdateDemoApiUrl = !app.isPackaged
      ? process.env.DFY_DESKTOP_UPDATE_DEMO_API_URL?.trim()
      : undefined
    desktopUpdates = new DesktopUpdateService({
      updatesRoot: join(app.getPath('userData'), 'updates'),
      currentVersion: app.getVersion(),
      ...(desktopUpdateDemoApiUrl === undefined || desktopUpdateDemoApiUrl.length === 0
        ? {}
        : {
            releasesApiUrl: desktopUpdateDemoApiUrl,
            releasesPageUrl: desktopUpdateDemoApiUrl,
            allowLoopbackHttp: true,
          }),
    })
    await desktopUpdates.initialize()
    const rendererDevUrl = !app.isPackaged ? process.env.HARNESS_DESKTOP_RENDERER_URL : undefined
    let rendererUrl: string | undefined
    if (rendererDevUrl === undefined) {
      rendererHost = new DesktopRendererHost(join(app.getAppPath(), 'dist', 'renderer'))
      rendererUrl = await rendererHost.start()
    }
    const pluginManagement = new PluginManagementService(runtime.harnessHome, {
      getWindow: () => windows?.getBrowserWindow(),
      setBundleEnabled: async (request) => {
        if (windows === undefined) throw new Error('桌面窗口尚未准备完成。')
        return await windows.setHarnessPluginActive(request)
      },
      ...(!app.isPackaged && process.env.DFY_PLUGIN_CATALOG_FILE ? { catalogFile: process.env.DFY_PLUGIN_CATALOG_FILE } : {}),
      runPnpm: async (profile, args) => {
        if (harness === undefined) throw new Error('Harness 尚未启动。')
        return await harness.runPnpm(profile, args)
      },
    })
    debugLog('[desktop] creating startup window')
    windows = new WindowController(
      runtime,
      development,
      pluginRecovery,
      browser,
      pluginManagement,
      rendererUrl,
      desktopUpdates,
      async () => {
        runtime?.stopAutomaticChecks()
        desktopUpdates?.stopAutomaticChecks()
        await Promise.allSettled([
          harness?.stop(),
          directoryPicker?.stop(),
          desktopBridge?.stop(),
        ])
      },
    )
    windows.setRuntimePreparing()
    await windows.create()
    tray = new DesktopTray({
      platform: process.platform,
      iconsRoot: app.isPackaged ? join(process.resourcesPath, 'tray') : join(app.getAppPath(), 'resources', 'tray'),
      version: app.getVersion(),
      settingsPath: join(app.getPath('userData'), 'tray-settings.json'),
      showWindow: showMainWindow,
      quit: () => app.quit(),
      onError: (error) => {
        debugError('[desktop] tray action failed', error)
        dialog.showErrorBox('托盘操作失败', error instanceof Error ? error.message : String(error))
      },
    })
    try {
      tray.start()
      const window = windows.getBrowserWindow()
      if (window !== undefined) tray.attachWindow(window)
    } catch (error) {
      debugError('[desktop] tray unavailable', error)
    }
    desktopUpdates.scheduleAutomaticChecks()
    debugLog('[desktop] startup window created; resolving Harness runtime')
    await runtime.initialize()
    debugLog('[desktop] Harness runtime resolved; starting Harness')

    directoryPicker = new DirectoryPickerBridge(
      () => windows?.getBrowserWindow(),
      join(app.getPath('userData'), 'last-workspace-directory.txt'),
    )
    const directoryPickerUrl = await directoryPicker.start()
    const desktopBridgePluginRoot = app.isPackaged
      ? join(process.resourcesPath, 'dsh-desktop-bridge')
      : join(app.getAppPath(), 'resources', 'dsh-desktop-bridge')
    const desktopBrowserPluginRoot = app.isPackaged
      ? join(process.resourcesPath, 'dsh-desktop-browser')
      : join(app.getAppPath(), 'resources', 'dsh-desktop-browser')
    let notificationProtocolReady = false
    if (process.platform === 'win32') {
      try {
        const protocolArgs = app.isPackaged ? [] : [app.getAppPath()]
        notificationProtocolReady = app.setAsDefaultProtocolClient(
          notificationScheme, process.execPath, protocolArgs,
        )
        if (notificationProtocolReady) notificationProtocolReady = await ensureWindowsNotificationProtocol({
          scheme: notificationScheme, executablePath: process.execPath, args: protocolArgs,
        })
        if (!notificationProtocolReady) debugError('[desktop] notification protocol registration unavailable')
      } catch (error) {
        debugError('[desktop] notification protocol registration failed', error)
      }
    }
    notifications = new DesktopNotificationService(
      join(app.getPath('userData'), 'notifications.json'),
      {
        getWindow: () => windows?.getBrowserWindow(),
        openSession: (sessionId) => windows?.focusHarnessSession(sessionId),
        answerApproval: async (request, decision) => {
          const result = windows === undefined ? 'expired' : await windows.answerNotificationApproval(request, decision)
          debugLog('[desktop] notification approval action result', result)
          return result
        },
      },
      notificationProtocolReady ? notificationScheme : process.platform === 'win32' ? null : undefined,
    )
    await notifications.initialize()
    desktopBridge = new HarnessDesktopBridgeHost({
      userDataPath: app.getPath('userData'),
      pluginName: 'dsh-desktop-bridge',
      pluginRootPath: desktopBridgePluginRoot,
      browserPluginName: 'dsh-desktop-browser',
      browserPluginRootPath: desktopBrowserPluginRoot,
      profilePath: join(runtime.harnessHome, 'profiles', 'web'),
      notifications,
      browser,
      openPath: (path) => shell.openPath(path),
      revealPath: (path) => shell.showItemInFolder(path),
      restartHarness: async () => {
        if (development === undefined) throw new Error('Harness 开发服务尚未准备完成。')
        await development.restartHarness()
      },
    })
    const desktopBridgeLaunch = await desktopBridge.start()
    harness = new HarnessProcess(
      process.execPath,
      app.getPath('home'),
      directoryPickerUrl,
      toolchain,
      desktopBridgeLaunch,
      pluginRecovery.patchPath,
    )
    harness.on('log', (stream: string, message: string) => {
      const output = `[harness:${stream}] ${message.trimEnd()}`
      if (stream === 'stderr') debugError(output)
      else debugLog(output)
    })
    harness.on('exit', ({ expected }: { expected: boolean }) => {
      if (!expected && !quitting) windows?.setHarnessError('Harness 后台进程已意外退出。请重新启动应用。')
    })

    try {
      await development.restartHarness()
      runtime.scheduleAutomaticChecks(2_000)
    } catch {
      // launchHarness already surfaced a recoverable error in the shell. The
      // development dialog remains available so a bad patch can be cleared.
    }
  }

  void bootstrap().catch((error: unknown) => {
    debugError('[desktop] fatal startup error', error)
    if (app.isPackaged) {
      const message = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox('DeepSeek Harness 启动失败', message)
    }
    app.quit()
  })
}
