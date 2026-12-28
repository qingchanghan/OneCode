import type { HtmlFileContentResult, RemoteFilePayload } from '@shared/types'

export type CopyContentMode = 'text' | 'html' | 'image'

export interface CopyContentCapability {
  mode: CopyContentMode
  label: string
  title: string
}

export interface CopyContentOutcome {
  ok: boolean
  mode: CopyContentMode
  truncated?: boolean
  label: string
  error?: string
}

const SVG_MEDIA_TYPE_RE = /^image\/svg\+xml\b/i

/**
 * Determines whether the "Copy content" button should be shown in FilePreviewPane
 * and what copy mode/label applies.
 *
 * - Directories (`dir`/`directory`), binaries (`binary`), and PDFs (`pdf`) return `null`.
 * - HTML files (in either preview or source mode) return `'html'` as soon as a preview
 *   source or text payload is available.
 * - Text files (`kind === 'text'`) return `'text'`.
 * - Image files (`kind === 'image'` with base64 `data`) return `'image'` when clipboard
 *   image writing is supported or the image is an SVG that can fall back to text copy.
 */
export function getCopyContentCapability(params: {
  payload: Pick<RemoteFilePayload, 'kind' | 'text' | 'data' | 'mediaType'> | null
  isHtml: boolean
  hasHtmlPreviewSource: boolean
  hasCopyImage: boolean
}): CopyContentCapability | null {
  const { payload, isHtml, hasHtmlPreviewSource, hasCopyImage } = params
  const kind = payload?.kind

  if (kind === 'dir' || kind === 'directory' || kind === 'binary' || kind === 'pdf') {
    return null
  }

  if (isHtml) {
    const hasTextPayload = kind === 'text' && typeof payload?.text === 'string'
    if (hasHtmlPreviewSource || hasTextPayload) {
      return {
        mode: 'html',
        label: '复制内容',
        title: '复制完整 HTML 内容'
      }
    }
    return null
  }

  if (kind === 'text' && typeof payload?.text === 'string') {
    return {
      mode: 'text',
      label: '复制内容',
      title: '复制文件内容'
    }
  }

  if (kind === 'image' && typeof payload?.data === 'string' && payload.data.length > 0) {
    const isSvg = SVG_MEDIA_TYPE_RE.test(payload.mediaType || '')
    if (hasCopyImage || isSvg) {
      return {
        mode: 'image',
        label: '复制图片',
        title: '复制图片到剪贴板'
      }
    }
  }

  return null
}

/**
 * Decodes a base64-encoded UTF-8 string (works in both browser and Node runtimes).
 */
export function decodeBase64Utf8(base64: string): string | null {
  try {
    if (typeof atob === 'function') {
      const bin = atob(base64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      return new TextDecoder().decode(bytes)
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(base64, 'base64').toString('utf8')
    }
  } catch {}
  return null
}

/**
 * Resolves the best available content (fetching full untruncated content via `readFullText`
 * when needed) and writes it to the clipboard.
 */
export async function executeCopyFileContent(params: {
  mode: CopyContentMode
  payload: Pick<RemoteFilePayload, 'kind' | 'text' | 'truncated' | 'data' | 'mediaType'> | null
  htmlDoc: string | null
  readFullText?: () => Promise<HtmlFileContentResult>
  writeText: (text: string) => Promise<boolean>
  writeImage?: (dataUrl: string) => Promise<boolean>
}): Promise<CopyContentOutcome> {
  const { mode, payload, htmlDoc, readFullText, writeText, writeImage } = params

  const writeTextResult = async (
    text: string,
    truncated: boolean,
    resultMode: 'text' | 'html'
  ): Promise<CopyContentOutcome> => {
    const ok = await writeText(text)
    if (!ok) {
      return { ok: false, mode: resultMode, label: '复制失败', error: '写入剪贴板失败' }
    }
    return {
      ok: true,
      mode: resultMode,
      truncated,
      label: truncated ? '已复制（前 512 KB）' : '已复制'
    }
  }

  if (mode === 'html') {
    if (typeof htmlDoc === 'string') {
      return writeTextResult(htmlDoc, false, 'html')
    }

    const hasText = payload?.kind === 'text' && typeof payload.text === 'string'
    if (hasText && !payload.truncated) {
      return writeTextResult(payload.text!, false, 'html')
    }

    let fetchError = ''
    if (readFullText) {
      try {
        const res = await readFullText()
        if (res?.ok && typeof res.html === 'string') {
          return writeTextResult(res.html, false, 'html')
        }
        fetchError = res?.error || ''
      } catch (err) {
        fetchError = err instanceof Error ? err.message : String(err)
      }
    }

    if (hasText) {
      return writeTextResult(payload.text!, Boolean(payload.truncated), 'html')
    }

    return {
      ok: false,
      mode: 'html',
      label: '复制失败',
      error: fetchError || '无法读取 HTML 文件内容'
    }
  }

  if (mode === 'text') {
    if (payload?.kind !== 'text' || typeof payload.text !== 'string') {
      return { ok: false, mode: 'text', label: '复制失败', error: '文件内容尚未加载' }
    }

    if (payload.truncated && readFullText) {
      try {
        const res = await readFullText()
        if (res?.ok && typeof res.html === 'string') {
          return writeTextResult(res.html, false, 'text')
        }
      } catch {}
    }

    return writeTextResult(payload.text, Boolean(payload.truncated), 'text')
  }

  // Image mode
  if (payload?.kind !== 'image' || !payload.data) {
    return { ok: false, mode: 'image', label: '复制失败', error: '图片尚未加载' }
  }

  const mediaType = payload.mediaType || 'image/png'
  const dataUrl = `data:${mediaType};base64,${payload.data}`

  if (writeImage) {
    try {
      const ok = await writeImage(dataUrl)
      if (ok) {
        return { ok: true, mode: 'image', label: '已复制' }
      }
    } catch {}
  }

  // SVG fallback: Electron nativeImage cannot construct from SVG data URLs, so copy raw SVG XML text
  if (SVG_MEDIA_TYPE_RE.test(mediaType)) {
    const svgText = decodeBase64Utf8(payload.data)
    if (svgText !== null) {
      const ok = await writeText(svgText)
      if (ok) {
        return { ok: true, mode: 'image', label: '已复制' }
      }
    }
  }

  return { ok: false, mode: 'image', label: '复制失败', error: '当前环境不支持复制该图片' }
}
