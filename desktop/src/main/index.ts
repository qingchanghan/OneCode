import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, Menu, nativeTheme, powerMonitor, screen, shell } from 'electron'
import { HostConnectionPool } from './host-pool'
import { HtmlPreviewServer, type RemoteFileBytesResult } from './html-preview-server'
import { registerIpcHandlers } from './ipc'
import { TeamManager } from './orchestration'
import { RunWatcher } from './run-watcher'
import { SettingsStore, type WindowBounds } from './settings'

let mainWindow: BrowserWindow | null = null
let pool: HostConnectionPool | null = null
let watcher: RunWatcher | null = null
let store: SettingsStore | null = null
let teams: TeamManager | null = null
let htmlPreview: HtmlPreviewServer | null = null
const isTourRun = process.argv.includes('--tour')

// Never pop Electron's scary modal dialog on benign broken-pipe / Wi-Fi drop errors
process.stdout?.on('error', () => {})
process.stderr?.on('error', () => {})
process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  const code = err?.code || ''
  if (code === 'EPIPE' || code === 'ECONNRESET' || code === 'ERR_STREAM_DESTROYED') {
    return
  }
  console.error('[main uncaughtException]', err)
})

function sendMenuCommand(command: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('ui:command', command)
  }
}

function buildAppMenu(): void {
  const isMac = process.platform === 'darwin'
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: 'OneCode',
            submenu: [
              { role: 'about' as const, label: '关于 OneCode' },
              { type: 'separator' as const },
              { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => sendMenuCommand('settings') },
              { type: 'separator' as const },
              { role: 'hide' as const, label: '隐藏 OneCode' },
              { role: 'hideOthers' as const, label: '隐藏其他' },
              { role: 'unhide' as const, label: '全部显示' },
              { type: 'separator' as const },
              { role: 'quit' as const, label: '退出 OneCode' }
            ]
          }
        ]
      : []),
    {
      label: '会话',
      submenu: [
        { label: '新建会话', accelerator: 'CmdOrCtrl+N', click: () => sendMenuCommand('newChat') },
        { label: '快速切换会话…', accelerator: 'CmdOrCtrl+K', click: () => sendMenuCommand('quickSwitcher') },
        { type: 'separator' as const },
        { label: '在会话中查找', accelerator: 'CmdOrCtrl+F', click: () => sendMenuCommand('findInSession') },
        { label: '搜索会话列表', accelerator: 'CmdOrCtrl+Shift+F', click: () => sendMenuCommand('searchSidebar') },
        { type: 'separator' as const },
        { label: '后退', accelerator: 'CmdOrCtrl+[', click: () => sendMenuCommand('navBack') },
        { label: '前进', accelerator: 'CmdOrCtrl+]', click: () => sendMenuCommand('navForward') },
        { type: 'separator' as const },
        { label: '停止当前轮', accelerator: 'CmdOrCtrl+.', click: () => sendMenuCommand('interrupt') },
        { label: '刷新会话列表', accelerator: 'CmdOrCtrl+R', click: () => sendMenuCommand('refresh') }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '切换侧栏', accelerator: 'CmdOrCtrl+\\', click: () => sendMenuCommand('toggleSidebar') },
        { label: '切换变更面板', accelerator: 'CmdOrCtrl+Shift+G', click: () => sendMenuCommand('toggleChanges') },
        { label: '切换会话详情', accelerator: 'CmdOrCtrl+Shift+I', click: () => sendMenuCommand('toggleInspector') },
        { type: 'separator' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { role: 'togglefullscreen', label: '切换全屏' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { role: 'close', label: '关闭窗口' }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function isBoundsVisibleOnAnyDisplay(b: WindowBounds): boolean {
  const displays = screen.getAllDisplays()
  return displays.some((d) => {
    const wa = d.workArea
    const overlapW = Math.min(b.x + b.width, wa.x + wa.width) - Math.max(b.x, wa.x)
    const overlapH = Math.min(b.y + b.height, wa.y + wa.height) - Math.max(b.y, wa.y)
    return overlapW >= 120 && overlapH >= 120
  })
}

function createWindow(): BrowserWindow {
  const settings = store!.getSettings()
  nativeTheme.themeSource = settings.appearance

  const saved = !isTourRun ? store!.getWindowBounds() : undefined
  const validPos = saved && isBoundsVisibleOnAnyDisplay(saved)
  const width = Math.max(820, saved?.width ?? 1440)
  const height = Math.max(580, saved?.height ?? 900)

  const win = new BrowserWindow({
    width,
    height,
    ...(validPos ? { x: saved.x, y: saved.y } : {}),
    minWidth: 820,
    minHeight: 580,
    title: 'OneCode',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 16 } : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0d11' : '#ffffff',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      plugins: true
    }
  })

  const persistBounds = (immediate = false): void => {
    if (isTourRun || win.isDestroyed() || win.isMinimized()) return
    const maximized = win.isMaximized()
    const rect = win.getNormalBounds()
    if (rect.width >= 820 && rect.height >= 580) {
      store?.setWindowBounds(
        { x: rect.x, y: rect.y, width: rect.width, height: rect.height, maximized },
        immediate
      )
    }
  }

  let boundsTimer: NodeJS.Timeout | null = null
  const scheduleBoundsSave = (): void => {
    if (boundsTimer) clearTimeout(boundsTimer)
    boundsTimer = setTimeout(() => {
      boundsTimer = null
      persistBounds(false)
    }, 250)
  }

  win.on('resize', scheduleBoundsSave)
  win.on('move', scheduleBoundsSave)
  win.on('maximize', () => persistBounds(false))
  win.on('unmaximize', () => persistBounds(false))
  win.on('close', () => {
    if (boundsTimer) {
      clearTimeout(boundsTimer)
      boundsTimer = null
    }
    persistBounds(true)
  })

  win.once('ready-to-show', () => {
    if (saved?.maximized) win.maximize()
    win.show()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('console-message', (_e, level, msg, line, src) => {
    if (level >= 2) console.error(`[renderer:${level}] ${msg} (${src}:${line})`)
  })

  nativeTheme.on('updated', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('ui:theme-updated', nativeTheme.shouldUseDarkColors)
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  return win
}

/** Optional CLI screenshot runner: `--tour <dir> "size:1440x900;appearance:dark;wait:6;shot:01"` */
async function runTourIfRequested(win: BrowserWindow): Promise<void> {
  const idx = process.argv.indexOf('--tour')
  if (idx < 0 || idx + 2 >= process.argv.length) return
  const outDir = process.argv[idx + 1]
  const script = process.argv[idx + 2]
  fs.mkdirSync(outDir, { recursive: true })
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  await new Promise<void>((r) => win.webContents.once('did-finish-load', () => r()))
  for (const rawStep of script.split(';').map((s) => s.trim()).filter(Boolean)) {
    const colon = rawStep.indexOf(':')
    const cmd = colon >= 0 ? rawStep.slice(0, colon) : rawStep
    const arg = colon >= 0 ? rawStep.slice(colon + 1) : ''
    if (cmd === 'wait') {
      await sleep((Number(arg) || 1) * 1000)
    } else if (cmd === 'size') {
      const [w, h] = arg.split('x').map(Number)
      if (w > 400 && h > 300) win.setContentSize(w, h)
    } else if (cmd === 'appearance') {
      nativeTheme.themeSource = arg === 'light' ? 'light' : 'dark'
      win.webContents.send('ui:theme-updated', arg !== 'light')
      await sleep(300)
    } else if (cmd === 'shot') {
      const img = await win.webContents.capturePage()
      const file = path.join(outDir, arg.endsWith('.png') ? arg : `${arg}.png`)
      fs.writeFileSync(file, img.toPNG())
      console.log('electron tour shot:', file)
    } else {
      win.webContents.send('ui:tour', { cmd, arg })
      await sleep(250)
    }
  }
  app.quit()
}

if (!isTourRun && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    store = new SettingsStore()
    pool = new HostConnectionPool()
    watcher = new RunWatcher(pool, store, () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && mainWindow.isVisible()))
    teams = new TeamManager(store)
    htmlPreview = new HtmlPreviewServer({
      readFileBytes: (host, params) =>
        pool!.queryChannel(host).call<RemoteFileBytesResult>(
          {
            op: 'fileBytes',
            path: params.path,
            ...(params.root ? { root: params.root } : {}),
            ...(params.scopeRoot ? { scopeRoot: params.scopeRoot } : {}),
            ...(params.maxBytes ? { maxBytes: params.maxBytes } : {})
          },
          30_000
        )
    })
    buildAppMenu()
    registerIpcHandlers(() => mainWindow, pool, watcher, store, teams, htmlPreview)
    mainWindow = createWindow()
    void runTourIfRequested(mainWindow)

    // Proactively drop stale pre-sleep SSH sockets when waking at office/home and reconnect smoothly
    powerMonitor.on('resume', () => {
      pool?.resetRemoteChannels()
      setTimeout(() => sendMenuCommand('refresh'), 1_500)
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow()
      }
    })
  })
}

app.on('before-quit', () => {
  void htmlPreview?.dispose()
  watcher?.stop()
  pool?.shutdownAll()
  store?.flushNow()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
