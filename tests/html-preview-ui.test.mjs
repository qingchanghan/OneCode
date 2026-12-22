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
})
