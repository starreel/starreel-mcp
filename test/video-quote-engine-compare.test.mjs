// 视频报价附引擎对比：MCP 默认向后端要 compare_engines，并按 engine 从 model_guide 附上各引擎实测优劣（单一真相源，不另写文案）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerProduceTools } from '../dist/tools/produce.js'
import { MODEL_GUIDE } from '../dist/tools/guide-data.js'

function setup(reply) {
  const registry = new Map(), calls = []
  registerProduceTools({ tool: (n, d, s, h) => registry.set(n, { d, s, h }) }, {
    produceGet: async () => ({}),
    producePost: async (p, b) => { calls.push({ p, b }); return reply },
  })
  return { registry, calls }
}
const cmp = () => ({
  estimated_points: 9000, quote_id: 'q',
  engine_comparison: {
    current: { engine: 'seedance-2.5', estimated_points: 9000 },
    engines: [
      { engine: 'seedance-2.5', available: true, is_current: true, estimated_points: 9000 },
      { engine: 'hailuo-3', available: true, estimated_points: 3000 },
      { engine: 'kling-4.0', available: false, unavailable_reason: 'x' },
    ],
    recommendation: null,
  },
})

for (const [tool, args, path] of [
  ['quote_videos', { episode_id: 1 }, '/episodes/1/videos/quote'],
  ['quote_regenerate_shot_video', { storyboard_id: 2 }, '/storyboards/2/regen/quote'],
  ['quote_regenerate_scene_group', { episode_id: 1, shot_numbers: [1, 2] }, '/episodes/1/scene-groups/regenerate/quote'],
]) {
  test(`${tool}: 默认带 compare_engines，回执各引擎附 model_guide 实测说明`, async () => {
    const { registry, calls } = setup(cmp())
    const out = JSON.parse((await registry.get(tool).h(args)).content[0].text)
    assert.equal(calls[0].p, path)
    assert.equal(calls[0].b.compare_engines, true)
    const card = MODEL_GUIDE.video_engines.find((m) => m.id === 'hailuo-3')
    const h3 = out.engine_comparison.engines.find((e) => e.engine === 'hailuo-3')
    assert.deepEqual(h3.guide.strengths, card.strengths)
    assert.deepEqual(h3.guide.weaknesses, card.weaknesses)
    assert.equal(h3.guide.best_for, card.best_for)
    assert.equal(out.estimated_points, 9000, '本报价原样')
    assert.ok(out.engine_comparison.guide_ref.includes('model_guide'))
  })
  test(`${tool}: compare_engines=false ⇒ 不向后端要对比`, async () => {
    const { registry, calls } = setup({ estimated_points: 1 })
    await registry.get(tool).h({ ...args, compare_engines: false })
    assert.equal(calls[0].b.compare_engines, undefined)
  })
  test(`${tool}: 描述写清对比不改本报价、怎么采用`, () => {
    const { registry } = setup({})
    const d = registry.get(tool).d
    assert.match(d, /engine_comparison/)
    assert.match(d, /不会替客户换引擎|不改本次报价/)
  })
}

test('quote_videos 描述讲推荐组合的采用方式', () => {
  const { registry } = setup({})
  const d = registry.get('quote_videos').d
  assert.match(d, /recommendation/)
  assert.match(d, /shot_engines/)
})
