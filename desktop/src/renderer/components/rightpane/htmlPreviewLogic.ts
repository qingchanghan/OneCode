export type HtmlViewMode = 'preview' | 'source'
export type HtmlRenderStrategy = 'proxy-url' | 'srcdoc'
export type HtmlPreviewRuntime = 'desktop' | 'ios' | 'pwa'

export const HTML_PROXY_IFRAME_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups'

export const HTML_SRCDOC_IFRAME_SANDBOX =
  'allow-scripts allow-forms allow-popups'

/**
 * Returns true if the path points to an `.html` or `.htm` file (case-insensitive),
 * ignoring optional URL query strings or hash fragments.
 */
export function isHtmlFilePath(filePath: string | null | undefined): boolean {
  if (!filePath) return false
  const trimmed = filePath.trim()
  if (!trimmed || trimmed.endsWith('/')) return false
  const clean = trimmed.replace(/[?#].*$/, '')
  return /\.html?$/i.test(clean)
}

/**
 * Default view mode when opening an HTML file:
 * - No specific source line (`line == null` or `<= 0`) -> `'preview'`
 * - Explicit source line link (e.g. `foo.html#L42`) -> `'source'`
 */
export function getInitialHtmlViewMode(line?: number | null): HtmlViewMode {
  if (typeof line === 'number' && Number.isFinite(line) && line > 0) {
    return 'source'
  }
  return 'preview'
}

/**
 * Validates that a preview proxy URL points to a safe loopback HTTP origin
 * (`http://127.0.0.1:<port>/...` or `http://localhost:<port>/...`).
 */
export function isSafeLoopbackPreviewUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:') return false
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  } catch {
    return false
  }
}

/**
 * Attaches or updates `?_oc_reload=<ts>` on a local preview proxy URL to bypass
 * the 8-second remote cache and force iframe reload while preserving existing query/hash.
 */
export function buildReloadablePreviewUrl(baseUrl: string, reloadNonce: number): string {
  if (!baseUrl) return ''
  if (!Number.isFinite(reloadNonce) || reloadNonce <= 0) return baseUrl
  try {
    const parsed = new URL(baseUrl)
    parsed.searchParams.set('_oc_reload', String(Math.floor(reloadNonce)))
    return parsed.toString()
  } catch {
    const hashIdx = baseUrl.indexOf('#')
    const beforeHash = hashIdx >= 0 ? baseUrl.slice(0, hashIdx) : baseUrl
    const hash = hashIdx >= 0 ? baseUrl.slice(hashIdx) : ''
    const sep = beforeHash.includes('?') ? '&' : '?'
    return `${beforeHash}${sep}_oc_reload=${Math.floor(reloadNonce)}${hash}`
  }
}

/**
 * Returns the strict iframe `sandbox` attribute for the active HTML rendering strategy.
 * - `'proxy-url'`: served from an independent `http://127.0.0.1:<port>` origin, so `allow-same-origin`
 *   is isolated from the parent Electron app origin and enables relative assets / fetch / storage.
 * - `'srcdoc'`: inline document in iOS/PWA — MUST NEVER include `allow-same-origin` to prevent
 *   same-origin escape into the parent app window or `onecode://app/`.
 */
export function getHtmlIframeSandbox(strategy: HtmlRenderStrategy): string {
  return strategy === 'proxy-url' ? HTML_PROXY_IFRAME_SANDBOX : HTML_SRCDOC_IFRAME_SANDBOX
}

export function detectHtmlPreviewRuntime(env: {
  mobile: boolean
  hasWebkitBridge: boolean
}): HtmlPreviewRuntime {
  if (!env.mobile) return 'desktop'
  return env.hasWebkitBridge ? 'ios' : 'pwa'
}

export function shouldShowPwaCspHint(
  runtime: HtmlPreviewRuntime,
  strategy: HtmlRenderStrategy
): boolean {
  return runtime === 'pwa' && strategy === 'srcdoc'
}

/**
 * Resolves the clean file path for HTML links in Markdown when non-line fragments/queries
 * (e.g. `report.html#summary` or `file:///path/report.html?v=1`) are present.
 */
export function stripHtmlLinkQueryOrFragment(rawPath: string): string {
  const m = rawPath.match(/^(.+?\.html?)(?:[?#].*)$/i)
  return m ? m[1] : rawPath
}
