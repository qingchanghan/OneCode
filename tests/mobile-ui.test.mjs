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
