import test from 'node:test'
import assert from 'node:assert/strict'
import {meters, activityRuns, activitySteps} from '../mobile/web/conversation.mjs'

test('missing current sample uses a prior observation or the native breakdown, never lifetime input', () => {
  const history = {metrics:{context:{used:0,window:1000000,systemTokens:1407,toolsTokens:6902,messageTokens:252962}},usage:{prompt:433000000}}
  assert.equal(meters(history).at(-1).summary,'上下文 ≈26%')
  assert.equal(meters(history,{context:{pressureTokens:454000}}).at(-1).summary,'上下文 45%')
  assert.equal(meters({usage:{prompt:433000000,window:1000000}}).at(-1).summary,'上下文占用')
  assert.deepEqual(meters({}),[])
})

test('a result joins its call only in the same activity run and turn', () => {
  const events=[{kind:'tool',turnId:'a',callID:'1'}, {kind:'activity',activityType:'result',turnId:'a',callID:'1'},
    {kind:'activity',activityType:'result',turnId:'b',callID:'1'}, {kind:'assistant'}]
  const runs=activityRuns(events,50)
  assert.deepEqual(runs.map(r=>r.id),[50,52,53])
  assert.equal(activitySteps(runs[0])[0].results.length,1)
  assert.equal(activitySteps(runs[1])[0].results.length,0)
})

test('block Markdown keeps lists, tables, quotes and code out of plain paragraphs', async () => {
  const {parse, plainText} = await import('../mobile/web/markdown.mjs')
  const blocks = parse(['# 标题','正文 **粗体** 与 `code`','','1. 一','   - 嵌套','   - [x] 完成','2. 二','','> 引用','','| a | b |','|:--|--:|','| 1 | x \\| y |','','---','```swift','let x = 1','```'].join('\n'))
  assert.deepEqual(blocks.map(b => b.type), ['heading','paragraph','list','quote','table','rule','code'])
  const [, , list, quote, table] = blocks
  assert.equal(list.ordered, true)
  assert.equal(list.items.length, 2)
  assert.equal(list.items[0].blocks[1].items[1].checked, true)
  assert.equal(quote.blocks[0].text, '引用')
  assert.deepEqual(table.alignments, ['left','right'])
  assert.deepEqual(table.rows, [['1','x | y']])
  assert.equal(blocks.at(-1).language, 'swift')
  assert.match(plainText('- 一\n- 二\n\n**粗体**'), /• 一\n• 二\n粗体/)
  assert.equal(plainText('全是 **`0.75`**'), '全是 0.75')   // code inside bold is not shown with backticks
})

test('an activity run is summarised by what it did', async () => {
  const {runSummary} = await import('../mobile/web/conversation.mjs')
  const step = (toolName, kind = 'tool', activityType) => ({event: {kind, toolName, activityType}, results: []})
  assert.equal(runSummary([step('bash'), step('bash'), step('read'), step('edit')]),
    '运行 2 条命令 · 修改 1 个文件 · 读取 1 个文件')
  assert.equal(runSummary([step(undefined, 'summary')]), '思考')
})

test('a line of image references becomes image blocks', async () => {
  const {parse} = await import('../mobile/web/markdown.mjs')
  assert.deepEqual(parse('![a](</x/a.png>) ![b](/x/b.png)').map(b => [b.type, b.alt, b.source]),
    [['image','a','/x/a.png'],['image','b','/x/b.png']])
})

// Minimal DOM: enough for render() to build a tree, and strict like the browser
// (append returns undefined), so chaining mistakes fail here instead of on a phone.
function fakeDocument() {
  class Node { constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.dataset = {}; this.classList = {add: c => { this.className = ((this.className || '') + ' ' + c).trim() }} }
    append(...items) { this.children.push(...items) }
    get textContent() { return this._text ?? this.children.map(c => c.textContent ?? c.data ?? '').join('') }
    set textContent(v) { this._text = v } }
  return {createElement: tag => new Node(tag), createTextNode: data => ({data, textContent: data})}
}

test('every Markdown block renders without touching the real DOM', async () => {
  const {render} = await import('../mobile/web/markdown.mjs')
  const doc = fakeDocument()
  const root = doc.createElement('div')
  render(root, ['## 标题', '段落 **粗** `c` https://x.dev', '', '- [x] 任务', '1. 一', '', '> 引用', '',
    '| a | b |', '|---|--:|', '| 1 | 2 |', '', '---', '```js', 'x()', '```', '![图](/a.png)'].join('\n'), {doc})
  assert.deepEqual(root.children.map(c => c.tagName), ['h3','p','ul','ol','blockquote','div','hr','pre','span'])
  const table = root.children[5].children[0]
  assert.deepEqual(table.children.map(c => c.tagName), ['thead','tbody'])
  assert.equal(table.children[1].children[0].children[1].style.textAlign, 'right')
  assert.equal(root.children[1].children.find(c => c.tagName === 'a').href, 'https://x.dev')
})

test('code highlighting keeps every character and skips keywords inside strings and comments', async () => {
  const {codeTokens} = await import('../mobile/web/markdown.mjs')
  const code = 'const x = "if" // return 1\nfunction go() { return 42 }'
  const tokens = codeTokens(code, 'js')
  assert.equal(tokens.map(t => t.text).join(''), code)
  const kinds = tokens.filter(t => t.kind).map(t => [t.text, t.kind])
  assert.deepEqual(kinds.slice(0, 3), [['const','keyword'],['"if"','string'],['// return 1','comment']])
  assert.ok(kinds.some(([t, k]) => t === '42' && k === 'number'))
  assert.deepEqual(codeTokens('plain', 'text'), [{text:'plain', kind:null}])
})
