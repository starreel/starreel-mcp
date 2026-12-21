// 视频报价阶段所选引擎不可用（后端 409 MODEL_UNAVAILABLE）：MCP 把结构化回执原样交给 agent，
// 不只留一句 message——整集的替代方案要把 alternatives[i].shot_engines（分镜 id → 引擎）原样传回 quote_videos 才能复现报价。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerProduceTools } from '../dist/tools/produce.js'
import { MODEL_GUIDE } from '../dist/tools/guide-data.js'

const blocked = {
  code: 'MODEL_UNAVAILABLE', kind: 'video', model: 'MiniMax-H3', message: '所选视频引擎当前不可用：QA。', must_ask_customer: true,
  blocked_shots: [{ storyboard_id: 12, shot: 2 }],
  alternatives: [{ engine: 'seedance-2.5', label: 'Seedance 2.5', estimated_points: 3000, shot_engines: { 12: 'seedance-2.5' } }],
}
function setup(fail) {
  const registry = new Map()
  registerProduceTools({ tool: (n, d, s, h) => registry.set(n, { d, s, h }) }, {
    produceGet: async () => ({}),
    producePost: async () => { throw fail },
  })
  return registry
}
const httpErr = (status, body) => Object.assign(new Error(body?.message ?? `HTTP ${status}`), { status, body })

for (const [tool, args, retry] of [
  ['quote_videos', { episode_id: 1 }, /shot_engines/],
  ['quote_regenerate_shot_video', { storyboard_id: 2 }, /model/],
  ['quote_regenerate_scene_group', { episode_id: 1, shot_numbers: [1, 2] }, /video_engine/],
]) {
  test(`${tool}: 409 MODEL_UNAVAILABLE ⇒ 结构化回执原样给出，替代引擎附 model_guide 实测说明`, async () => {
    const out = JSON.parse((await setup(httpErr(409, blocked)).get(tool).h(args)).content[0].text)
    assert.equal(out.http_status, 409)
    assert.equal(out.code, 'MODEL_UNAVAILABLE')
    assert.equal(out.must_ask_customer, true)
    assert.deepEqual(out.alternatives[0].shot_engines, { 12: 'seedance-2.5' })
    assert.equal(out.alternatives[0].estimated_points, 3000)
    const card = MODEL_GUIDE.video_engines.find((m) => m.id === 'seedance-2.5')
    assert.deepEqual(out.alternatives[0].guide.weaknesses, card.weaknesses)
  })
  test(`${tool}: 其它错误照旧抛出（不吞错）`, async () => {
    await assert.rejects(() => setup(httpErr(400, { message: 'QA-400' })).get(tool).h(args), /QA-400/)
    await assert.rejects(() => setup(httpErr(409, { code: 'QUOTE_INVALIDATED', message: 'QA-409' })).get(tool).h(args), /QA-409/)
  })
  test(`${tool}: 描述写清引擎不可用时怎么办`, () => {
    const d = setup(new Error('x')).get(tool).d
    assert.match(d, /MODEL_UNAVAILABLE/)
    assert.match(d, retry)
  })
}
