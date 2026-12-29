# DFY DSH Desktop

DeepSeek Harness 的轻量 Electron 桌面壳。Harness 仍是完整、未修改的官方 Web UI；桌面端只增加原生窗口、自定义标题栏、进程托管和独立的 Harness 运行时更新。

## 架构

- Electron 主进程只负责窗口、更新和 Harness 子进程，不承载 Agent 业务。
- Harness 使用 Electron 内置 Node 24 以独立进程运行。首次启动由系统分配本机端口，以后优先复用同一 Web Profile 上次成功监听的端口，让 DSH 自行恢复上次选中的会话。
- 发布包把 Harness 与 pnpm 更新器作为独立运行时分发，不依赖 `app.asar` 的依赖裁剪结果。桌面壳会先显示启动窗口，再准备运行时；macOS 直接从 App Resources 使用运行时，避免首次启动解压数万个文件；Windows 在窗口内提示并完成首次原子解包，后续直接复用。
- 默认仅允许本机访问。桌面端始终通过 `127.0.0.1` 在沙箱化 iframe 中加载 Harness。主壳与 Harness DOM 隔离，Harness 不获得 Electron IPC。端口被占用时自动申请新端口，该次启动由 DSH 选择默认会话。
- 桌面壳 renderer 使用 React 19 + TypeScript + Vite，开发模式支持 HMR；Harness 页面和进程生命周期仍由 Electron 主进程独立托管。
- 桌面端不覆盖 `DSH_HOME`：Harness 遵循官方解析顺序（显式配置、`$DSH_HOME`、`~/.dsh`）。因此外部 dsh 与桌面端自然共享配置、会话、Profile、凭据和扩展；项目工作区仍由 Harness 自己管理。
- 桌面壳自己的 Chromium 状态、运行时、更新缓存和开发设置统一位于 `~/.saltfish/dfy-dsh-desktop`，Windows、macOS 与 Linux 使用同一目录约定。首次启动会自动迁移旧版 `~/.saltfish/deepseek-harness-desktop`。
- Harness 核心安装在版本化目录。新版本先由 pnpm 安装到 staging，经桌面启动器运行 `dsh --version` 并核对输出后才标记待更新；使用当前 DSH 的显式 `runCli()` 入口。下次启动先试运行新版本，失败会显示原因；回退和手动切换前检查已落盘的会话日志格式，阻止旧运行时读取升级后的会话。
- 当前桌面端与内置 DSH 均为 `0.4.0-rc.2`，使用 Electron `43.9.2` 内置的 Node.js `24.23.0`。模块解析沿用 `--expose-internals` 入口，运行时最低版本为 `0.1.7-alpha.1`。工作区迁移到 V3 后，桌面端会阻止切换到 DSH 0.3 及更早版本。旧日志迁移仅为已审计的 `dfy-media`、`dfy-session-image` 块补充严格准入，由官方迁移至 V4 的 `plugin:` 内容块，保留原日志和图片引用。旧插件设置迁入配置树且不覆盖已有新配置。视觉理解插件停止加载，保留其包和原设置。
- 兼容 DSH `rc.1` 的插件版本检查：启用被拒绝时显示插件版本、当前 DSH 版本及未满足的依赖范围；启动时被阻止的组件与组合包会显示在加载提示中。已经由 DSH 阻止加载的条目不会生成临时禁用补丁；版本例外仍由 DSH 官方插件管理器管理。
- 启动窗口先使用已保存的主题；Harness 的主题配置就绪后才开始同步实时主题，避免初始化期间临时的“跟随系统”状态让标题栏闪白。明暗主题与跟随系统的切换通过事件立即同步标题栏、浏览器与 DevTools，不再等待定时读取。
- 桌面端为每个受管 Harness 运行时生成同源的 `dsh`、`pnpm` 和 `node` 启动器，并把它们注入 Harness 进程的 `PATH`。因此标题菜单里的开发操作、Harness 自己的终端和 Agent 启动的子进程使用的是同一套版本，不会出现“壳能用、dsh 自己不能用”的分叉。
- 桌面端通过内置 Host + Client 插件 `dsh-desktop-bridge` 提供受审批的 `desktop_restart_harness` 工具、回复/权限/提问系统通知，并监测当前 Web Profile 是否在进程启动后发生变化。模型可以请求由 Electron 主进程安全重启 Harness，从而加载新安装的插件；桥接层使用桌面私有 `--patch` 和专用模块解析器注入。桌面端还会在当前 Web Profile 的 `node_modules` 中维护 `dsh-desktop-bridge`、`dsh-desktop-browser` 的目录链接，供官方插件清单检查读取包名和版本。启动与插件命令结束时会修复缺失、失效的链接；同名普通文件或目录会报错并保留。此过程不改写 Profile 的依赖声明或 bundle 配置。

本项目通过本地 Harness 服务承载官方 Web profile，载体封装在 `HarnessProcess` 与 `WindowController` 内。当前版本的运行时要求、配套插件与验证记录见 [0.4.0-rc.2 适配说明](docs/compatibility-0.4.0-rc.2.md)。统一菜单和实验性终端限制见 [0.2.2-rc.3 适配说明](docs/compatibility-0.2.2-rc.3.md)。

## 开发

开发环境使用 Node.js `^24.22.3 || >=26.13.1` 与 pnpm `11.19.0`。安装版自带运行时。

```powershell
pnpm install
pnpm dev
```

`pnpm dev` 会先编译 Electron 主进程，再并行启动 Vite 与 Electron。修改 `src/renderer` 下的 React/CSS 会热更新桌面壳，不会重启 Harness；修改主进程代码后需重启开发命令。

发布版默认禁用桌面壳的 Chromium DevTools；`pnpm dev` 保留桌面壳调试能力。内置浏览器的网页可通过右键“检查”打开独立 DevTools 并定位元素，窗口图标、网址标题及明暗主题与桌面端保持一致。

检查：

```powershell
pnpm typecheck
pnpm test
```

构建 Windows 安装包：

```powershell
pnpm package:win
```

仓库提供 `.github/workflows/build-windows.yml`，可在 GitHub Actions 中手动构建 Windows x64 NSIS 安装包；推送 `v*` 标签时也会自动构建。当前产物未签名，适合测试，首次运行可能触发 Windows SmartScreen 提示。

Windows 卸载程序会询问是否一并删除 `~/.saltfish/dfy-dsh-desktop`。该选项默认关闭；无论如何都不会删除官方 Harness 共用的 `~/.dsh`。

构建 macOS Intel 安装包（最低 macOS 12）：

```bash
pnpm package:mac:intel
```

构建 macOS Apple Silicon 安装包（M 系列芯片，最低 macOS 12）：

```bash
pnpm package:mac:arm64
```

Harness 运行时包含平台相关的原生依赖，因此 `prepare:runtime` 必须在目标平台和架构上执行。仓库提供 `.github/workflows/build-macos-intel.yml` 和 `.github/workflows/build-macos-arm64.yml`，分别使用 Intel 和 ARM64 macOS Runner 准备运行时、构建 DMG/ZIP，并检查打包后的 Electron、原生依赖和 Harness 启动入口。推送 `v*` 标签会构建 Windows x64、macOS Intel、macOS Apple Silicon 三个平台，统一发布安装包与 SHA-256 校验文件。客户端更新会选择对应架构的安装包。

桌面端更新在用户点击下载后，对 GitHub 直连、`gh-proxy.com`、`ghproxy.net`、`ghfast.top` 并行测速：每条线路读取安装包前 512 KiB，最多等待 8 秒，按包含连接耗时的实测速度排序。同一安装包的测速结果在本进程缓存 30 分钟。下载时显示当前线路和速度，遇到错误、15 秒没有响应、大小或摘要不匹配时，自动从头尝试下一条测速成功的线路；本地磁盘错误直接报告。只有全部文件通过校验才允许安装。

版本信息仍从 GitHub API 获取，优先使用 API 中的 SHA-256 摘要；旧 Release 没有摘要时，从原始地址读取 `SHA256SUMS.txt`。第三方加速仅用于本项目公开的 GitHub Release 安装包，不代理配置、凭据、私有地址或开发演示链接。此功能不更改 DSH 的 npm 更新源。

暂定版本规则：桌面端默认与内置 DSH 使用相同版本号；同一 DSH 版本下再次更新桌面端时，追加 `-1`、`-2` 等递增修订号。例如 DSH 为 `0.1.5-alpha.1` 时，桌面端依次发布 `0.1.5-alpha.1`、`0.1.5-alpha.1-1`、`0.1.5-alpha.1-2`；升级 DSH 后重新从其原版本号开始。Git 标签使用 `v` 前缀，发布说明保存在 `.github/release-notes/<标签>.md`。

桌面更新先比较 DSH 基础版本，再按数值比较桌面修订号；正式版或预发布版的渠道也以 DSH 基础版本为准。

当前 macOS 产物使用本地 ad-hoc 签名，未接入 Developer ID 签名和 Apple 公证，适合测试。

macOS 使用原生红黄绿窗口按钮，并直接从 App Resources 启动随包运行时，不需要在首次启动时解压。桌面壳自己的状态仍位于 `~/.saltfish/dfy-dsh-desktop`，Harness 官方数据仍位于 `~/.dsh`。

Windows 提供系统托盘，macOS 提供菜单栏图标。菜单只有“打开”、“关闭窗口时退出”勾选项和“退出”。默认关闭主窗口会隐藏并保留当前会话和后台任务；勾选后关闭主窗口会退出整个应用。偏好保存在桌面数据目录的 `tray-settings.json`，重启后生效。菜单“退出”和 macOS 的 Cmd+Q 始终退出应用。Windows 左键点击托盘可恢复窗口、右键打开菜单；macOS 点击单色模板图标打开菜单，自动适配系统明暗背景，包含 Retina 资源。图标加载失败时保留原来的窗口关闭行为。

桌面端会在后台检测 Harness 新版本并在菜单中提示，但不会自动下载或创建待安装版本。只有用户点击“下载 Harness 更新”后才会下载；下载完成后再次点击即可重启 Harness 子进程并应用，桌面窗口不会退出。桌面应用自身不执行静默自动更新。

## 插件管理

标题栏菜单中的“插件管理”按 Profile 汇总自定义插件，并区分 npm、Git、本地目录和 workspace 来源。列表显示插件版本、说明、启用状态与失效来源；Harness 随附的官方内置 bundle 不进入管理列表，也不能从桌面端移除。

“DFY 插件”页提供 DFY 插件的中文介绍、npm 最新版本和当前 Profile 的安装状态。支持搜索、单独安装、勾选后批量安装，以及一键更新已通过 npm 安装的 DFY 插件；公共依赖自动安装。本地目录、Git 和 workspace 来源保留原有来源，可从卡片上的“管理”返回已安装列表。版本查询失败时仍可浏览目录、重试查询或安装插件。

支持 DFY 原生组合包：已安装页管理整包的启停、更新和移除，内部插件在 DSH 官方详情页分别启停。“DFY 插件”页读取已安装包的 `dfy.includes` 与实际依赖版本，将内部插件标为由组合包提供，管理按钮跳到所属组合包，不再重复安装或单独更新。批量选择组合包时自动去掉包含的单独插件。已有单独安装应先迁移，安装入口会阻止混装，保留原有来源和配置。

DFY 插件名单从插件仓库主分支的 [catalog.json](https://github.com/xiaoxiao44443/dfy-dsh-plugins/blob/main/catalog.json) 读取，版本信息从 npm 读取。新增插件只需发布 npm 包并更新目录，无需发布桌面端。首次打开时查询，成功结果缓存 5 分钟，查询失败缓存 30 秒；缓存有效时切换页签、Profile 或重新打开管理窗口不会重复查询。DFY 页的顶部刷新按钮会同时重新读取本地安装状态、GitHub 目录和 npm 版本，错误提示中的“重试”也会跳过缓存；进行中的目录请求由各入口共享。GitHub 读取失败或目录格式无效时，保留本次运行中上次成功读取的列表；尚无缓存时使用内置备用列表。

开发模式可用 `DFY_PLUGIN_CATALOG_FILE=/绝对路径/catalog.json pnpm dev` 预览尚未推送的目录文件；安装版始终读取 GitHub。目录只接受 `@dfy-plugins/` 下的包名，不从文件读取命令或安装地址。

插件安装、更新和移除通过当前 Harness 环境中的 pnpm 执行，成功后同步 Profile 的 `dsh.profile.bundles`；更新不会重新启用已停用的插件。安装完成后可从管理页重启 Harness；遇到安装问题可直接打开官方插件文档。

当前 Web Profile 的启停调用官方 `pluginManager.setBundleEnabled`，与 DSH 自带插件页共用状态、文件锁、热加载和错误反馈。启用包记录在 `dsh.profile.bundles`，停用只移出该列表，保留安装依赖；重新启用追加到列表末尾。插件内部条目的独立开关由官方页面维护 `cordis.patch.yml`。支持热加载时立即生效，只有官方返回需要重启时才提示重启；未运行的 Profile 保存同样的官方 bundle 选择，下次启动生效。旧桌面端的 `disabledBundles`、`bundleOrder` 会迁移清理，不再维护第二份开关状态。

## Harness 开发能力

标题栏菜单中的“开发工具”提供官方开发流程的桌面入口：

- **Patch 配置**：选择 `yml`、`yaml` 或 `json`，重启后等价于额外添加一个 `dsh web --patch <配置文件>`。路径会保存，下次启动继续使用；未选择文件时按钮只执行普通 Harness 重启。
- **终端 dsh**：可将桌面端随附的 dsh 暴露为系统命令；关闭后移除桌面端创建的入口，不影响 Harness 内部运行。
- 在 **Harness 地址** 旁打开 **允许局域网访问** 后，其他设备可将复制链接中的 `127.0.0.1` 换成电脑的局域网 IPv4 地址。切换会重启 Harness，请等当前任务完成再操作。桌面端记住启用时的地址，若该地址不可用则回到仅本机访问。链接含登录凭据，HTTP 明文传输，请只在可信网络中使用。
- **创造模式**：继续使用 Harness 内置预设，桌面端不复制或修改 Harness 界面。

同样的命令也可以直接在 Harness 内部终端执行，例如：

```powershell
dsh --version
pnpm --version
dsh plugin --profile default add ./scratch-plugin
```

Patch 是 Harness Web 服务的启动参数，因此要通过桌面菜单应用；插件通过独立管理页或相同的官方 dsh 命令管理。

### 插件右键菜单贡献

桌面端的基础右键菜单由 Electron 直接从 Harness iframe 的 `context-menu` 事件生成，即使 `dsh-desktop-bridge` Client 插件未加载，撤销、剪切、复制、粘贴、全选和链接操作仍然可用。React 壳层只负责绘制菜单，Harness 页面不会获得 Electron IPC。

普通 HTML/HTM/XHTML 文件通过 appearance 插件提供“在内置浏览器中打开”和“在默认浏览器中打开”，使用原文件的 `file:` 地址并保留相对图片、样式和脚本的目录关系。文件单击仍由 DSH 打开侧栏预览，可视化产物继续使用自身的发布地址。

内置浏览器的地址栏显示可读的中文等字符，平时隐藏本地文件与 HTTP/HTTPS 协议；首次点击全选，再次点击显示协议并放置光标。全选复制始终包含协议和 URL 编码，部分选择时复制显示的文字。点击网页后退出地址编辑并清除残留选区；新建空白标签页或展开仍为空白页的浏览器时自动聚焦地址栏。默认背景透明，悬停时显示浅底，聚焦时使用独立底色与描边，并以约 100 毫秒的淡入和轻微缩放过渡；遵循系统减少动画设置。侧栏与独立窗口共用这些行为。右键菜单会在异步追加条目或尺寸变化时重新定位，避免超出窗口边缘。

图片菜单提供“复制”和“下载副本”。下载通过系统保存对话框选择位置，默认文件名为 `DFY DSH 图像 2026年9月9日 19_23_54.png` 这样的本地时间格式，扩展名随原始图片编码变化。能定位到已有原图时，Windows 额外显示“在资源管理器中打开”，macOS 显示“在访达中显示”；纯内存图片不会为此自动生成文件。

`dsh-desktop-bridge` Client 插件通过官方 Cordis 机制提供 `desktopContextMenu` Service。其他 Client 插件用 `inject` 声明依赖并追加菜单项；注册属于调用插件自己的 Fiber，插件卸载或热替换时会由 Cordis 自动撤销。Electron IPC 只是 Service Provider 内部的传输实现，不是插件 API。桌面壳只接收经过限长、命名空间和图标白名单处理的菜单描述，回调始终留在 Harness iframe 内执行。

```js
export const inject = ['desktopContextMenu']

export function apply(ctx) {
  ctx.desktopContextMenu.register({
    id: 'archive-manager.archive-session',
    label: '归档当前会话',
    icon: 'archive',
    group: 'session',
    order: 100,
    when: ({ target }) => Boolean(target.closest('[data-session-id]')),
    enabled: ({ target }) => target.getAttribute('aria-busy') !== 'true',
    onSelect: async ({ target }) => {
      const sessionId = target.closest('[data-session-id]')?.dataset.sessionId
      if (sessionId) await archiveSession(sessionId)
    },
  })
}
```

`label`、`enabled`、`checked`、`danger` 和 `when` 均可使用基于点击上下文的函数。上下文提供 `target`、`editableElement`、`editable`、`selectionText`、`linkUrl`、`x`、`y` 和原始 `event`。可用图标由 `ctx.desktopContextMenu.icons` 给出；未知图标会回退为 `plugin`。

仅把菜单当作可选桌面增强的跨平台插件，可以使用 `ctx.get('desktopContextMenu')?.register(...)`，不必声明硬依赖。动态 Cordis 插件可通过 `DesktopContextMenu.describe` Inspect Provider 获取准确的 Service 合约、图标列表和示例，不需要读取页面全局变量。

## 更新策略

桌面端启动 15 秒后检查 npm 的 `@deepseek-ai/dsh` `latest` 标签，此后每 6 小时检查一次。下载完成后标题栏显示“已就绪”；点击可只重启 Harness 子进程并应用，也可以在下次正常启动时自动应用。Harness 核心更新与未来桌面壳自身更新相互独立。

## 许可证

本项目的桌面壳代码基于 [MIT License](LICENSE) 开源。DeepSeek Harness 及其他第三方组件仍分别遵循其各自的许可证。
