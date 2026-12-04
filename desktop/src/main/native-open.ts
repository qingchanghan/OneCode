import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { dialog, shell, type BrowserWindow } from 'electron'

export async function openExternalURL(url: string): Promise<void> {
  if (/^(https?:|mailto:|codex:)/i.test(url)) {
    await shell.openExternal(url)
  }
}

export function openInFinder(filePath: string): void {
  if (!filePath) return
  if (fs.existsSync(filePath)) {
    const st = fs.statSync(filePath)
    if (st.isDirectory()) void shell.openPath(filePath)
    else shell.showItemInFolder(filePath)
  }
}

export function openInApp(target: string, appKind: 'terminal' | 'vscode' | 'cursor' | 'codex'): void {
  if (process.platform !== 'darwin') {
    void shell.openPath(target)
    return
  }
  if (appKind === 'codex') {
    const url = `codex://threads/${encodeURIComponent(target)}`
    shell.openExternal(url).catch(() => {
      execFile('/usr/bin/open', ['-b', 'com.openai.codex'], () => {})
    })
    return
  }
  const bundleOrApp =
    appKind === 'terminal' ? 'Terminal' : appKind === 'cursor' ? 'Cursor' : 'Visual Studio Code'
  execFile('/usr/bin/open', ['-a', bundleOrApp, target], () => {})
}

export async function pickLocalDirectory(win: BrowserWindow | null, defaultPath?: string): Promise<string | null> {
  const opts: Electron.OpenDialogOptions = {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  return res.canceled || !res.filePaths.length ? null : res.filePaths[0]
}

export async function pickLocalImages(win: BrowserWindow | null): Promise<Array<{ name: string; mediaType: string; data: string }>> {
  const opts: Electron.OpenDialogOptions = {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled || !res.filePaths.length) return []
  const out: Array<{ name: string; mediaType: string; data: string }> = []
  const mimeByExt: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif'
  }
  for (const fp of res.filePaths.slice(0, 4)) {
    try {
      const buf = fs.readFileSync(fp)
      if (buf.length > 6 * 1024 * 1024) continue
      const ext = fp.split('.').pop()?.toLowerCase() || 'png'
      out.push({
        name: fp.split('/').pop() || 'image.png',
        mediaType: mimeByExt[ext] || 'image/png',
        data: buf.toString('base64')
      })
    } catch {}
  }
  return out
}

export async function saveMarkdownExport(win: BrowserWindow | null, defaultName: string, content: string): Promise<boolean> {
  const opts: Electron.SaveDialogOptions = {
    defaultPath: defaultName.endsWith('.md') ? defaultName : `${defaultName}.md`,
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  }
  const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (res.canceled || !res.filePath) return false
  fs.writeFileSync(res.filePath, content, 'utf8')
  return true
}
