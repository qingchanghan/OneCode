import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { HtmlPreviewServer } from '../desktop/src/main/html-preview-server.ts'

const hostScript = fileURLToPath(new URL('../Sources/HarnessDesk/Resources/host.mjs', import.meta.url))

/** Raw HTTP request helper that does NOT normalize `..` or `//` in the request path. */
function rawRequest(port, rawPath, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method,
        headers
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: buf,
            text: buf.toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function parseSessionUrl(urlStr) {
  const u = new URL(urlStr)
  const parts = u.pathname.slice(1).split('/')
  return {
    port: Number(u.port),
    token: parts[0],
    previewId: parts[1],
    entryEncoded: parts.slice(2).join('/')
  }
}

test('random token validation rejects missing, wrong, and same-length wrong tokens with 403', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-html-tok-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const entry = path.join(tmp, 'index.html')
  fs.writeFileSync(entry, '<h1>ok</h1>', 'utf8')

  const server = new HtmlPreviewServer()
  t.after(() => server.dispose())

  const session = await server.createSession({ host: 'local', path: entry })
  const { port, token, previewId, entryEncoded } = parseSessionUrl(session.url)

  assert.equal(token.length, 48)
  assert.equal((await rawRequest(port, `/${token}/${previewId}/${entryEncoded}`)).status, 200)
  assert.equal((await rawRequest(port, `/${previewId}/${entryEncoded}`)).status, 403)
  assert.equal((await rawRequest(port, `/wrong/${previewId}/${entryEncoded}`)).status, 403)

  const sameLenWrong = (token[0] === 'a' ? 'b' : 'a') + token.slice(1)
  assert.equal((await rawRequest(port, `/${sameLenWrong}/${previewId}/${entryEncoded}`)).status, 403)
})

test('blocks traversal (.., %2e%2e, absolute paths, null byte), malformed encoding, and local symlink escape', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-html-sec-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const scope = path.join(base, 'proj')
  const siblingPrefix = path.join(base, 'proj-secret')
  fs.mkdirSync(scope, { recursive: true })
  fs.mkdirSync(siblingPrefix, { recursive: true })

  const entry = path.join(scope, 'index.html')
  const secretOutside = path.join(base, 'outside.txt')
  const secretPrefix = path.join(siblingPrefix, 'leak.txt')
  fs.writeFileSync(entry, '<html>safe</html>', 'utf8')
  fs.writeFileSync(secretOutside, 'TOP-SECRET', 'utf8')
  fs.writeFileSync(secretPrefix, 'PREFIX-SECRET', 'utf8')

  // Symlinks inside scope pointing outside scope (including sibling prefix collision)
  fs.symlinkSync(secretOutside, path.join(scope, 'escape-link.txt'))
  fs.symlinkSync(secretPrefix, path.join(scope, 'prefix-link.txt'))

  const server = new HtmlPreviewServer()
  t.after(() => server.dispose())

  const session = await server.createSession({ host: 'local', path: entry, root: scope })
  const { port, token, previewId } = parseSessionUrl(session.url)

  // Raw .. traversal
  assert.equal((await rawRequest(port, `/${token}/${previewId}/../outside.txt`)).status, 403)
  // Percent-encoded %2e%2e traversal
  assert.equal((await rawRequest(port, `/${token}/${previewId}/%2e%2e/outside.txt`)).status, 403)
  assert.equal((await rawRequest(port, `/${token}/${previewId}/sub/%2E%2E/%2E%2E/outside.txt`)).status, 403)
  // Encoded slash & double-slash absolute path smuggling
  assert.equal((await rawRequest(port, `/${token}/${previewId}/%2fetc%2fpasswd`)).status, 403)
  assert.equal((await rawRequest(port, `/${token}/${previewId}//etc/passwd`)).status, 403)
  // Null byte injection
  assert.equal((await rawRequest(port, `/${token}/${previewId}/index.html%00.png`)).status, 403)
  // Malformed percent-encoding -> 400
  assert.equal((await rawRequest(port, `/${token}/${previewId}/%E0%A4%A`)).status, 400)
  // Symlink escape -> 403
  assert.equal((await rawRequest(port, `/${token}/${previewId}/escape-link.txt`)).status, 403)
  assert.equal((await rawRequest(port, `/${token}/${previewId}/prefix-link.txt`)).status, 403)
})

test('serves local multi-file HTML with relative CSS/JS/PNG/SVG/JSON, Chinese & spaced filenames, MIME types, and security headers', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-html-local-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  fs.mkdirSync(path.join(root, 'reports'), { recursive: true })
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true })

  const htmlFile = path.join(root, 'reports', '中文 报告.html')
  fs.writeFileSync(
    htmlFile,
    '<!doctype html><link rel="stylesheet" href="../assets/style.css"><script src="../assets/app.js"></script><img src="../assets/logo.png">',
    'utf8'
  )
  fs.writeFileSync(path.join(root, 'assets', 'style.css'), 'body { color: #333; }', 'utf8')
  fs.writeFileSync(path.join(root, 'assets', 'app.js'), 'console.log("ok")', 'utf8')
  fs.writeFileSync(path.join(root, 'assets', 'data.json'), '{"ok":true}', 'utf8')
  fs.writeFileSync(path.join(root, 'assets', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
  fs.writeFileSync(path.join(root, 'assets', 'logo.png'), pngBytes)

  const server = new HtmlPreviewServer()
  t.after(() => server.dispose())

  const session = await server.createSession({ host: 'local', path: 'reports/中文 报告.html', root })
  assert.equal(session.host, 'local')
  assert.equal(session.scopeDir, fs.realpathSync(root))
  assert.equal(session.resolvedPath, fs.realpathSync(htmlFile))
  assert.ok(session.url.includes(encodeURIComponent('中文 报告.html')))

  const { port, token, previewId, entryEncoded } = parseSessionUrl(session.url)

  const htmlRes = await rawRequest(port, `/${token}/${previewId}/${entryEncoded}`)
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(htmlRes.headers['cache-control'], 'no-store')
  assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff')
  assert.equal(htmlRes.headers['referrer-policy'], 'no-referrer')
  assert.ok(htmlRes.text.includes('../assets/style.css'))

  // HEAD request returns headers with empty body
  const headRes = await rawRequest(port, `/${token}/${previewId}/${entryEncoded}`, 'HEAD')
  assert.equal(headRes.status, 200)
  assert.equal(headRes.body.length, 0)
  assert.equal(Number(headRes.headers['content-length']), htmlRes.body.length)

  // Browser-resolved relative assets under project root
  const cssRes = await rawRequest(port, `/${token}/${previewId}/assets/style.css`)
  assert.equal(cssRes.status, 200)
  assert.equal(cssRes.headers['content-type'], 'text/css; charset=utf-8')
  assert.equal(cssRes.text, 'body { color: #333; }')

  const jsRes = await rawRequest(port, `/${token}/${previewId}/assets/app.js`)
  assert.equal(jsRes.status, 200)
  assert.equal(jsRes.headers['content-type'], 'text/javascript; charset=utf-8')

  const jsonRes = await rawRequest(port, `/${token}/${previewId}/assets/data.json`)
  assert.equal(jsonRes.status, 200)
  assert.equal(jsonRes.headers['content-type'], 'application/json; charset=utf-8')

  const svgRes = await rawRequest(port, `/${token}/${previewId}/assets/icon.svg`)
  assert.equal(svgRes.status, 200)
  assert.equal(svgRes.headers['content-type'], 'image/svg+xml')

  const pngRes = await rawRequest(port, `/${token}/${previewId}/assets/logo.png`)
  assert.equal(pngRes.status, 200)
  assert.equal(pngRes.headers['content-type'], 'image/png')
  assert.deepEqual(pngRes.body, pngBytes)
})

test('remote provider enforces scopeRoot, uses LRU cache, and bypasses cache on _oc_reload', async (t) => {
  let version = 1
  const calls = []
  const files = {
    '/srv/app/pages/index.html': () => Buffer.from(`<h1>v${version}</h1>`, 'utf8'),
    '/srv/app/assets/main.js': () => Buffer.from('export const ok = true', 'utf8')
  }

  const provider = {
    async readFileBytes(host, params) {
      calls.push({ host, ...params })
      if (params.path === '/srv/app/forbidden.txt') {
        throw new Error('拒绝访问作用域之外的文件')
      }
      if (params.path === '/srv/app/huge.bin') {
        throw new Error('文件超过 25 MB')
      }
      const resolved = params.path.startsWith('/')
        ? params.path
        : path.posix.resolve(params.root || '/srv/app', params.path)
      const fn = files[resolved]
      if (!fn) throw new Error(`文件不存在或已移动：${params.path}`)
      const buf = fn()
      return {
        path: resolved,
        realRoot: params.root ? '/srv/app' : null,
        size: buf.length,
        data: buf.toString('base64')
      }
    }
  }

  const server = new HtmlPreviewServer(provider, { remoteCacheTtlMs: 8000, remoteCacheMaxBytes: 1024 * 1024 })
  t.after(() => server.dispose())

  const session = await server.createSession({
    host: 'dev-gpu-01',
    path: 'pages/index.html',
    root: '/srv/app'
  })
  assert.equal(session.scopeDir, '/srv/app')
  assert.equal(session.resolvedPath, '/srv/app/pages/index.html')
  assert.equal(session.host, 'dev-gpu-01')

  const { port, token, previewId } = parseSessionUrl(session.url)
  calls.length = 0

  // 1st GET fetches from remote with scopeRoot
  const r1 = await rawRequest(port, `/${token}/${previewId}/pages/index.html`)
  assert.equal(r1.status, 200)
  assert.equal(r1.text, '<h1>v1</h1>')
  assert.equal(r1.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].host, 'dev-gpu-01')
  assert.equal(calls[0].path, '/srv/app/pages/index.html')
  assert.equal(calls[0].scopeRoot, '/srv/app')

  // 2nd GET hits LRU cache (no provider call)
  version = 2
  const r2 = await rawRequest(port, `/${token}/${previewId}/pages/index.html`)
  assert.equal(r2.status, 200)
  assert.equal(r2.text, '<h1>v1</h1>')
  assert.equal(calls.length, 1)

  // _oc_reload bypasses cache read and updates cache with v2
  const r3 = await rawRequest(port, `/${token}/${previewId}/pages/index.html?_oc_reload=1700000000`)
  assert.equal(r3.status, 200)
  assert.equal(r3.text, '<h1>v2</h1>')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].scopeRoot, '/srv/app')

  // Subsequent plain GET sees refreshed v2 from cache
  version = 3
  const r4 = await rawRequest(port, `/${token}/${previewId}/pages/index.html`)
  assert.equal(r4.status, 200)
  assert.equal(r4.text, '<h1>v2</h1>')
  assert.equal(calls.length, 2)

  // Sibling asset fetch + remote error status mapping (403, 404, 413)
  const jsRes = await rawRequest(port, `/${token}/${previewId}/assets/main.js`)
  assert.equal(jsRes.status, 200)
  assert.equal(jsRes.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.equal(calls.at(-1).scopeRoot, '/srv/app')

  assert.equal((await rawRequest(port, `/${token}/${previewId}/forbidden.txt`)).status, 403)
  assert.equal((await rawRequest(port, `/${token}/${previewId}/missing.js`)).status, 404)
  assert.equal((await rawRequest(port, `/${token}/${previewId}/huge.bin`)).status, 413)
})

test('handles 404, 405, oversized local file 413, LRU session eviction, and dispose shutdown', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-html-limits-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const f1 = path.join(tmp, 'a.html')
  const f2 = path.join(tmp, 'b.html')
  const f3 = path.join(tmp, 'c.html')
  const big = path.join(tmp, 'big.bin')
  fs.writeFileSync(f1, 'a', 'utf8')
  fs.writeFileSync(f2, 'b', 'utf8')
  fs.writeFileSync(f3, 'c', 'utf8')
  fs.writeFileSync(big, Buffer.alloc(128, 0x41))

  const server = new HtmlPreviewServer(undefined, { maxSessions: 2, localMaxBytes: 64 })
  t.after(() => server.dispose())

  const s1 = await server.createSession({ host: 'local', path: f1 })
  const p1 = parseSessionUrl(s1.url)

  // 405 for non-GET/HEAD
  const postRes = await rawRequest(p1.port, `/${p1.token}/${p1.previewId}/a.html`, 'POST')
  assert.equal(postRes.status, 405)
  assert.equal(postRes.headers['allow'], 'GET, HEAD')

  // 404 for missing file and unknown previewId
  assert.equal((await rawRequest(p1.port, `/${p1.token}/${p1.previewId}/nope.js`)).status, 404)
  assert.equal((await rawRequest(p1.port, `/${p1.token}/unknown-id/a.html`)).status, 404)

  // 413 for oversized local file (> 64 bytes)
  assert.equal((await rawRequest(p1.port, `/${p1.token}/${p1.previewId}/big.bin`)).status, 413)

  // Session LRU eviction (maxSessions = 2 -> adding s2 & s3 evicts s1)
  const s2 = await server.createSession({ host: 'local', path: f2 })
  const s3 = await server.createSession({ host: 'local', path: f3 })
  assert.equal((await rawRequest(p1.port, `/${p1.token}/${p1.previewId}/a.html`)).status, 404)
  const p2 = parseSessionUrl(s2.url)
  const p3 = parseSessionUrl(s3.url)
  assert.equal((await rawRequest(p2.port, `/${p2.token}/${p2.previewId}/b.html`)).status, 200)
  assert.equal((await rawRequest(p3.port, `/${p3.token}/${p3.previewId}/c.html`)).status, 200)

  // Dispose stops server cleanly
  assert.equal(server.isRunning(), true)
  await server.dispose()
  assert.equal(server.isRunning(), false)
  await assert.rejects(() => rawRequest(p3.port, `/${p3.token}/${p3.previewId}/c.html`))
})

test('host.mjs op=fileBytes enforces scopeRoot realpath boundary against symlink escape and prefix collisions', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-host-scope-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const scope = path.join(base, 'app')
  const sibling = path.join(base, 'app2')
  fs.mkdirSync(scope, { recursive: true })
  fs.mkdirSync(sibling, { recursive: true })

  const inside = path.join(scope, 'index.html')
  const outside = path.join(sibling, 'secret.txt')
  const symlinkEscape = path.join(scope, 'evil.txt')
  fs.writeFileSync(inside, '<h1>你好</h1>', 'utf8')
  fs.writeFileSync(outside, 'SECRET', 'utf8')
  fs.symlinkSync(outside, symlinkEscape)

  const runHost = (req) =>
    JSON.parse(
      execFileSync(process.execPath, ['--no-warnings', hostScript, Buffer.from(JSON.stringify(req)).toString('base64')], {
        encoding: 'utf8'
      })
    )

  // Allowed inside scopeRoot
  const okRes = runHost({ op: 'fileBytes', path: inside, scopeRoot: scope, maxBytes: 25 * 1024 * 1024 })
  assert.equal(okRes.path, fs.realpathSync(inside))
  assert.equal(Buffer.from(okRes.data, 'base64').toString('utf8'), '<h1>你好</h1>')

  // Blocked: symlink escape to sibling prefix directory
  assert.throws(
    () => runHost({ op: 'fileBytes', path: symlinkEscape, scopeRoot: scope }),
    /拒绝访问作用域之外的文件/
  )

  // Blocked: direct path to sibling prefix directory (`app2` vs `app`)
  assert.throws(
    () => runHost({ op: 'fileBytes', path: outside, scopeRoot: scope }),
    /拒绝访问作用域之外的文件/
  )
})

test('rejects spoofed Host headers (DNS rebinding defense) and returns 403 for unreadable local files', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-html-defense-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const entry = path.join(tmp, 'index.html')
  const unreadable = path.join(tmp, 'secret.txt')
  fs.writeFileSync(entry, '<h1>hello</h1>', 'utf8')
  fs.writeFileSync(unreadable, 'no-read', 'utf8')

  const server = new HtmlPreviewServer()
  t.after(() => server.dispose())

  const session = await server.createSession({ host: 'local', path: entry, root: tmp })
  const { port, token, previewId } = parseSessionUrl(session.url)
  const validPath = `/${token}/${previewId}/index.html`

  // Spoofed Host headers must be rejected with 403
  assert.equal((await rawRequest(port, validPath, 'GET', { Host: 'evil.example' })).status, 403)
  assert.equal((await rawRequest(port, validPath, 'GET', { Host: `evil.example:${port}` })).status, 403)
  assert.equal((await rawRequest(port, validPath, 'GET', { Host: '127.0.0.1:1' })).status, 403)
  // Valid loopback Host headers succeed
  assert.equal((await rawRequest(port, validPath, 'GET', { Host: `127.0.0.1:${port}` })).status, 200)
  assert.equal((await rawRequest(port, validPath, 'GET', { Host: '127.0.0.1' })).status, 200)

  // Unreadable file (chmod 0o000) returns 403 instead of 200 (skip if running as root)
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    fs.chmodSync(unreadable, 0o000)
    t.after(() => {
      try {
        fs.chmodSync(unreadable, 0o644)
      } catch {}
    })
    const getRes = await rawRequest(port, `/${token}/${previewId}/secret.txt`, 'GET')
    assert.equal(getRes.status, 403)
    const headRes = await rawRequest(port, `/${token}/${previewId}/secret.txt`, 'HEAD')
    assert.equal(headRes.status, 403)
  }
})
