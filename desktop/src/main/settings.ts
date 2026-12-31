import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { app } from 'electron'
import type { AppSettings, Session } from '@shared/types'

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
  maximized?: boolean
}

interface StoredState {
  settings: AppSettings
  drafts: Record<string, string>
  cachedSessions: Session[]
  windowBounds?: WindowBounds
}

const DEFAULT_SETTINGS: AppSettings = {
  hosts: ['local'],
  appearance: 'system',
  readingSize: 13.5,
  wideReading: false,
  notifyReplies: true,
  notifyQuestions: true,
  notifyPreview: true,
  notifySound: true,
  notifyWebhooks: [],
  dockBadge: true,
  pins: [],
  hidden: [],
  unread: [],
  archived: [],
  unarchived: [],
  sidebarMode: 'recent',
  browseOrder: '机器|项目',
  rightPaneWidth: 500,
  newDraft: { host: 'local', agent: 'DeepSeek Harness', project: '', message: '' }
}

/** One-time import from the existing Swift macOS app preferences (`dev.harnessdesk.mac`) for zero-friction migration. */
function importLegacyMacDefaults(): Partial<StoredState> {
  if (process.platform !== 'darwin') return {}
  try {
    const py = [
      'import json, os, plistlib',
      'p = os.path.expanduser("~/Library/Preferences/dev.harnessdesk.mac.plist")',
      'd = plistlib.load(open(p, "rb")) if os.path.exists(p) else {}',
      'pins = []',
      'raw_pins = d.get("sidebar.pins")',
      'if isinstance(raw_pins, (bytes, bytearray)):',
      '  try: pins = json.loads(raw_pins.decode("utf-8"))',
      '  except Exception: pass',
      'out = {',
      '  "hosts": d.get("hosts") or ["local"],',
      '  "appearance": d.get("appearance") or "system",',
      '  "readingSize": d.get("reading.size") or 13.5,',
      '  "wideReading": bool(d.get("reading.wide")),',
      '  "pins": pins,',
      '  "drafts": d.get("composer.drafts") if isinstance(d.get("composer.drafts"), dict) else {}',
      '}',
      'print(json.dumps(out, ensure_ascii=False))'
    ].join('\n')
    const raw = execFileSync('/usr/bin/python3', ['-c', py], {
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const obj = JSON.parse(raw.toString('utf8')) as {
      hosts?: string[]
      appearance?: string
      readingSize?: number
      wideReading?: boolean
      pins?: string[]
      drafts?: Record<string, string>
    }
    const hosts = Array.isArray(obj.hosts) ? obj.hosts.filter((h): h is string => typeof h === 'string') : ['local']
    if (!hosts.includes('local')) hosts.unshift('local')
    const appearance = obj.appearance === 'dark' || obj.appearance === 'light' ? obj.appearance : 'system'
    return {
      settings: {
        ...DEFAULT_SETTINGS,
        hosts,
        appearance,
        readingSize: typeof obj.readingSize === 'number' ? obj.readingSize : 13.5,
        wideReading: Boolean(obj.wideReading),
        pins: Array.isArray(obj.pins) ? obj.pins : []
      },
      drafts: obj.drafts || {}
    }
  } catch {
    return {}
  }
}

function computeSessionsFingerprint(sessions: Session[]): string {
  const parts: string[] = [String(sessions.length)]
  for (const s of sessions) {
    parts.push(`${s.host}\u001f${s.agent}\u001f${s.id}\u001f${s.updated}\u001f${s.title}\u001f${s.archived === true ? 1 : 0}`)
  }
  return parts.join('\n')
}

export class SettingsStore {
  private filePath: string
  private state: StoredState
  private flushTimer: NodeJS.Timeout | null = null
  private lastSessionsFingerprint = ''
  private writeInFlight = false
  private writePending = false
  private writeSeq = 0

  constructor(customDir?: string) {
    const dir = customDir ?? app.getPath('userData')
    fs.mkdirSync(dir, { recursive: true })
    this.filePath = path.join(dir, 'onecode-state.json')
    this.state = this.load()
    this.lastSessionsFingerprint = computeSessionsFingerprint(this.state.cachedSessions)
  }

  private load(): StoredState {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredState>
        const rawSettings = parsed.settings || ({} as Partial<AppSettings>)
        return {
          settings: {
            ...DEFAULT_SETTINGS,
            ...rawSettings,
            archived: Array.isArray(rawSettings.archived) ? rawSettings.archived : [],
            unarchived: Array.isArray(rawSettings.unarchived) ? rawSettings.unarchived : [],
            newDraft: { ...DEFAULT_SETTINGS.newDraft, ...(rawSettings.newDraft || {}) }
          },
          drafts: parsed.drafts || {},
          cachedSessions: Array.isArray(parsed.cachedSessions) ? parsed.cachedSessions : [],
          windowBounds: parsed.windowBounds
        }
      }
    } catch {}
    const legacy = importLegacyMacDefaults()
    const fresh: StoredState = {
      settings: legacy.settings ? { ...DEFAULT_SETTINGS, ...legacy.settings } : { ...DEFAULT_SETTINGS },
      drafts: legacy.drafts || {},
      cachedSessions: []
    }
    this.state = fresh
    this.flushNow()
    return fresh
  }

  getSettings(): AppSettings {
    return this.state.settings
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.state.settings = {
      ...this.state.settings,
      ...patch,
      newDraft: patch.newDraft
        ? { ...this.state.settings.newDraft, ...patch.newDraft }
        : this.state.settings.newDraft
    }
    this.scheduleFlush()
    return this.state.settings
  }

  getDrafts(): Record<string, string> {
    return this.state.drafts
  }

  setDraft(key: string, text: string): void {
    const clean = text.trim()
    if (!clean) {
      delete this.state.drafts[key]
    } else {
      this.state.drafts[key] = text
      const keys = Object.keys(this.state.drafts)
      if (keys.length > 200) {
        for (const k of keys.slice(0, keys.length - 200)) delete this.state.drafts[k]
      }
    }
    this.scheduleFlush()
  }

  getCachedSessions(): Session[] {
    return this.state.cachedSessions
  }

  setCachedSessions(sessions: Session[]): void {
    const next = sessions.slice(0, 600)
    const fp = computeSessionsFingerprint(next)
    if (fp === this.lastSessionsFingerprint) return
    this.lastSessionsFingerprint = fp
    this.state.cachedSessions = next
    this.scheduleFlush()
  }

  getWindowBounds(): WindowBounds | undefined {
    return this.state.windowBounds
  }

  setWindowBounds(bounds: WindowBounds, immediate = false): void {
    this.state.windowBounds = bounds
    if (immediate) this.flushNow()
    else this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushAsync()
    }, 350)
  }

  private async flushAsync(): Promise<void> {
    if (this.writeInFlight) {
      this.writePending = true
      return
    }
    this.writeInFlight = true
    try {
      do {
        this.writePending = false
        const seq = ++this.writeSeq
        const payload = JSON.stringify(this.state, null, 2)
        const tmp = `${this.filePath}.${process.pid}.${seq}.tmp`
        try {
          await fs.promises.writeFile(tmp, payload, { mode: 0o600 })
          if (this.writeSeq !== seq) {
            try {
              await fs.promises.unlink(tmp)
            } catch {}
            continue
          }
          await fs.promises.rename(tmp, this.filePath)
        } catch {
          try {
            await fs.promises.unlink(tmp)
          } catch {}
        }
      } while (this.writePending)
    } finally {
      this.writeInFlight = false
    }
  }

  flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.writePending = false
    const seq = ++this.writeSeq
    const tmp = `${this.filePath}.${process.pid}.${seq}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, this.filePath)
    } catch {
      try {
        fs.unlinkSync(tmp)
      } catch {}
    }
  }
}
