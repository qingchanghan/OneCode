import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  HTML_PROXY_IFRAME_SANDBOX,
  HTML_SRCDOC_IFRAME_SANDBOX,
  buildReloadablePreviewUrl,
  detectHtmlPreviewRuntime,
  getHtmlIframeSandbox,
  getInitialHtmlViewMode,
  isHtmlFilePath,
  isSafeLoopbackPreviewUrl,
  shouldShowPwaCspHint,
  stripHtmlLinkQueryOrFragment
} from '../desktop/src/renderer/components/rightpane/htmlPreviewLogic.ts'
import {
  decodeBase64Utf8,
  executeCopyFileContent,
  getCopyContentCapability
} from '../desktop/src/renderer/components/rightpane/filePreviewCopyLogic.ts'

test('isHtmlFilePath recognizes .html/.htm case-insensitively and rejects non-HTML or directory paths', () => {
  assert.equal(isHtmlFilePath('/tmp/report.html'), true)
  assert.equal(isHtmlFilePath('/tmp/index.HTM'), true)
  assert.equal(isHtmlFilePath('reports/bench.HTML'), true)
  assert.equal(isHtmlFilePath('file:///Users/a/demo.htm?v=1#top'), true)
  assert.equal(isHtmlFilePath('/tmp/page.html#L42'), true)

  assert.equal(isHtmlFilePath(''), false)
  assert.equal(isHtmlFilePath(null), false)
  assert.equal(isHtmlFilePath(undefined), false)
  assert.equal(isHtmlFilePath('/tmp/report.html/'), false)
  assert.equal(isHtmlFilePath('/tmp/report.html.bak'), false)
  assert.equal(isHtmlFilePath('/tmp/app.tsx'), false)
  assert.equal(isHtmlFilePath('/tmp/README.md'), false)
})

test('getInitialHtmlViewMode defaults to preview when no line number and source when line number is present', () => {
  assert.equal(getInitialHtmlViewMode(undefined), 'preview')
  assert.equal(getInitialHtmlViewMode(null), 'preview')
  assert.equal(getInitialHtmlViewMode(0), 'preview')
  assert.equal(getInitialHtmlViewMode(-5), 'preview')
  assert.equal(getInitialHtmlViewMode(Number.NaN), 'preview')

  assert.equal(getInitialHtmlViewMode(1), 'source')
  assert.equal(getInitialHtmlViewMode(42), 'source')
})

test('buildReloadablePreviewUrl appends or updates _oc_reload while preserving existing query and hash', () => {
  const base = 'http://127.0.0.1:45678/tok123/pid456/report.html'
  assert.equal(buildReloadablePreviewUrl(base, 0), base)
  assert.equal(buildReloadablePreviewUrl(base, -1), base)
  assert.equal(
    buildReloadablePreviewUrl(base, 1700000000123),
    'http://127.0.0.1:45678/tok123/pid456/report.html?_oc_reload=1700000000123'
  )

  const withQueryAndHash = 'http://127.0.0.1:45678/tok/pid/index.html?tab=perf&_oc_reload=111#chart'
  assert.equal(
    buildReloadablePreviewUrl(withQueryAndHash, 222),
    'http://127.0.0.1:45678/tok/pid/index.html?tab=perf&_oc_reload=222#chart'
  )

  assert.equal(buildReloadablePreviewUrl('', 123), '')
})

test('isSafeLoopbackPreviewUrl accepts only http loopback preview URLs', () => {
  assert.equal(isSafeLoopbackPreviewUrl('http://127.0.0.1:51234/tok/pid/index.html'), true)
  assert.equal(isSafeLoopbackPreviewUrl('http://localhost:51234/tok/pid/index.html'), true)

  assert.equal(isSafeLoopbackPreviewUrl('https://127.0.0.1:51234/tok/pid/index.html'), false)
  assert.equal(isSafeLoopbackPreviewUrl('http://example.com/index.html'), false)
  assert.equal(isSafeLoopbackPreviewUrl('file:///etc/passwd'), false)
  assert.equal(isSafeLoopbackPreviewUrl('javascript:alert(1)'), false)
  assert.equal(isSafeLoopbackPreviewUrl(''), false)
  assert.equal(isSafeLoopbackPreviewUrl(null), false)
})

test('getHtmlIframeSandbox strictly isolates srcDoc without allow-same-origin and allows it only on loopback proxy URL', () => {
  const proxySandbox = getHtmlIframeSandbox('proxy-url')
  assert.equal(proxySandbox, HTML_PROXY_IFRAME_SANDBOX)
  assert.ok(proxySandbox.includes('allow-scripts'))
  assert.ok(proxySandbox.includes('allow-same-origin'))
  assert.ok(proxySandbox.includes('allow-forms'))
  assert.ok(proxySandbox.includes('allow-downloads'))
  assert.ok(proxySandbox.includes('allow-popups'))

  const srcDocSandbox = getHtmlIframeSandbox('srcdoc')
  assert.equal(srcDocSandbox, HTML_SRCDOC_IFRAME_SANDBOX)
  assert.ok(srcDocSandbox.includes('allow-scripts'))
  assert.ok(srcDocSandbox.includes('allow-forms'))
  assert.ok(srcDocSandbox.includes('allow-popups'))
  // CRITICAL SECURITY INVARIANT: srcDoc MUST NEVER have allow-same-origin
  assert.equal(srcDocSandbox.includes('allow-same-origin'), false)
})

test('detectHtmlPreviewRuntime and shouldShowPwaCspHint distinguish desktop, iOS WKWebView, and PWA', () => {
  assert.equal(detectHtmlPreviewRuntime({ mobile: false, hasWebkitBridge: false }), 'desktop')
  assert.equal(detectHtmlPreviewRuntime({ mobile: true, hasWebkitBridge: true }), 'ios')
  assert.equal(detectHtmlPreviewRuntime({ mobile: true, hasWebkitBridge: false }), 'pwa')

  assert.equal(shouldShowPwaCspHint('desktop', 'proxy-url'), false)
  assert.equal(shouldShowPwaCspHint('desktop', 'srcdoc'), false)
  assert.equal(shouldShowPwaCspHint('ios', 'srcdoc'), false)
  assert.equal(shouldShowPwaCspHint('pwa', 'proxy-url'), false)
  assert.equal(shouldShowPwaCspHint('pwa', 'srcdoc'), true)
})

test('stripHtmlLinkQueryOrFragment strips non-line fragment/query from HTML links while leaving other paths untouched', () => {
  assert.equal(stripHtmlLinkQueryOrFragment('/proj/report.html#summary'), '/proj/report.html')
  assert.equal(stripHtmlLinkQueryOrFragment('/proj/index.HTM?foo=bar#sec'), '/proj/index.HTM')
  assert.equal(stripHtmlLinkQueryOrFragment('/proj/report.html'), '/proj/report.html')
  assert.equal(stripHtmlLinkQueryOrFragment('/proj/src/app.ts'), '/proj/src/app.ts')
})

test('FilePreviewPane static regression check: srcDoc iframe uses safe sandbox helper and never hardcodes allow-same-origin on srcDoc', () => {
  const src = readFileSync(
    new URL('../desktop/src/renderer/components/rightpane/FilePreviewPane.tsx', import.meta.url),
    'utf8'
  )
  assert.match(src, /sandbox=\{getHtmlIframeSandbox\('proxy-url'\)\}/)
  assert.match(src, /sandbox=\{getHtmlIframeSandbox\('srcdoc'\)\}/)
  assert.match(src, /window\.onecode\.openExternal\(htmlSession\.url\)/)
  assert.match(src, /htmlReqSeqRef/)
  assert.match(src, /executeCopyFileContent/)
  assert.match(src, /getCopyContentCapability/)
  assert.match(src, /copyContentTimerRef/)
})

test('getCopyContentCapability shows/hides copy button appropriately across file kinds', () => {
  // Regular text/code/markdown/json -> text mode
  assert.deepEqual(
    getCopyContentCapability({
      payload: { kind: 'text', text: 'const x = 1' },
      isHtml: false,
      hasHtmlPreviewSource: false,
      hasCopyImage: true
    }),
    { mode: 'text', label: '复制内容', title: '复制文件内容' }
  )

  // Empty text file is still copyable
  assert.equal(
    getCopyContentCapability({
      payload: { kind: 'text', text: '' },
      isHtml: false,
      hasHtmlPreviewSource: false,
      hasCopyImage: false
    })?.mode,
    'text'
  )

  // HTML in desktop proxy preview mode (even before readFile payload arrives) -> html mode
  assert.deepEqual(
    getCopyContentCapability({
      payload: null,
      isHtml: true,
      hasHtmlPreviewSource: true,
      hasCopyImage: true
    }),
    { mode: 'html', label: '复制内容', title: '复制完整 HTML 内容' }
  )

  // Raster image with copyImage bridge -> image mode; without bridge -> hidden
  assert.deepEqual(
    getCopyContentCapability({
      payload: { kind: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
      isHtml: false,
      hasHtmlPreviewSource: false,
      hasCopyImage: true
    }),
    { mode: 'image', label: '复制图片', title: '复制图片到剪贴板' }
  )
  assert.equal(
    getCopyContentCapability({
      payload: { kind: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
      isHtml: false,
      hasHtmlPreviewSource: false,
      hasCopyImage: false
    }),
    null
  )

  // SVG image remains copyable even without copyImage (falls back to SVG XML text)
  assert.equal(
    getCopyContentCapability({
      payload: { kind: 'image', data: Buffer.from('<svg></svg>').toString('base64'), mediaType: 'image/svg+xml' },
      isHtml: false,
      hasHtmlPreviewSource: false,
      hasCopyImage: false
    })?.mode,
    'image'
  )

  // Directories, binaries, and PDFs never show copy content button
  for (const kind of ['dir', 'directory', 'binary', 'pdf']) {
    assert.equal(
      getCopyContentCapability({
        payload: { kind },
        isHtml: false,
        hasHtmlPreviewSource: false,
        hasCopyImage: true
      }),
      null
    )
  }
})

test('executeCopyFileContent copies full text, fetches untruncated text on >512KB files, and falls back gracefully', async () => {
  const copied = []
  const writeText = async (t) => {
    copied.push(t)
    return true
  }

  // 1) Untruncated text copies directly without calling readFullText
  let fetchCount = 0
  const r1 = await executeCopyFileContent({
    mode: 'text',
    payload: { kind: 'text', text: 'hello world', truncated: false },
    htmlDoc: null,
    readFullText: async () => {
      fetchCount += 1
      return { ok: true, html: 'should-not-be-called' }
    },
    writeText
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.truncated, false)
  assert.equal(r1.label, '已复制')
  assert.equal(fetchCount, 0)
  assert.equal(copied.at(-1), 'hello world')

  // 2) Truncated text fetches full text via readHtmlFile (up to 8 MB)
  const r2 = await executeCopyFileContent({
    mode: 'text',
    payload: { kind: 'text', text: 'partial-512kb', truncated: true },
    htmlDoc: null,
    readFullText: async () => {
      fetchCount += 1
      return { ok: true, html: 'complete-2mb-file-content' }
    },
    writeText
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.truncated, false)
  assert.equal(r2.label, '已复制')
  assert.equal(fetchCount, 1)
  assert.equal(copied.at(-1), 'complete-2mb-file-content')

  // 3) Truncated text when readFullText fails (>8 MB or error) falls back to 512 KB text with clear label
  const r3 = await executeCopyFileContent({
    mode: 'text',
    payload: { kind: 'text', text: 'partial-512kb-only', truncated: true },
    htmlDoc: null,
    readFullText: async () => ({ ok: false, error: 'file exceeds 8MB' }),
    writeText
  })
  assert.equal(r3.ok, true)
  assert.equal(r3.truncated, true)
  assert.equal(r3.label, '已复制（前 512 KB）')
  assert.equal(copied.at(-1), 'partial-512kb-only')
})

test('executeCopyFileContent copies full HTML in both preview and source modes', async () => {
  const copied = []
  const writeText = async (t) => {
    copied.push(t)
    return true
  }

  // 1) Already has htmlDoc (mobile/PWA srcDoc mode) -> copies directly
  const r1 = await executeCopyFileContent({
    mode: 'html',
    payload: { kind: 'text', text: 'truncated...', truncated: true },
    htmlDoc: '<html><body>Full Mobile HTML</body></html>',
    writeText
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.truncated, false)
  assert.equal(copied.at(-1), '<html><body>Full Mobile HTML</body></html>')

  // 2) Desktop proxy preview mode (htmlDoc === null, payload truncated or not loaded) -> fetches via readFullText
  const r2 = await executeCopyFileContent({
    mode: 'html',
    payload: null,
    htmlDoc: null,
    readFullText: async () => ({ ok: true, html: '<!doctype html><h1>Full Report</h1>' }),
    writeText
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.truncated, false)
  assert.equal(copied.at(-1), '<!doctype html><h1>Full Report</h1>')

  // 3) Desktop proxy mode where >8MB HTML fetch fails -> falls back to 512 KB payload.text
  const r3 = await executeCopyFileContent({
    mode: 'html',
    payload: { kind: 'text', text: '<html>partial...</html>', truncated: true },
    htmlDoc: null,
    readFullText: async () => ({ ok: false, error: 'too large' }),
    writeText
  })
  assert.equal(r3.ok, true)
  assert.equal(r3.truncated, true)
  assert.equal(r3.label, '已复制（前 512 KB）')
  assert.equal(copied.at(-1), '<html>partial...</html>')

  // 4) Clipboard write failure reports clear error
  const r4 = await executeCopyFileContent({
    mode: 'html',
    payload: { kind: 'text', text: '<p>hi</p>', truncated: false },
    htmlDoc: null,
    writeText: async () => false
  })
  assert.equal(r4.ok, false)
  assert.equal(r4.label, '复制失败')
})

test('executeCopyFileContent copies raster images via writeImage and falls back to UTF-8 text for SVG', async () => {
  const imageCopies = []
  const textCopies = []

  // 1) Raster PNG copied via writeImage
  const r1 = await executeCopyFileContent({
    mode: 'image',
    payload: { kind: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
    htmlDoc: null,
    writeText: async (t) => {
      textCopies.push(t)
      return true
    },
    writeImage: async (url) => {
      imageCopies.push(url)
      return true
    }
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.label, '已复制')
  assert.equal(imageCopies[0], 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(textCopies.length, 0)

  // 2) SVG where native copyImage returns false -> gracefully decodes and copies SVG XML text
  const svgXml = '<svg xmlns="http://www.w3.org/2000/svg"><text>你好</text></svg>'
  const svgB64 = Buffer.from(svgXml, 'utf8').toString('base64')
  assert.equal(decodeBase64Utf8(svgB64), svgXml)

  const r2 = await executeCopyFileContent({
    mode: 'image',
    payload: { kind: 'image', data: svgB64, mediaType: 'image/svg+xml' },
    htmlDoc: null,
    writeText: async (t) => {
      textCopies.push(t)
      return true
    },
    writeImage: async () => false
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.label, '已复制')
  assert.equal(textCopies[0], svgXml)

  // 3) Raster image failure reports error
  const r3 = await executeCopyFileContent({
    mode: 'image',
    payload: { kind: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
    htmlDoc: null,
    writeText: async () => true,
    writeImage: async () => false
  })
  assert.equal(r3.ok, false)
  assert.equal(r3.label, '复制失败')
})
