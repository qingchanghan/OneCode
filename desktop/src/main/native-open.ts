import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { clipboard, dialog, shell, type BrowserWindow } from 'electron'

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

export interface PickedAttachments {
  images: Array<{ name: string; mediaType: string; data: string }>
  files: Array<{ name: string; mediaType: string; size: number; data: string }>
  skipped: string[]
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

const FILE_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  json: 'application/json',
  md: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  py: 'text/x-python',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  js: 'text/javascript',
  jsx: 'text/javascript',
  c: 'text/x-c',
  cc: 'text/x-c++',
  cpp: 'text/x-c++',
  cu: 'text/plain',
  h: 'text/x-c',
  hpp: 'text/x-c++',
  rs: 'text/x-rust',
  go: 'text/x-go',
  sh: 'text/x-shellscript',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  toml: 'text/plain',
  xml: 'application/xml',
  html: 'text/html',
  css: 'text/css',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

function readPathsAsAttachments(filePaths: string[], maxFileBytes = 20 * 1024 * 1024): PickedAttachments {
  const out: PickedAttachments = { images: [], files: [], skipped: [] }
  for (const fp of filePaths.slice(0, 8)) {
    try {
      const st = fs.statSync(fp)
      const name = path.basename(fp) || 'attachment'
      if (!st.isFile()) {
        out.skipped.push(`${name}（暂不支持直接上传文件夹）`)
        continue
      }
      const ext = path.extname(fp).slice(1).toLowerCase()
      const imgMime = IMAGE_MIME_BY_EXT[ext]
      if (imgMime) {
        if (st.size > 6 * 1024 * 1024) {
          out.skipped.push(`${name}（图片超过 6 MB）`)
          continue
        }
        const buf = fs.readFileSync(fp)
        out.images.push({ name, mediaType: imgMime, data: buf.toString('base64') })
      } else {
        if (st.size > maxFileBytes) {
          out.skipped.push(`${name}（文件超过 ${Math.round(maxFileBytes / (1024 * 1024))} MB）`)
          continue
        }
        const buf = fs.readFileSync(fp)
        out.files.push({
          name,
          mediaType: FILE_MIME_BY_EXT[ext] || 'application/octet-stream',
          size: st.size,
          data: buf.toString('base64')
        })
      }
    } catch {
      out.skipped.push(path.basename(fp) || fp)
    }
  }
  return out
}

export async function pickLocalFiles(win: BrowserWindow | null): Promise<PickedAttachments> {
  const opts: Electron.OpenDialogOptions = {
    properties: ['openFile', 'multiSelections']
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled || !res.filePaths.length) return { images: [], files: [], skipped: [] }
  return readPathsAsAttachments(res.filePaths)
}

function getClipboardFilePaths(): string[] {
  if (process.platform === 'darwin') {
    try {
      const raw = clipboard.readBuffer('NSFilenamesPboardType')
      if (raw && raw.length > 0) {
        const jsonOut = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
          input: raw,
          timeout: 1500
        }).toString('utf8')
        const parsed = JSON.parse(jsonOut)
        if (Array.isArray(parsed)) {
          const valid = parsed.filter((x): x is string => typeof x === 'string' && x.startsWith('/'))
          if (valid.length > 0) return valid
        }
      }
    } catch {}
    try {
      const fileUrl = clipboard.read('public.file-url').trim()
      if (fileUrl.startsWith('file://')) {
        const decoded = decodeURIComponent(fileUrl.replace(/^file:\/\//, ''))
        if (decoded && fs.existsSync(decoded)) return [decoded]
      }
    } catch {}
  }
  return []
}

export function hasClipboardFiles(): boolean {
  return getClipboardFilePaths().length > 0
}

export function readClipboardFiles(): PickedAttachments {
  const paths = getClipboardFilePaths()
  if (!paths.length) return { images: [], files: [], skipped: [] }
  return readPathsAsAttachments(paths)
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
