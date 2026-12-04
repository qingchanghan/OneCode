export interface DiffRow {
  idx: number
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'ctx'
  oldLine: number | null
  newLine: number | null
  text: string
}

export interface InlineReviewComment {
  id: string
  file: string
  startLine: number
  endLine: number
  side?: 'old' | 'new'
  snippet: string
  lang: string
  comment: string
}

export function parseUnifiedDiff(rawPatch: string): DiffRow[] {
  const lines = rawPatch.split('\n')
  const rows: DiffRow[] = []
  let oldLn = 0
  let newLn = 0
  let inHunk = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('@@')) {
      const m = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/)
      if (m) {
        oldLn = Number(m[1])
        newLn = Number(m[2])
        inHunk = true
      }
      rows.push({ idx: i, kind: 'hunk', oldLine: null, newLine: null, text: line })
      continue
    }
    if (!inHunk || line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('\\ No newline')) {
      rows.push({ idx: i, kind: 'meta', oldLine: null, newLine: null, text: line })
      continue
    }
    if (line.startsWith('+')) {
      rows.push({ idx: i, kind: 'add', oldLine: null, newLine: newLn++, text: line })
    } else if (line.startsWith('-')) {
      rows.push({ idx: i, kind: 'del', oldLine: oldLn++, newLine: null, text: line })
    } else {
      rows.push({ idx: i, kind: 'ctx', oldLine: oldLn++, newLine: newLn++, text: line })
    }
  }
  return rows
}

export function formatReviewCommentsPrompt(comments: InlineReviewComment[]): string {
  const header =
    comments.length === 1
      ? '请针对以下代码位置处理我的审查意见：'
      : `请针对以下 ${comments.length} 处代码位置处理我的审查意见：`

  const sections = comments.map((c) => {
    const range = c.endLine > c.startLine ? `L${c.startLine}–L${c.endLine}` : `L${c.startLine}`
    const sideHint = c.side === 'old' ? '（删除前原行号）' : ''
    const fence = c.lang || 'diff'
    return [
      `### \`${c.file}:${range}\`${sideHint}`,
      '```' + fence,
      c.snippet,
      '```',
      `**意见**：${c.comment.trim()}`
    ].join('\n')
  })

  return `${header}\n\n${sections.join('\n\n')}`
}
