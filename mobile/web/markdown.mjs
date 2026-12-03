// Block-level Markdown for the phone and Android transcript. Mirrors the Swift
// renderer in Sources/HarnessDesk/ConversationBrowser.swift so both clients show
// the same lists, tables, quotes and code.
const INDENT = line => { let n = 0; for (const c of line) { if (c === ' ') n += 1; else if (c === '\t') n += 4; else break } return n }
const BLANK = line => !line.trim()
const dropIndent = (line, count) => {
  let removed = 0, i = 0
  while (i < line.length && removed < count && (line[i] === ' ' || line[i] === '\t')) { removed += line[i] === '\t' ? 4 : 1; i++ }
  return line.slice(i)
}
function fence(line) {
  const t = line.trim(), c = t[0]
  if (c !== '`' && c !== '~') return null
  let run = 0
  while (t[run] === c) run++
  if (run < 3) return null
  const info = t.slice(run).trim()
  if (c === '`' && info.includes('`')) return null
  return {char: c, run, info: info.split(/\s+/)[0] || ''}
}
function heading(line) {
  const m = /^(#{1,6})(\s+(.*))?$/.exec(dropIndent(line, 3))
  if (!m) return null
  return {level: m[1].length, text: (m[3] || '').replace(/\s*#+\s*$/, '').trim()}
}
const isRule = line => INDENT(line) < 4 && /^([-*_])\s*(?:\1\s*){2,}$/.test(line.trim())
function parseCodeComment(line) {
  const t = line.trim()
  if (!t.startsWith('::code-comment{') || !t.endsWith('}')) return null
  const inner = t.slice('::code-comment{'.length, -1)
  const f = {}
  const rx = /(\w+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+))/g
  for (const m of inner.matchAll(rx)) f[m[1]] = (m[2] ?? m[3] ?? m[4] ?? '').replace(/\\"/g, '"').replace(/\\n/g, '\n')
  if (!f.title || !f.file) return null
  const start = Number(f.start) || 0, end = Math.max(start, Number(f.end) || start)
  const p = f.priority != null && f.priority !== '' ? Number(f.priority) : null
  const sev = p != null && p >= 0 && p <= 3 ? 'P' + p : (/^\[(P[0-3])\]/.exec(f.title)?.[1] || null)
  const cleanTitle = sev && f.title.startsWith('[' + sev + ']') ? f.title.slice(sev.length + 2).trim() : f.title
  const parts = f.file.split('/').filter(Boolean)
  const loc = (parts.length > 3 ? '…/' + parts.slice(-3).join('/') : f.file) + (start ? (end > start ? `:${start}-${end}` : `:${start}`) : '')
  return {title: f.title, cleanTitle, body: f.body || '', file: f.file, start, end, sev, loc}
}
function listMarker(line) {
  const lead = INDENT(line), t = dropIndent(line, lead)
  let m = /^([-*+])(\s+)(.*)$/.exec(t)
  if (m) return {lead, width: 1 + Math.min(4, m[2].length), ordered: false, start: 0, text: m[3]}
  if (/^[-*+]$/.test(t)) return {lead, width: 2, ordered: false, start: 0, text: ''}
  m = /^(\d{1,9})([.)])(\s+)(.*)$/.exec(t)
  if (m) return {lead, width: m[1].length + 1 + Math.min(4, m[3].length), ordered: true, start: Number(m[1]), text: m[4]}
  return null
}
export function cells(line) {
  let value = line.trim()
  if (value.startsWith('|')) value = value.slice(1)
  if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1)
  const out = []
  let current = '', escaped = false, code = false
  for (const c of value) {
    if (escaped) { current += c; escaped = false; continue }
    if (c === '\\') { escaped = true; current += c; continue }
    if (c === '`') code = !code
    if (c === '|' && !code) { out.push(current); current = ''; continue }
    current += c
  }
  out.push(current)
  return out.map(x => x.trim().replace(/\\\|/g, '|'))
}
function separator(line) {
  if (!line.includes('-')) return null
  const parts = cells(line)
  if (!parts.length || !parts.every(p => /^:?-{1,}:?$/.test(p))) return null
  return parts.map(p => p.startsWith(':') && p.endsWith(':') ? 'center' : p.endsWith(':') ? 'right' : 'left')
}
const startsBlock = line => !!(fence(line) || heading(line) || dropIndent(line, 3).startsWith('>') || listMarker(line) || isRule(line))

export function parse(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (BLANK(line)) { i++; continue }
    const open = fence(line)
    if (open) {
      const base = INDENT(line), body = []
      i++
      while (i < lines.length) {
        const close = fence(lines[i])
        if (close && close.char === open.char && close.run >= open.run && !close.info) { i++; break }
        body.push(dropIndent(lines[i], base)); i++
      }
      out.push({type: 'code', language: open.info, text: body.join('\n')})
      continue
    }
    const head = heading(line)
    if (head) { out.push({type: 'heading', level: head.level, text: head.text}); i++; continue }
    if (isRule(line)) { out.push({type: 'rule'}); i++; continue }
    if (dropIndent(line, 3).startsWith('>')) {
      const inner = []
      while (i < lines.length && !BLANK(lines[i])) {
        const t = dropIndent(lines[i], 3)
        if (t.startsWith('>')) inner.push(t.slice(1).replace(/^ /, ''))
        else if (!startsBlock(lines[i])) inner.push(lines[i])
        else break
        i++
      }
      out.push({type: 'quote', blocks: parse(inner.join('\n'))})
      continue
    }
    const first = listMarker(line)
    if (first) {
      const items = []
      let marker
      while (i < lines.length && (marker = listMarker(lines[i])) && marker.lead <= first.lead + 1 && marker.ordered === first.ordered) {
        const contentIndent = marker.lead + marker.width
        const body = [marker.text]
        i++
        while (i < lines.length) {
          const next = lines[i]
          if (BLANK(next)) {
            let j = i + 1
            while (j < lines.length && BLANK(lines[j])) j++
            if (j < lines.length && INDENT(lines[j]) >= contentIndent) { body.push(''); i++; continue }
            break
          }
          if (INDENT(next) >= contentIndent) { body.push(dropIndent(next, contentIndent)); i++; continue }
          const nested = listMarker(next)
          if (nested && nested.lead > marker.lead) { body.push(dropIndent(next, Math.min(nested.lead, contentIndent))); i++; continue }
          if (startsBlock(next)) break
          body.push(next.trim()); i++
        }
        let checked = null
        const box = /^\[([ xX])\]\s*(.*)$/.exec(body[0] || '')
        if (box) { checked = box[1].toLowerCase() === 'x'; body[0] = box[2] }
        items.push({checked, blocks: parse(body.join('\n'))})
        let j = i
        while (j < lines.length && BLANK(lines[j])) j++
        const after = j > i && j < lines.length ? listMarker(lines[j]) : null
        if (after && after.lead <= first.lead + 1 && after.ordered === first.ordered) i = j
      }
      out.push({type: 'list', ordered: first.ordered, start: first.start, items})
      continue
    }
    const aligns = i + 1 < lines.length && line.includes('|') ? separator(lines[i + 1]) : null
    if (aligns) {
      const header = cells(line)
      if (header.length === aligns.length || (header.length > 1 && Math.abs(header.length - aligns.length) <= 1)) {
        const width = Math.max(header.length, aligns.length)
        const pad = row => [...row, ...Array(Math.max(0, width - row.length)).fill('')].slice(0, width)
        const rows = []
        i += 2
        while (i < lines.length && !BLANK(lines[i]) && lines[i].includes('|')) { rows.push(pad(cells(lines[i]))); i++ }
        out.push({type: 'table', header: pad(header), alignments: pad(aligns).map(a => a || 'left'), rows})
        continue
      }
    }
    if (line.trim().startsWith('::code-comment{')) {
      const first = parseCodeComment(line)
      if (first) {
        const group = [first]; i++
        while (i < lines.length) {
          let j = i
          while (j < lines.length && BLANK(lines[j])) j++
          const next = j < lines.length ? parseCodeComment(lines[j]) : null
          if (next) { group.push(next); i = j + 1 } else break
        }
        out.push({type: 'codeComments', comments: group}); continue
      }
    }
    const images = [...line.trim().matchAll(/!\[([^\]]*)\]\(<?([^)\s>]+)>?\)/g)]
    if (images.length && !line.trim().replace(/!\[([^\]]*)\]\(<?([^)\s>]+)>?\)/g, '').trim()) {
      for (const m of images) out.push({type: 'image', alt: m[1], source: m[2]})
      i++; continue
    }
    const para = [line.trim()]
    i++
    while (i < lines.length && !BLANK(lines[i]) && !startsBlock(lines[i])) {
      if (lines[i].includes('|') && i + 1 < lines.length && separator(lines[i + 1])) break
      para.push(lines[i].trim()); i++
    }
    out.push({type: 'paragraph', text: para.join('\n')})
  }
  return out
}

/// Inline spans: code, bold, italic, links, autolinks. Returns DOM nodes.
/// `make(tag, text)` builds elements; `doc` supplies text nodes (both default to `document`).
export function inline(source, make, doc = globalThis.document) {
  const value = String(source)
  const node = make || ((tag, value) => {
    const el = doc.createElement(tag)
    if (value != null) el.textContent = value
    return el
  })
  const out = []
  const plain = value => ({textContent: value == null ? '' : String(value)})
  const span = chunk => (make && !doc?.createTextNode ? plain(chunk) : doc.createTextNode(chunk))
  const pattern = /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|(?<![*\w])\*([^*\n]+)\*(?!\*)|(?<!\w)_([^_\n]+)_(?!\w)|!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>"'，。）】]+)/g
  let last = 0
  for (const m of value.matchAll(pattern)) {
    if (m.index > last) out.push(span(value.slice(last, m.index)))
    last = m.index + m[0].length
    if (m[2] !== undefined) {
      const text = m[2].trim()
      if (/^https?:\/\/\S+$/i.test(text) && doc) {
        const code = node('code'), a = node('a', text)
        a.href = text; a.target = '_blank'; a.rel = 'noopener noreferrer'
        if (code.append) code.append(a); else code.textContent = text
        out.push(code)
      } else out.push(node('code', text))
    }
    else if (m[3] !== undefined || m[4] !== undefined || m[5] !== undefined || m[6] !== undefined) {
      // Emphasis may contain code or links ("**`0.75`**"): render its inside as inline Markdown too.
      const tag = m[3] !== undefined || m[4] !== undefined ? 'strong' : 'em'
      const el = node(tag)
      const inner = inline(m[3] ?? m[4] ?? m[5] ?? m[6], make, doc)
      if (el.append) el.append(...inner)
      else el.textContent = inner.map(n => n.textContent || '').join('')
      out.push(el)
    }
    else if (m[8] !== undefined) {
      const safe = /^https?:\/\//i.test(m[8])
      const label = (m[7] || m[8]).replace(/ {2,}/g, ' ')
      const el = node(safe ? 'a' : 'span', label)
      if (safe) { el.href = m[8]; el.target = '_blank'; el.rel = 'noopener noreferrer' }
      else { el.className = 'fileChip'; el.title = m[8] }
      out.push(el)
    } else if (m[9] !== undefined) {
      const el = node('a', m[9]); el.href = m[9]; el.target = '_blank'; el.rel = 'noopener noreferrer'
      out.push(el)
    }
  }
  if (last < value.length) out.push(span(value.slice(last)))
  return out
}

/// Markdown reduced to plain text, for the copy-as-text action.
export function plainText(text) {
  const strip = value => inline(value, (tag, v) => ({textContent: v == null ? '' : String(v)})).map(n => n.textContent || '').join('')
  const render = (blocks, depth) => blocks.flatMap(block => {
    switch (block.type) {
      case 'heading': case 'paragraph': return [strip(block.text)]
      case 'code': return [block.text]
      case 'rule': return []
      case 'image': return ['[' + (block.alt || '图片') + '] ' + block.source]
      case 'quote': return render(block.blocks, depth).map(l => '  ' + l)
      case 'table': return [block.header, ...block.rows].map(row => row.map(strip).join('\t'))
      case 'list': return block.items.flatMap((item, n) => {
        const lines = render(item.blocks, depth + 1)
        const mark = block.ordered ? (block.start + n) + '. ' : '• '
        const pad = '  '.repeat(depth)
        return lines.map((l, k) => k === 0 ? pad + mark + l : pad + '   ' + l)
      })
      default: return []
    }
  })
  return render(parse(text), 0).join('\n')
}

/// Renders Markdown into `parent`. `options.codeBlock(language, text)` may supply a
/// richer code element; `options.doc` replaces `document` (for tests).
export function render(parent, text, options = {}) {
  const doc = options.doc || parent.ownerDocument || globalThis.document
  const el = (tag, value, cls) => {
    const e = doc.createElement(tag)
    if (value != null) e.textContent = value
    if (cls) e.className = cls
    return e
  }
  const spans = value => inline(value, (tag, v) => el(tag, v), doc)
  const code = options.codeBlock || ((language, value) => {
    const pre = el('pre', value); pre.dataset.language = language || ''; return pre
  })
  function blocks(target, list) {
    for (const block of list) {
      if (block.type === 'heading') {
        const h = el('h' + Math.min(5, block.level + 1)); h.append(...spans(block.text)); target.append(h)
      } else if (block.type === 'paragraph') {
        const p = el('p'); p.append(...spans(block.text)); target.append(p)
      } else if (block.type === 'code') {
        target.append(code(block.language, block.text))
      } else if (block.type === 'image') {
        const ref = el('span', block.alt || block.source.split('/').pop() || '图片', 'imageRef')
        ref.title = block.source; target.append(ref)
      } else if (block.type === 'rule') {
        target.append(el('hr'))
      } else if (block.type === 'quote') {
        const q = el('blockquote'); blocks(q, block.blocks); target.append(q)
      } else if (block.type === 'table') {
        const wide = block.header.length >= 5
        const wrap = el('div', null, wide ? 'tablewrap wide' : 'tablewrap'), table = el('table'), thead = el('thead'), head = el('tr'), body = el('tbody')
        const allRows = [block.header, ...block.rows]
        const numRx = /^[-+−~≈]?[\d.,]+\s*(?:%|ms|s|x|×|GB|MB|KB|K|M|B|tok\/s)?(?:\s*(?:→|->)\s*[-+−~≈]?[\d.,]+\s*(?:%|ms|s|x|×|GB|MB|KB|K|M|B|tok\/s)?)?(?:\s*\([+-−]?[\d.]+%?\))?$/
        const isNumCol = block.header.map((_, i) => {
          const vals = block.rows.map(r => String(r[i] || '').replace(/\*\*|`/g, '').trim()).filter(v => v && v !== '-' && v !== '—')
          return vals.length > 0 && vals.every(v => numRx.test(v))
        })
        const widthOf = s => [...String(s || '').replace(/\*\*|`/g, '').trim()].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x2E80 ? 2 : 1), 0)
        const compact = block.header.map((_, i) => !wide && Math.max(...allRows.map(r => widthOf(r[i]))) <= 12)
        const gradeOf = s => {
          const t = String(s || '').replace(/\*\*/g, '').trim()
          if (['低','较低','小','否','✅','通过','正常','推荐'].includes(t)) return 'ok'
          if (['中','中等','一般','待定'].includes(t)) return 'warn'
          if (['高','较高','大','❌','失败','阻塞','Blocking'].includes(t)) return 'err'
          return null
        }
        const deltaOf = s => {
          const t = String(s || '').replace(/\*\*/g, '').trim()
          if (/^快\s*[\d.]+\s*%/.test(t)) return 'ok'
          if (/^慢\s*[\d.]+\s*%/.test(t)) return 'err'
          return null
        }
        block.header.forEach((cell, i) => {
          const th = el('th', null, [compact[i] ? 'compact' : '', isNumCol[i] ? 'num' : ''].filter(Boolean).join(' ') || undefined)
          th.style.textAlign = isNumCol[i] ? 'right' : block.alignments[i]; th.append(...spans(cell)); head.append(th)
        })
        thead.append(head)
        for (const row of block.rows) {
          const tr = el('tr')
          row.forEach((cell, i) => {
            const td = el('td', null, [compact[i] ? 'compact' : '', isNumCol[i] ? 'num' : ''].filter(Boolean).join(' ') || undefined)
            td.style.textAlign = isNumCol[i] ? 'right' : block.alignments[i]
            const grade = gradeOf(cell), delta = !grade ? deltaOf(cell) : null
            if (grade) td.append(el('span', String(cell).replace(/\*\*/g, '').trim(), 'grade grade-' + grade))
            else if (delta) td.append(el('span', String(cell).replace(/\*\*/g, '').trim(), 'delta-' + delta))
            else {
              const parts = String(cell || '').split(/<br\s*\/?>/i)
              parts.forEach((part, idx) => {
                if (idx > 0 && doc) td.append(doc.createElement('br'))
                td.append(...spans(part))
              })
            }
            tr.append(td)
          })
          body.append(tr)
        }
        table.append(thead, body); wrap.append(table); target.append(wrap)
      } else if (block.type === 'codeComments') {
        const card = el('div', null, 'cc-card')
        card.append(el('div', `${block.comments.length} 条代码评论`, 'cc-head'))
        for (const c of block.comments) {
          const det = el('details', null, 'cc-item')
          const sum = el('summary', null, 'cc-row')
          if (c.sev) sum.append(el('span', c.sev, 'cc-sev cc-' + c.sev.toLowerCase()))
          sum.append(el('span', c.cleanTitle, 'cc-title'))
          sum.append(el('span', c.loc, 'cc-loc'))
          det.append(sum)
          if (c.body) det.append(el('div', c.body, 'cc-body'))
          card.append(det)
        }
        target.append(card)
      } else if (block.type === 'list') {
        const list = el(block.ordered ? 'ol' : 'ul')
        if (block.ordered && block.start !== 1) list.start = block.start
        for (const item of block.items) {
          const li = el('li')
          if (item.checked != null) {
            li.classList.add('task')
            const box = el('input'); box.type = 'checkbox'; box.checked = item.checked; box.disabled = true; li.append(box)
          }
          blocks(li, item.blocks); list.append(li)
        }
        target.append(list)
      }
    }
  }
  blocks(parent, parse(text))
  return parent
}

// Lightweight highlighting, mirroring CodeTokens in the Swift clients.
const KEYWORDS = {
  c: 'if else for while do switch case break continue return default const static struct enum class public private protected new delete true false null nullptr void int char float double long unsigned auto template typename namespace using try catch throw import package interface extends implements final this super virtual override inline sizeof',
  js: 'const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of true false null undefined this yield interface type enum implements public private readonly as',
  py: 'def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield async await True False None self global nonlocal assert del',
  swift: 'let var func struct class enum protocol extension return if else guard for while in switch case default import private public fileprivate internal static true false nil self Self try await async throws throw some any init where inout mutating override final defer do catch break continue',
  go: 'func package import return if else for range switch case default go defer chan map struct interface type var const true false nil break continue select',
  rust: 'fn let mut pub struct enum impl trait use mod return if else match for while loop in as ref self Self true false const static crate super where async await move unsafe dyn',
  sh: 'if then else elif fi for in do done while case esac function return export local echo cd set exit sudo source',
  json: 'true false null'
}
export function codeFamily(language) {
  const l = String(language || '').toLowerCase()
  if (['c','cpp','c++','cc','h','hpp','cuda','cu','java','kotlin','kt','cs','csharp','objc','scala'].includes(l)) return 'c'
  if (['js','javascript','ts','typescript','tsx','jsx','mjs'].includes(l)) return 'js'
  if (['py','python','python3'].includes(l)) return 'py'
  if (['rs','rust'].includes(l)) return 'rust'
  if (['go','golang'].includes(l)) return 'go'
  if (['sh','bash','zsh','shell','console','fish'].includes(l)) return 'sh'
  if (['json','jsonc'].includes(l)) return 'json'
  return l === 'swift' ? 'swift' : null
}
/// [{text, kind}] covering the whole input; kind is null for plain runs.
export function codeTokens(code, language) {
  const family = codeFamily(language)
  if (!family || code.length > 60000) return [{text: code, kind: null}]
  const hash = family === 'py' || family === 'sh', slashes = !hash && family !== 'json'
  const words = KEYWORDS[family].split(' ').sort((a, b) => b.length - a.length).join('|')
  const parts = [
    slashes && String.raw`(?<comment>\/\*[\s\S]*?\*\/|\/\/[^\n]*)`,
    hash && String.raw`(?<hash>(?<![\w$'"])#[^\n]*)`,
    String.raw`(?<string>"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\])*\x60)`,
    String.raw`(?<number>\b(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)`,
    String.raw`(?<keyword>\b(?:${words})\b)`,
    family !== 'sh' && family !== 'json' && String.raw`(?<type>\b[A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*\b)`
  ].filter(Boolean)
  const re = new RegExp(parts.join('|'), 'g')
  const out = []
  let last = 0
  for (const m of code.matchAll(re)) {
    if (m.index > last) out.push({text: code.slice(last, m.index), kind: null})
    const g = m.groups
    const kind = g.comment || g.hash ? 'comment' : g.string ? 'string' : g.number ? 'number' : g.keyword ? 'keyword' : 'type'
    out.push({text: m[0], kind})
    last = m.index + m[0].length
  }
  if (last < code.length) out.push({text: code.slice(last), kind: null})
  return out
}
