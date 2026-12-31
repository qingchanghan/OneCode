import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs, { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const mockElectronDir = mkdtempSync(join(tmpdir(), 'onecode-perf-electron-'))
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: 'onecode-mock:electron', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'onecode-mock:electron') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export const app = { isPackaged: false, getPath: () => ${JSON.stringify(mockElectronDir)}, getAppPath: () => process.cwd() };`
      }
    }
    return nextLoad(url, context)
  }
})
process.on('exit', () => {
  try { rmSync(mockElectronDir, { recursive: true, force: true }) } catch {}
})

const hostWorker = fileURLToPath(new URL('../Sources/HarnessDesk/Resources/host.mjs', import.meta.url))
const liveWorker = fileURLToPath(new URL('../Sources/HarnessDesk/Resources/live.py', import.meta.url))
const engineDir = fileURLToPath(new URL('../Sources/HarnessDesk/Resources', import.meta.url))

function spawnDaemon(cmd, args, env) {
  const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env })
  let buf = ''
  let errBuf = ''
  let nextId = 1
  const pending = new Map()
  const events = []
  let readySettled = false
  let readyResolve
  let readyReject
  const ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej })
  proc.stderr.on('data', (chunk) => { errBuf += chunk.toString('utf8') })
  const exit = new Promise((resolve) =>
    proc.on('exit', (code, signal) => {
      if (!readySettled) {
        readySettled = true
        readyReject(new Error(`daemon exited before ready (code=${code}, signal=${signal}): ${errBuf.trim()}`))
      }
      resolve({ code, signal })
    })
  )

  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) {
        const msg = JSON.parse(line)
        if (msg.ready) {
          if (!readySettled) {
            readySettled = true
            readyResolve()
          }
        } else if (msg.event) events.push(msg)
        else if (pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.ok) resolve(msg.value)
          else reject(new Error(msg.error))
        }
      }
      nl = buf.indexOf('\n')
    }
  })

  const call = (req) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      proc.stdin.write(JSON.stringify({ id, req }) + '\n')
    })

  return { proc, ready, exit, call, events }
}

test('host.mjs daemon supports ping with timestamp, stays alive with pings, and auto-exits on ONECODE_HEARTBEAT_TIMEOUT_SEC idle', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'onecode-perf-hb-host-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const env = {
    ...process.env,
    HOME: home,
    DSH_HOME: home,
    CODEX_HOME: home,
    CLAUDE_CONFIG_DIR: home,
    ANTIGRAVITY_GEMINI_DIR: home,
    ONECODE_HEARTBEAT_TIMEOUT_SEC: '1'
  }
  const d = spawnDaemon(process.execPath, ['--no-warnings', hostWorker, '--daemon'], env)
  t.after(() => { try { d.proc.kill() } catch {} })
  await d.ready

  // Ping keeps daemon alive beyond 1s timeout
  for (let i = 0; i < 4; i++) {
    const pong = await d.call({ op: 'ping' })
    assert.equal(pong.ok, true)
    assert.equal(pong.pong, true)
    assert.equal(typeof pong.ts, 'number')
    await new Promise((r) => setTimeout(r, 320))
  }
  assert.equal(d.proc.exitCode, null)

  // Stop sending pings while keeping stdin open -> watchdog must self-exit cleanly
  const res = await Promise.race([
    d.exit,
    new Promise((_, rej) => setTimeout(() => rej(new Error('host.mjs did not self-exit on heartbeat timeout')), 3500))
  ])
  assert.equal(res.code, 0)
})

test('live.py daemon supports ping and auto-exits cleanly on ONECODE_HEARTBEAT_TIMEOUT_SEC idle', async (t) => {
  const env = {
    ...process.env,
    ONECODE_HEARTBEAT_TIMEOUT_SEC: '1'
  }
  const py = '/usr/bin/python3'
  const d = spawnDaemon(py, ['-u', liveWorker, '--daemon'], env)
  t.after(() => { try { d.proc.kill() } catch {} })
  await d.ready

  const pong = await d.call({ op: 'ping' })
  assert.equal(pong.ok, true)
  assert.equal(pong.pong, true)
  assert.equal(typeof pong.ts, 'number')

  // Keep stdin open and wait for idle timeout self-exit
  const res = await Promise.race([
    d.exit,
    new Promise((_, rej) => setTimeout(() => rej(new Error('live.py did not self-exit on heartbeat timeout')), 3500))
  ])
  assert.equal(res.code, 0)
})

test('host.mjs caches op=list within TTL, honors force=true, caches .zstd DSH history in LRU, and suppresses no-op subscribe pushes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'onecode-perf-cache-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const claudeDir = join(home, 'projects', 'demo')
  mkdirSync(claudeDir, { recursive: true })
  const claudeFile = join(claudeDir, 'c1.jsonl')
  writeFileSync(
    claudeFile,
    [
      { type: 'user', uuid: 'u1', cwd: '/repo', timestamp: '2026-12-31T08:00:00Z', message: { role: 'user', content: 'hello claude perf' } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-12-31T08:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] } }
    ].map((r) => JSON.stringify(r)).join('\n') + '\n'
  )

  const dshDir = join(home, 'sessions', 'repo', 'zstd-sess')
  mkdirSync(dshDir, { recursive: true })
  const zstdFile = join(dshDir, 'session.v4.jsonl.zstd')
  const writeZstd = (rows) => writeFileSync(zstdFile, zstdCompressSync(rows.map((r) => JSON.stringify(r) + '\n').join('')))
  const baseRows = [
    { type: 'session', id: 'zstd-sess', cwd: '/repo' },
    { type: 'request/header', data: { header: { config: { provider: 'p1', model: 'm1' } } } },
    { type: 'user/message', time: 1798440000000, data: { content: 'zstd prompt' } },
    {
      type: 'assistant/message',
      time: 1798440001000,
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: 'zstd reply' }] },
        usage: { inputTokens: 100000, outputTokens: 10000, cacheReadTokens: 0, cacheWriteTokens: 0 }
      }
    }
  ]
  writeZstd(baseRows)

  const env = {
    ...process.env,
    HOME: home,
    XDG_CACHE_HOME: join(home, 'cache'),
    HARNESSDESK_HOME: join(home, 'state'),
    DSH_HOME: home,
    CODEX_HOME: home,
    CLAUDE_CONFIG_DIR: home,
    ANTIGRAVITY_GEMINI_DIR: home
  }
  const d = spawnDaemon(process.execPath, ['--no-warnings', hostWorker, '--daemon'], env)
  t.after(() => { try { d.proc.kill() } catch {} })
  await d.ready

  // 1) Initial op=list discovers both sessions
  const list1 = await d.call({ op: 'list' })
  assert.equal(list1.sessions.length, 2)

  // Add a second Claude session right away -> default op=list serves short (<=2s) cached index (still 2), force=true discovers 3
  writeFileSync(
    join(claudeDir, 'c2.jsonl'),
    JSON.stringify({ type: 'user', uuid: 'u2', cwd: '/repo', timestamp: '2026-12-31T08:01:00Z', message: { role: 'user', content: 'second claude session' } }) + '\n'
  )
  const listCached = await d.call({ op: 'list' })
  assert.equal(listCached.sessions.length, 2)
  const listForced = await d.call({ op: 'list', force: true })
  assert.equal(listForced.sessions.length, 3)

  // Add a third Claude session and wait past the 1.5s LIST_INDEX_TTL_MS -> regular op=list refreshes automatically without force
  writeFileSync(
    join(claudeDir, 'c3.jsonl'),
    JSON.stringify({ type: 'user', uuid: 'u3', cwd: '/repo', timestamp: '2026-12-31T08:01:30Z', message: { role: 'user', content: 'third claude session' } }) + '\n'
  )
  await new Promise((r) => setTimeout(r, 1650))
  const listAfterTtl = await d.call({ op: 'list' })
  assert.equal(listAfterTtl.sessions.length, 4)

  // 2) .zstd DSH history hits LRU cache and invalidates cleanly on priceSave
  const h1 = await d.call({ op: 'history', agent: 'DeepSeek Harness', id: 'zstd-sess' })
  assert.equal(h1.metrics.tokens.unpriced, 1)
  const h2 = await d.call({ op: 'history', agent: 'DeepSeek Harness', id: 'zstd-sess' })
  assert.equal(h2.revision, h1.revision)
  assert.equal(h2.items.length, h1.items.length)

  await d.call({
    op: 'priceSave',
    provider: 'p1',
    model: 'm1',
    price: { currency: 'CNY', input: 10, output: 20, cacheRead: 0, cacheWrite: 0 }
  })
  const h3 = await d.call({ op: 'history', agent: 'DeepSeek Harness', id: 'zstd-sess' })
  assert.notEqual(h3.revision, h1.revision)
  assert.equal(h3.metrics.tokens.unpriced, undefined)
  assert.ok(Math.abs(h3.metrics.tokens.cost - 1.2) < 1e-12)

  // 3) subscribe suppresses no-op housekeeping appends, but pushes real new messages
  await d.call({ op: 'subscribe', agent: 'Claude Code', id: 'c1', limit: 300 })
  await new Promise((r) => setTimeout(r, 450))
  const beforeCount = d.events.filter((e) => e.event === 'history' && e.id === 'c1').length
  assert.equal(beforeCount, 1)

  // Append non-chat housekeeping record -> file grows, but visible history body is identical -> NO redundant push
  appendFileSync(claudeFile, JSON.stringify({ type: 'cost-state', timestamp: '2026-12-31T08:02:00Z' }) + '\n')
  await new Promise((r) => setTimeout(r, 500))
  const afterHousekeeping = d.events.filter((e) => e.event === 'history' && e.id === 'c1').length
  assert.equal(afterHousekeeping, 1)

  // Append actual assistant reply -> MUST push updated history
  appendFileSync(
    claudeFile,
    JSON.stringify({ type: 'assistant', uuid: 'a2', timestamp: '2026-12-31T08:02:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'real follow-up' }] } }) + '\n'
  )
  await new Promise((r) => setTimeout(r, 600))
  const afterReal = d.events.filter((e) => e.event === 'history' && e.id === 'c1')
  assert.equal(afterReal.length, 2)
  assert.equal(afterReal[1].data.items.at(-1).text, 'real follow-up')
})

test('live.py Antigravity _agy_get_trajectory_cached shields shared inflight task from creator cancel and invalidates cleanly', () => {
  const pyCode = `
import asyncio, sys
sys.path.insert(0, ${JSON.stringify(engineDir)})
import live

async def main():
    live._AGY_TRAJ_CACHE.clear()
    live._AGY_TRAJ_INFLIGHT.clear()
    live._AGY_TRAJ_GEN.clear()
    calls = 0
    async def fake_rpc(method, payload, timeout=6):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return {"trajectory": {"steps": [{"idx": calls}]}}

    # 1) 4 concurrent status polls should share 1 in-flight RPC
    res = await asyncio.gather(*[live._agy_get_trajectory_cached(fake_rpc, "cid-1") for _ in range(4)])
    assert calls == 1, f"expected 1 call, got {calls}"
    assert all(r["steps"][0]["idx"] == 1 for r in res)

    # Subsequent call within TTL hits memory cache
    r2 = await live._agy_get_trajectory_cached(fake_rpc, "cid-1")
    assert calls == 1, f"expected cache hit, got {calls}"
    assert r2["steps"][0]["idx"] == 1

    # 2) _agy_invalidate_traj_cache immediately clears cache so next poll refetches
    live._agy_invalidate_traj_cache("antigravity:cid-1")
    r3 = await live._agy_get_trajectory_cached(fake_rpc, "cid-1")
    assert calls == 2, f"expected refetch after invalidate, got {calls}"
    assert r3["steps"][0]["idx"] == 2

    # 3) Cancelling the creator waiter must NOT cancel the shared inflight RPC for concurrent followers
    gate = asyncio.Event()
    started = asyncio.Event()
    async def gated_rpc(method, payload, timeout=6):
        nonlocal calls
        calls += 1
        started.set()
        await gate.wait()
        return {"trajectory": {"steps": [{"idx": calls}]}}

    live._agy_invalidate_traj_cache("cid-2")
    creator = asyncio.create_task(live._agy_get_trajectory_cached(gated_rpc, "cid-2"))
    await started.wait()
    follower = asyncio.create_task(live._agy_get_trajectory_cached(gated_rpc, "cid-2"))
    await asyncio.sleep(0.01)
    creator.cancel()
    try:
        await creator
        assert False, "creator should have been cancelled"
    except asyncio.CancelledError:
        pass
    gate.set()
    f_res = await follower
    assert f_res["steps"][0]["idx"] == 3, f"expected follower to get shared result 3, got {f_res}"
    assert calls == 3, f"expected single shared rpc, got {calls}"

    # 4) Invalidation while an RPC is in-flight prevents stale pre-mutation write-back into cache
    gate2 = asyncio.Event()
    started2 = asyncio.Event()
    async def race_rpc(method, payload, timeout=6):
        nonlocal calls
        calls += 1
        cur = calls
        if cur == 4:
            started2.set()
            await gate2.wait()
        return {"trajectory": {"steps": [{"idx": cur}]}}

    live._agy_invalidate_traj_cache("cid-3")
    stale_waiter = asyncio.create_task(live._agy_get_trajectory_cached(race_rpc, "cid-3"))
    await started2.wait()
    # Mutation (e.g. answerQuestion) happens mid-flight
    live._agy_invalidate_traj_cache("cid-3")
    gate2.set()
    await stale_waiter
    assert "cid-3" not in live._AGY_TRAJ_CACHE, "stale pre-invalidation rpc must not repopulate cache"
    fresh = await live._agy_get_trajectory_cached(race_rpc, "cid-3")
    assert fresh["steps"][0]["idx"] == 5, f"expected fresh rpc 5, got {fresh}"
    print("OK")

asyncio.run(main())
`
  const out = execFileSync('/usr/bin/python3', ['-c', pyCode], { encoding: 'utf8' })
  assert.equal(out.trim(), 'OK')
})

test('orchestration.ts fastCmd pre-checks executable paths and only retries pre-launch path errors (never business JSON or timeouts)', async () => {
  const { buildRemoteFastAdminCmd, isRemoteRuntimeLaunchError } = await import('../desktop/src/main/orchestration.ts')

  const missingCmd = buildRemoteFastAdminCmd(
    { python: '/nonexistent/onecode-python', node: '', engine: '/nonexistent/orch.py' },
    'create',
    'remote-box'
  )
  assert.ok(missingCmd.includes('|| exit 127;'))
  let shellExitCode = 0
  try {
    execFileSync('/bin/sh', ['-c', missingCmd], { stdio: 'pipe' })
  } catch (e) {
    shellExitCode = e.status
  }
  assert.equal(shellExitCode, 127)

  // Should clear cache & fallback ONLY on pre-launch path errors
  assert.equal(isRemoteRuntimeLaunchError(Object.assign(new Error('退出码 127'), { exitCode: 127, timedOut: false })), true)
  assert.equal(isRemoteRuntimeLaunchError(Object.assign(new Error('退出码 126'), { exitCode: 126, timedOut: false })), true)
  assert.equal(
    isRemoteRuntimeLaunchError(Object.assign(new Error('sh: /opt/py: No such file or directory'), { exitCode: 1, timedOut: false })),
    true
  )

  // Must NEVER retry non-idempotent timeouts, business JSON errors, or Python tracebacks
  assert.equal(
    isRemoteRuntimeLaunchError(Object.assign(new Error('操作超时（90s）'), { timedOut: true, exitCode: 127 })),
    false
  )
  assert.equal(
    isRemoteRuntimeLaunchError(
      Object.assign(new Error('{"ok":false,"error":"No such file or directory"}'), {
        exitCode: 1,
        timedOut: false,
        stdout: '{"ok":false,"error":"No such file or directory"}\n'
      })
    ),
    false
  )
  assert.equal(
    isRemoteRuntimeLaunchError(
      Object.assign(new Error('Traceback (most recent call last):\nFileNotFoundError: No such file or directory'), {
        exitCode: 1,
        timedOut: false
      })
    ),
    false
  )
})

test('settings.ts writeSeq guard prevents in-flight flushAsync from overwriting newer flushNow state', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onecode-settings-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const { SettingsStore } = await import('../desktop/src/main/settings.ts')
  const store = new SettingsStore(dir)
  store.setDraft('session-a', 'stale-draft')

  const origWriteFile = fs.promises.writeFile
  let releaseStaleWrite
  let staleWriteEntered
  const enteredPromise = new Promise((r) => { staleWriteEntered = r })
  const gatePromise = new Promise((r) => { releaseStaleWrite = r })

  fs.promises.writeFile = async (...args) => {
    fs.promises.writeFile = origWriteFile
    await origWriteFile(...args)
    staleWriteEntered()
    await gatePromise
  }
  t.after(() => { fs.promises.writeFile = origWriteFile })

  // Start async flush with stale state, suspend right before rename
  const asyncFlushPromise = store.flushAsync()
  await enteredPromise

  // Interleave a synchronous flushNow with newer state
  store.setDraft('session-a', 'fresh-draft')
  store.flushNow()

  // Let stale async write resume -> must unlink stale tmp and NOT overwrite fresh-draft
  releaseStaleWrite()
  await asyncFlushPromise

  const saved = JSON.parse(readFileSync(join(dir, 'onecode-state.json'), 'utf8'))
  assert.equal(saved.drafts['session-a'], 'fresh-draft')
  const leftovers = readdirSync(dir).filter((f) => f.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})
