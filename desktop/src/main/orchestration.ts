import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { app } from 'electron'
import type { AgentTeam, TeamCreateInput, TeamUpdateConfigInput } from '@shared/types'
import type { SettingsStore } from './settings'

function resolveEngineDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'Engine')
  }
  return path.resolve(__dirname, '../../../Sources/HarnessDesk/Resources')
}

function findLocalPython(): string {
  const candidates = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return 'python3'
}

function sshBaseArgs(host: string): string[] {
  // Use short /tmp path so Unix socket stays well under macOS's 104-byte sun_path limit
  const sockDir = '/tmp/oc-ssh'
  try {
    fs.mkdirSync(sockDir, { mode: 0o700, recursive: true })
  } catch {}
  return [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${sockDir}/%C`,
    '-o', 'ControlPersist=300',
    '--',
    host
  ]
}

function runProcess(cmd: string, args: string[], stdinText: string, timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { proc.kill('SIGTERM') } catch {}
      reject(new Error(`操作超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)

    proc.stdout.on('data', (c: Buffer) => { out += c.toString('utf8') })
    proc.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
    proc.stdin.on('error', () => {})
    proc.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(e)
    })
    proc.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(out.trim() || err.trim() || `退出码 ${code}`))
      } else {
        resolve(out.trim())
      }
    })
    try {
      proc.stdin.write(stdinText)
      proc.stdin.end()
    } catch {}
  })
}

export class TeamManager {
  private syncedHostHashes = new Map<string, string>()

  constructor(private settings: SettingsStore) {}

  private computeLocalEngineBundle(): { hash: string; bundle: Record<string, string> } {
    const engineDir = resolveEngineDir()
    const files = ['orch.py', 'live.py', 'host.mjs', 'claude_meter.py', 'rthprice.py']
    const bundle: Record<string, string> = {}
    const hasher = crypto.createHash('sha256')
    for (const name of files) {
      const p = path.join(engineDir, name)
      hasher.update(name + '\0')
      if (fs.existsSync(p)) {
        const content = fs.readFileSync(p, 'utf8')
        bundle[name] = content
        hasher.update(content)
      } else {
        hasher.update('<missing>')
      }
    }
    return { hash: hasher.digest('hex').slice(0, 16), bundle }
  }

  private async ensureRemoteEngine(host: string): Promise<string> {
    if (host === 'local') return path.join(resolveEngineDir(), 'orch.py')
    const { hash, bundle } = this.computeLocalEngineBundle()
    if (this.syncedHostHashes.get(host) !== hash) {
      if (Object.keys(bundle).length === 0 || Object.values(bundle).some((v) => !v)) {
        throw new Error('本地引擎文件为空，拒绝覆盖远端引擎')
      }
      const script =
        'python3 -c "import json,os,sys; ' +
        'cands=[os.path.expanduser(\'~/.onecode/engine\'),os.path.expanduser(\'~/.local/share/onecode/engine\'),f\'/tmp/onecode-{os.getuid()}/engine\']; ' +
        'd=None\n' +
        'for c in cands:\n' +
        '  try:\n' +
        '    os.makedirs(c,exist_ok=True); d=c; break\n' +
        '  except OSError: continue\n' +
        'if not d: raise RuntimeError(\'no writable engine dir\')\n' +
        'b=json.load(sys.stdin)\n' +
        'if not isinstance(b,dict) or not b or any(not isinstance(v,str) or not v for v in b.values()):\n' +
        '  raise RuntimeError(\'empty engine bundle\')\n' +
        'pairs=[]\n' +
        'try:\n' +
        '  for k,v in b.items():\n' +
        '    tmp=os.path.join(d,f\'.{k}.tmp.{os.getpid()}\')\n' +
        '    with open(tmp,\'w\',encoding=\'utf-8\') as f: f.write(v)\n' +
        '    pairs.append((tmp,os.path.join(d,k)))\n' +
        '  for tmp,dst in pairs:\n' +
        '    os.replace(tmp,dst)\n' +
        'except Exception:\n' +
        '  for tmp,_ in pairs:\n' +
        '    try:\n' +
        '      if os.path.exists(tmp): os.unlink(tmp)\n' +
        '    except OSError: pass\n' +
        '  raise\n' +
        'print(d)"'
      await runProcess('/usr/bin/ssh', [...sshBaseArgs(host), script], JSON.stringify(bundle), 25_000)
      this.syncedHostHashes.set(host, hash)
    }
    return 'orch.py'
  }

  private async callHostAdmin<T>(
    host: string,
    op: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 90_000,
    allowSoftError = false
  ): Promise<T> {
    const body = JSON.stringify(payload)
    let raw: string
    if (host === 'local') {
      const orchPath = path.join(resolveEngineDir(), 'orch.py')
      raw = await runProcess(
        findLocalPython(),
        [orchPath, '--admin', op, '--host-label', 'local'],
        body,
        timeoutMs
      )
    } else {
      await this.ensureRemoteEngine(host)
      const remoteCmd =
        `p=""; ` +
        `for cand in "$HOME/workspace/cc_workspace/harnessdesk-mobile/venv/bin/python" "/data/$(whoami)/workspace/cc_workspace/harnessdesk-mobile/venv/bin/python" "$(command -v python3.12 || true)" "$(command -v python3.11 || true)" "$(command -v python3.10 || true)" "$(command -v python3.9 || true)" "$(command -v python3 || true)"; do ` +
        `if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" -c "import aiohttp" 2>/dev/null; then p="$cand"; break; fi; done; ` +
        `[ -n "$p" ] || p="$(command -v python3.12 || command -v python3.11 || command -v python3.10 || command -v python3.9 || command -v python3)"; ` +
        `if [ -z "\${ONECODE_NODE_BIN:-}" ]; then ` +
        `  for nc in "$(command -v node || true)" "$HOME"/.nvm/versions/node/v*/bin/node "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do ` +
        `    if [ -n "$nc" ] && [ -x "$nc" ] && "$nc" --no-warnings -e "require('node:sqlite')" 2>/dev/null; then export ONECODE_NODE_BIN="$nc"; break; fi; ` +
        `  done; ` +
        `fi; ` +
        `eng=""; for d in "$HOME/.onecode/engine" "$HOME/.local/share/onecode/engine" "/tmp/onecode-$(id -u)/engine"; do [ -f "$d/orch.py" ] && { eng="$d/orch.py"; break; }; done; ` +
        `exec "$p" "$eng" --admin ${op} --host-label ${JSON.stringify(host)}`
      raw = await runProcess('/usr/bin/ssh', [...sshBaseArgs(host), remoteCmd], body, timeoutMs)
    }
    const line = raw.split('\n').reverse().find((l) => l.trim().startsWith('{')) || raw
    const parsed = JSON.parse(line) as T & { ok?: boolean; error?: string }
    if (parsed && parsed.ok === false && parsed.error && !allowSoftError) {
      throw new Error(parsed.error)
    }
    return parsed
  }

  async syncWebhooksToHost(host: string): Promise<void> {
    const webhooks = this.settings.getSettings().notifyWebhooks || []
    try {
      await this.callHostAdmin(host, 'webhooks', { webhooks }, 15_000)
    } catch {}
  }

  async listAllTeams(hosts: string[]): Promise<AgentTeam[]> {
    const results = await Promise.all(
      hosts.map(async (host) => {
        try {
          const res = await this.callHostAdmin<{ ok: boolean; teams: AgentTeam[] }>(host, 'list', {}, 15_000)
          return (res.teams || []).map((t) => ({ ...t, host }))
        } catch {
          return [] as AgentTeam[]
        }
      })
    )
    return results.flat().sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async createTeam(input: TeamCreateInput): Promise<AgentTeam> {
    await this.syncWebhooksToHost(input.host)
    return this.callHostAdmin<AgentTeam>(input.host, 'create', input as unknown as Record<string, unknown>, 180_000)
  }

  async addMember(
    host: string,
    teamId: string,
    parentKey: string | null,
    member: { alias: string; role?: string; agent: string; project?: string; sessionId?: string; options?: Record<string, string> }
  ): Promise<AgentTeam> {
    return this.callHostAdmin<AgentTeam>(host, 'addMember', { teamId, parentKey, member }, 120_000)
  }

  async updateMember(host: string, teamId: string, sessionKey: string, role: string): Promise<AgentTeam> {
    return this.callHostAdmin<AgentTeam>(host, 'updateMember', { teamId, sessionKey, role }, 20_000)
  }

  async updateConfig(input: TeamUpdateConfigInput): Promise<AgentTeam> {
    const payload: Record<string, unknown> = { teamId: input.teamId }
    if (input.allowedAgents !== undefined) payload.allowedAgents = input.allowedAgents
    if (input.workerModelDefaults !== undefined) payload.workerModelDefaults = input.workerModelDefaults
    if (input.unlimitedNodes !== undefined) payload.unlimitedNodes = input.unlimitedNodes
    if (input.maxNodes !== undefined) payload.maxNodes = input.maxNodes
    if (input.maxDepth !== undefined) payload.maxDepth = input.maxDepth
    return this.callHostAdmin<AgentTeam>(input.host, 'updateConfig', payload, 20_000)
  }

  async removeMember(host: string, teamId: string, sessionKey: string): Promise<AgentTeam> {
    return this.callHostAdmin<AgentTeam>(host, 'removeMember', { teamId, sessionKey }, 20_000)
  }

  async pauseTeam(host: string, teamId: string): Promise<{ team: AgentTeam; interrupted: string[] }> {
    return this.callHostAdmin<{ team: AgentTeam; interrupted: string[] }>(host, 'pause', { teamId }, 30_000)
  }

  async resumeTeam(host: string, teamId: string): Promise<AgentTeam> {
    return this.callHostAdmin<AgentTeam>(host, 'resume', { teamId }, 20_000)
  }

  async extendTurns(
    host: string,
    teamId: string,
    deltaOrOpts: number | { delta?: number; unlimitedTurns?: boolean } = 20
  ): Promise<AgentTeam> {
    const opts = typeof deltaOrOpts === 'number' ? { delta: deltaOrOpts } : deltaOrOpts || {}
    const payload: Record<string, unknown> = { teamId }
    if (opts.unlimitedTurns) {
      payload.unlimitedTurns = true
    } else {
      payload.delta = opts.delta ?? 20
    }
    return this.callHostAdmin<AgentTeam>(host, 'extend', payload, 20_000)
  }

  async extendNodes(host: string, teamId: string, delta = 8): Promise<AgentTeam> {
    return this.callHostAdmin<AgentTeam>(host, 'extendNodes', { teamId, delta }, 20_000)
  }

  async renameTeam(host: string, teamId: string, title: string): Promise<AgentTeam> {
    return this.callHostAdmin<AgentTeam>(host, 'rename', { teamId, title }, 20_000)
  }

  async deleteTeam(host: string, teamId: string): Promise<boolean> {
    await this.callHostAdmin(host, 'delete', { teamId }, 20_000)
    return true
  }

  async reloadHost(
    host: string,
    force = false
  ): Promise<{
    ok: boolean
    reloaded?: boolean
    upgradePending?: boolean
    error?: string
    message?: string
    port?: number
    codeHash?: string
    bootId?: string
  }> {
    const res = await this.callHostAdmin<{
      ok: boolean
      reloaded?: boolean
      upgradePending?: boolean
      error?: string
      message?: string
      port?: number
      codeHash?: string
      bootId?: string
    }>(host, 'reload', { force }, 35_000, true)
    if (res && res.ok === false && res.error && !(res.error === 'v1_daemon_busy' && res.upgradePending)) {
      throw new Error(res.error)
    }
    return res
  }
}
