import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  classifyMarkdownHref,
  normalizeHeadingAnchor,
  resolvePosixPath,
  slugifyHeading
} from '../desktop/src/renderer/components/markdown/markdownLinkLogic.ts'

test('classifyMarkdownHref recognizes external URLs, same-page anchors, and rejects unsafe schemes', () => {
  assert.deepEqual(classifyMarkdownHref('https://example.com/docs?a=1#top'), {
    kind: 'external',
    url: 'https://example.com/docs?a=1#top'
  })
  assert.deepEqual(classifyMarkdownHref('http://localhost:8080/status'), {
    kind: 'external',
    url: 'http://localhost:8080/status'
  })
  assert.deepEqual(classifyMarkdownHref('mailto:dev@example.com'), {
    kind: 'external',
    url: 'mailto:dev@example.com'
  })

  // Same-page anchors (ASCII & URL-encoded Chinese)
  assert.deepEqual(classifyMarkdownHref('#2-Core-Design'), {
    kind: 'anchor',
    anchor: '2-Core-Design',
    normalizedAnchor: '2-core-design'
  })
  assert.deepEqual(classifyMarkdownHref('#1-%E6%A6%82%E8%BF%B0'), {
    kind: 'anchor',
    anchor: '1-概述',
    normalizedAnchor: '1-概述'
  })
  assert.equal(slugifyHeading('1. 概述 (Overview)'), '1-概述-overview')
  assert.equal(normalizeHeadingAnchor('#1.%20%E6%A6%82%E8%BF%B0%20(Overview)'), '1-概述-overview')

  // Unsafe / empty hrefs must never classify as external or file
  assert.equal(classifyMarkdownHref(''), null)
  assert.equal(classifyMarkdownHref('javascript:alert(1)'), null)
  assert.equal(classifyMarkdownHref('data:text/html,<h1>hi</h1>'), null)
})

test('classifyMarkdownHref and resolvePosixPath resolve sibling, ./, ../, absolute, ~/, and file:// links accurately', () => {
  const baseDir = '/workspace/docs/guide'

  // Same-directory relative Markdown link (exact user report case)
  assert.deepEqual(classifyMarkdownHref('01_architecture.md', baseDir), {
    kind: 'file',
    path: '/workspace/docs/guide/01_architecture.md',
    rawPath: '01_architecture.md'
  })

  // ./ subdirectory with line number
  assert.deepEqual(classifyMarkdownHref('./sub/a.py#L12', baseDir), {
    kind: 'file',
    path: '/workspace/docs/guide/sub/a.py',
    rawPath: './sub/a.py',
    line: 12
  })

  // ../ parent traversal
  assert.deepEqual(classifyMarkdownHref('../README.md', baseDir), {
    kind: 'file',
    path: '/workspace/docs/README.md',
    rawPath: '../README.md'
  })

  // Absolute path ignores baseDir
  assert.deepEqual(classifyMarkdownHref('/abs/a.md', baseDir), {
    kind: 'file',
    path: '/abs/a.md',
    rawPath: '/abs/a.md'
  })

  // Home directory path ignores baseDir
  assert.deepEqual(classifyMarkdownHref('~/notes/a.md', baseDir), {
    kind: 'file',
    path: '~/notes/a.md',
    rawPath: '~/notes/a.md'
  })

  // file:/// URL with line range #L10-L20
  assert.deepEqual(classifyMarkdownHref('file:///abs/dir/a.md#L10-L20', baseDir), {
    kind: 'file',
    path: '/abs/dir/a.md',
    rawPath: '/abs/dir/a.md',
    line: 10,
    endLine: 20
  })

  // Colon line range :10-20 and single :42
  assert.deepEqual(classifyMarkdownHref('./src/engine.ts:10-20', baseDir), {
    kind: 'file',
    path: '/workspace/docs/guide/src/engine.ts',
    rawPath: './src/engine.ts',
    line: 10,
    endLine: 20
  })
  assert.deepEqual(classifyMarkdownHref('src/engine.ts:42', baseDir), {
    kind: 'file',
    path: '/workspace/docs/guide/src/engine.ts',
    rawPath: 'src/engine.ts',
    line: 42
  })

  // resolvePosixPath directly with mixed ./ and ../
  assert.equal(resolvePosixPath('/a/b/c', './x/../y/z.md'), '/a/b/c/y/z.md')
  assert.equal(resolvePosixPath('/a/b/c', '../../top.md'), '/a/top.md')
})

test('classifyMarkdownHref strips non-line #heading fragments & ?query and decodes URL-encoded Chinese filenames', () => {
  const baseDir = '/data/reports'

  // Cross-file Markdown link with heading anchor -> strips #sec-1 so readFile will not ENOENT
  assert.deepEqual(classifyMarkdownHref('02_survey.md#sec-1', baseDir), {
    kind: 'file',
    path: '/data/reports/02_survey.md',
    rawPath: '02_survey.md',
    fragment: 'sec-1'
  })

  // HTML or MD link with query string + non-line fragment
  assert.deepEqual(classifyMarkdownHref('./chart.html?tab=perf#latency', baseDir), {
    kind: 'file',
    path: '/data/reports/chart.html',
    rawPath: './chart.html',
    fragment: 'latency'
  })

  // URL-encoded Chinese filename and spaces
  assert.deepEqual(
    classifyMarkdownHref('%E6%80%A7%E8%83%BD%E6%8A%A5%E5%91%8A%20v2.md#%E7%BB%93%E8%AE%BA', baseDir),
    {
      kind: 'file',
      path: '/data/reports/性能报告 v2.md',
      rawPath: '性能报告 v2.md',
      fragment: '结论'
    }
  )

  // Without baseDir (e.g. MarkdownView extracting clean relative path before callbacks resolve)
  assert.deepEqual(classifyMarkdownHref('01_architecture.md#overview'), {
    kind: 'file',
    path: '01_architecture.md',
    rawPath: '01_architecture.md',
    fragment: 'overview'
  })
})

test('FilePreviewPane and MarkdownView wire callbacks, heading anchors, relative path resolution, and image lightbox', () => {
  const previewSrc = readFileSync(
    new URL('../desktop/src/renderer/components/rightpane/FilePreviewPane.tsx', import.meta.url),
    'utf8'
  )
  const mdSrc = readFileSync(
    new URL('../desktop/src/renderer/components/markdown/MarkdownView.tsx', import.meta.url),
    'utf8'
  )

  // FilePreviewPane passes full callbacks (host, currentDir projectRoot, onOpenFile, onOpenImage) to MarkdownView
  assert.match(previewSrc, /<MarkdownView text=\{payload\.text \|\| ''\} callbacks=\{markdownCallbacks\} \/>/)
  assert.match(previewSrc, /projectRoot: currentDir/)
  assert.match(previewSrc, /resolvePosixPath\(currentDir, filePath\)/)
  assert.match(previewSrc, /root: target\.root \|\| currentDir/)
  assert.match(previewSrc, /onOpenFileInNewTab\(nextTarget\)/)
  assert.match(previewSrc, /window\.onecode\.copyImage\(lightbox\.src\)/)

  // MarkdownView injects heading slug attributes on h1..h6 and handles #anchor scroll without openExternal
  assert.match(mdSrc, /classifyMarkdownHref\(rawHref\)/)
  assert.match(mdSrc, /data-heading-slug/)
  assert.match(mdSrc, /scrollToHeadingAnchor\(parsed\.anchor, parsed\.normalizedAnchor\)/)
  assert.match(mdSrc, /h5:/)
  assert.match(mdSrc, /h6:/)
})
