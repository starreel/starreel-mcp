/**
 * 短剧编排产线工具集(P2)。对接网关 /v1/produce/*(门面),把
 * 「建剧 → 灌本 → 拆镜 → 出帧 → 出视频 → 成片」整条产线包成 agent 可调的工具。
 *
 * 设计铁律 —— 批量报价确认(人在环):
 *   每个花钱阶段拆成 quote_* + generate_*。agent **必须**先调 quote_*,把预估点数
 *   原样告诉用户,等用户确认后才调 generate_*(带 quote_id)。绝不擅自确认——报价可能
 *   是上万点的视频。generate_* 是**批量**执行(整集一次),不是一图一图,别循环逐条确认。
 *
 * 长任务(拆镜/出帧/出视频/成片)都是后台异步:generate_* 立即返回 status:'generating',
 * 用 get_storyboards / get_episode_status 轮询到完成。下载链接只发我方 COS 链接。
 */
import { z } from 'zod'
import { localColorHandoff } from './local-postproduction.js'
import { readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { StarReelClient } from '../client.js'
import { assertSafeToolchainDir, TOOLCHAIN_FILENAMES } from '../path-guard.js'
import { slimHeavy } from './slim.js'
import { FREE_ASPECT_NOTE, MODEL_AVAILABILITY_NOTE, MODEL_GUIDE } from './guide-data.js'

const TOOLCHAIN_USAGE = [
  '1. 三个脚本放同一目录(assemble.sh 需可执行位)。',
  '2. 把 export_handoff_pack 的返回体存成 manifest.json。',
  '3. python3 fetch_pack.py manifest.json -o ./pack   # 下载素材 + 内联字幕落成逐镜 SRT + 改写成本地路径',
  '本地调色包:下载后读 POSTPRODUCTION.md 并打开 comparison.html;图片包不执行视频装配。',
  '4. python3 compile_timeline.py ./pack [--transitions plan.json]   # 展开时间轴',
  '5. ./assemble.sh ./pack out.mp4 [plan.json]   # 装配成片',
]
const TOOLCHAIN_NOTE =
  '本地调色包不自动套平台 LUT,只下载与交接,未执行调色。' +
  'assemble.sh 会先自检 ffmpeg 是否带 libass;不带则字幕以软字幕轨输出而非烧录(竖屏发布必须烧录)。' +
  '包里若带 render_target.color_lut,fetch_pack.py 会把调色查找表一并下载,assemble.sh 自动施加——' +
  '不施加的话你的成片与平台成片会有色差。'

/**
 * 随包发布的装配工具链目录。本文件编译后在 dist/tools/produce.js，
 * assets/ 在包根，所以要上两级 —— 少一级会静默解析到 dist/assets（不存在），
 * 而 get_handoff_toolchain 里 catch 掉读取异常，坏结果不会崩、只会悄悄发给第三方。
 * release-check 里有一条闸钉住这个路径。
 */
export const HANDOFF_ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'handoff')

function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] }
}
/**
 * 视频报价的引擎对比（后端 engine_comparison）按 engine 附上 model_guide 的实测卡片——各引擎优劣只认 MODEL_GUIDE.video_engines
 * 这一份（单一真相源），后端只给数与能力限制，不写文案。
 */
/** 按 engine 附上 model_guide 里该引擎的实测优劣（单一真相源，不另写文案） */
function attachEngineGuide(e: any) {
  const c = MODEL_GUIDE.video_engines.find((m) => m.id === e?.engine)
  return c ? { ...e, guide: { price: c.price, strengths: c.strengths, weaknesses: c.weaknesses, best_for: c.best_for, ...(c.avoid_for ? { avoid_for: c.avoid_for } : {}), measured_at: c.measured_at } } : e
}
export function withEngineGuide(data: any) {
  const cmp = data?.engine_comparison
  if (!cmp || !Array.isArray(cmp.engines)) return data
  return {
    ...data,
    engine_comparison: {
      ...cmp,
      engines: cmp.engines.map(attachEngineGuide),
      guide_ref: '各引擎 guide 摘自 get_capabilities_guide(section=model_guide) 的 video_engines(实测快照,数字以报价为准);怎么选看同一节的 video_decision',
    },
  }
}
/**
 * 视频三个报价入口（调用以闭包传入，路径字面量留在调用点——audit-mcp-coverage 按它静态比对门面端点）：所选引擎被判不可用（后端 409 MODEL_UNAVAILABLE，未报价未扣费）时把结构化回执原样交给 agent——
 * 整集的替代方案要把 alternatives[i].shot_engines（分镜 id → 引擎）原样传回 quote_videos 才能复现那个数，只留 message 会丢掉它。
 * 其它错误照旧抛出。
 */
async function videoQuote(call: () => Promise<unknown>) {
  try {
    return withEngineGuide(await call())
  } catch (e: any) {
    if (e?.status === 409 && e?.body?.code === 'MODEL_UNAVAILABLE') {
      const b = e.body
      return { http_status: 409, ...b, ...(Array.isArray(b.alternatives) ? { alternatives: b.alternatives.map(attachEngineGuide) } : {}) }
    }
    throw e
  }
}
const ENGINE_UNAVAILABLE_HINT = (retry: string) =>
  '\n★**所选视频引擎不可用 ⇒ http_status=409、code=MODEL_UNAVAILABLE**(控制台停用 / 题材关闭 / 登记表判不可用;确认过方案的剧还含服务商连续故障):' +
  '没有 quote_id、未扣费。message = 原因;blocked_shots = 受影响的镜(只有这些镜被拦,其余镜的引擎可用);' +
  'alternatives[] = 当前可替代的引擎,每个带 estimated_points(与' + retry + '重新报价得到的数同一口径)和 guide(实测优劣)。' +
  '必须停下把原因、各替代引擎的点数和主要劣势原样讲给客户,客户选定后' + retry + '重新报价;别自己替客户换引擎,也别拿同一引擎反复重试。'
const COMPARE_ENGINES_ARG = {
  compare_engines: z.boolean().optional().describe('默认 true:回执附 engine_comparison(各可用引擎按同口径重报的点数、不适用的原因、实测优劣)。只要本报价、不要对比时传 false(少几次内部报价调用)'),
}
const ENGINE_COMPARE_HINT = (adopt: string) =>
  '\n★**engine_comparison = 可用视频引擎对比**(默认附带):engines[] 每个引擎给 estimated_points(与指定该引擎重新报价得到的数同一口径)、delta_points(相对本报价)、' +
  'available=false 时给 unavailable_reason(本剧分辨率不支持 / 题材不可用 / 内测未开放 / 时长超单段上限),guide = model_guide 里该引擎的实测优劣。' +
  '★它**不改本次报价**:quote_id 与 estimated_points 仍按客户当前的引擎,平台不会替客户换引擎。' +
  '把当前价、最省的选项、差价和 guide 里的主要劣势一起讲给客户;客户选定后' + adopt + ',再拿新的 quote_id 生成。视频按秒计价,没有 typical / 上界之分。'

/** 任务类工具：默认回精简版（slim.ts），verbose=true 原样。verbose 只在 MCP 侧生效，不传给后端。 */
function jobResult(data: unknown, verbose?: boolean) {
  return jsonResult(verbose ? data : slimHeavy(data))
}
const VERBOSE_ARG = {
  verbose: z.boolean().optional().describe('默认 false:省略任务行里的整段派发提示词、输入快照与参考素材清单(只留 *_chars / *_count),状态 / 错误 / 产物地址照回;true=原样全量'),
}
const VERBOSE_HINT = '★返回默认精简:任务行里的整段提示词与输入快照已省略(留字数),要全量传 verbose=true;核对某次派发到底送了什么,用 get_shot_prompts / get_image_dispatch。'

// ★一键出片第二期(2026-10-16):「客户确认才跑 / 别替客户决定」的统一口径。执行模式(专业 / 一键 / 混合)由
//   get_production_plan 的 autopilot 给出;工具描述是静态的,所以写成「按执行模式」。散落各工具的确认要求一律经
//   下面两个辅助常量措辞,别再各写各的(改口径只改这里)。哨兵:starreel-drama/backend/test/autopilot-p2-mcp.test.ts
/** 可托管的决定(报价确认、采纳建议、放行启发式问题):专业模式问客户,托管环节照默认决策表自行决定。 */
export const MODE_DECIDES = (what: string) =>
  `(${what}按执行模式:专业模式 / 未确认方案 / 本环节由客户把控 → 讲给客户、客户同意才做,别替客户决定;` +
  `本环节托管 → 不问客户,照 get_production_plan 的 autopilot.default_decisions 执行,平台记进 get_autopilot_log)`
/** 任何执行模式都不许 agent 自己做的决定(autopilot.never_auto_actions)。 */
export const ALWAYS_ASK = (what: string) => `(${what}任何执行模式都须客户明确同意,托管也不例外)`

const CONFIRM_HINT =
  '⚠️ 批量报价确认流程:先调对应的 quote_* 工具拿 estimated_points 与 quote_id,再用 quote_id 调本工具' +
  MODE_DECIDES('报价确认') + '。托管环节报价须在预算硬上限内,被 402 BUDGET_WOULD_EXCEED 拦下就停下问客户。' +
  '★**出图类报价(定妆图/场景图/出帧)给的是两个数**:estimated_points 是**上界**' +
  '(按该模型参考图张数上限估,保证你不会按低了的预算开跑、出到一半 402 中断);' +
  '同一响应里的 typical_points 是**通常花费**。两个都要告诉客户——只说上界会让人以为贵得多' +
  '(满参考图的上界可达通常值的 2 倍以上),只说通常值又会让余额准备不足。' +
  '固定价模型下两者相等,这时说一个数就行。出视频的报价与扣费同函数,不存在这个区间。'

/**
 * 出图类报价的「上界 / 通常」两个数(v0.9.1892)。挂在四个出图 quote 工具上。
 *
 * 为什么会有区间:gpt-image-2.5 与 FLUX.2 按**实际发出的参考图张数**计费(基础档 +
 * 每张),而报价发生在参考图装配之前、张数还不知道。方向必须是宁可高报——低报的后果
 * 不是「便宜」,是按错预算开跑、出到一半 402 中断。
 */
const QUOTE_RANGE_HINT =
  '★返回两个数:estimated_points 是**上界**(按参考图张数上限估,拿它准备余额就不会中途 402),' +
  'typical_points 是**通常花费**。两个都告诉客户,只报上界会让人以为贵得多。' +
  '固定价模型(如 Nano Banana 系列)下两者相等。'

// ★分阶段审查硬闸(v0.9.1076):三个大额收费步必须先过本层审查才放行。
// 设计意图=防「盲推产废片」:改写稿的问题会被资产/分镜/出图逐层放大,等成片才发现
// 就是整集重来、且每次重来都真扣厂商的钱。审查全部免费,拦下来不花一分钱。
const REVIEW_GATE_HINT = (tool: string, layer: string) =>
  `\n★【${layer}审查硬闸·免费】本步前必须先调 ${tool}:把返回的 findings 逐条原样告诉客户` +
  `(每条带 code=问题类型、shots=命中镜号、action=该调哪个工具修),再把 review_token 传进本工具。` +
  `未审查会被 400 拒。审查后又改了内容 → token 自动失效,复审一次即可(仍免费)。` +
  `单镜工具(generate_shot_frame / regenerate_shot_video)只核本镜与相邻镜:改了别的镜不用复审;本镜、相邻镜或共享资产变了才 400——` +
  `这时带 base_review_token=<旧 token> 调审查工具做增量复审,只重审变更镜,质检也只看变更镜。` +
  `有 error 时默认拦截;客户知情并坚持照现状继续,才带 acknowledge_review:true——` +
  `带病推进大概率产出废片且照常扣费${ALWAYS_ASK('acknowledge_review 只代表客户本人同意,')};` +
  `托管环节只有白名单内的启发式 error 能带 auto_acknowledge:true 放行(平台判,不在白名单回 400 AUTOPILOT_MUST_ASK:must_ask_customer=true 才暂停问客户,false = 按 action 自修复审)。` +
  `★灰度剧还要你(agent)亲自质检:按 ${tool} 返回的 agent_qc 逐件看素材、逐条答清单,调 submit_qc_report 提交后这张 token 才能用` +
  `(没交 → 400 agent_qc_required;报告有问题 → 与 error 同样默认拦)。`

/** 五个审查工具共用:平台审查之外,外部 agent 亲自看素材的质检(2026-10-14 用户拍板)。 */

/** review_frames / quote_videos / generate_videos 共用：未接缝提示（与 chain_frames dry_run 同一份计划，只提示不拦）。 */
const UNCHAINED_SEAM_HINT =
  '★响应可能带**未接缝提示**(不影响 review_token / 报价 / 状态码):review_frames 与 generate_videos 是 unchained_seam_advisory,' +
  'quote_videos 是 advisories 里 code=unchained_seams。seams 列的是 chain_frames 会接、却还没接上的相邻缝(from_shot→to_shot),' +
  'status=no_stamp(从没接过)/ pending(发起过衔接、还没落地或审计未出结论)/ stale_anchor(上次承接的锚已失效:上一镜尾帧在衔接之后又被重生过,需要重接)' +
  '/ join_failed(上次发起的衔接重生被拒 / 失败 / 落选,没落地)/ audit_failed(衔接落地但审计判不连续,看 get_storyboards 的 seam_failed_dims)' +
  '/ first_frame_regenerated(接缝审过之后下镜首帧又被重出、没走承接路径,原衔接已不算数)/ not_linked(规划器判没接上、原因证据不足);都按计划重接即可;' +
  'video_locked 是下镜已出视频的同类缝,chain_frames 不再改它们,只能逐镜 chain_shot_from_prev / chain_shot_from 换首帧后 regenerate_shot_video(都先报价)。' +
  '出视频前看到 seams 就先 chain_frames(dry_run:true) 把计划与报价告诉客户,客户同意再执行,执行后重调 review_frames。'
const AGENT_QC_HINT =
  '\n★【增量复审·省时省量】review_storyboards / review_frames / review_assets 可带 base_review_token(上一张已交质检且 verdict=pass 的本层 token):' +
  '只把变更镜及其相邻镜列进 agent_qc.materials、findings 只回这些镜(incremental.applied=true,另有 findings_hidden 计数),质检报告只需覆盖它们;' +
  '共享资产变了、base 没质检通过时自动退回整集(incremental.reason 说明原因)。改一两镜后别整集重审。' +
  '\n★【agent 亲自质检·免费】返回的 agent_qc 里有本层清单(checklist)和本集要看的素材(materials,每件一个 ref,图/视频给链接)。' +
  '平台只判「有没有、在不在、被没被拒」,「像不像、对不对、好不好」要你自己看:图片下载打开看、视频至少抽开头/中间/结尾帧、文本用 tool 通读。' +
  '逐条回答清单(ok / issue / na,issue 写明哪件什么问题),看过的每个 ref 都列进 inspected,调 submit_qc_report 提交;质检结论原样讲给客户。' +
  'agent_qc.required=true 时没提交报告这张 review_token 进不了下一步(400 agent_qc_required),报告有问题与平台 error 同样默认拦。' +
  '\n★【客户验收项】review_frames / review_videos 会把客户登记的具体要求(add_acceptance_criteria)追加进 checklist(id 以 req: 开头),附 acceptance_criteria:' +
  '平台通用审查不知道这些要求,通过了不代表满足——逐条亲眼核对后在 submit_qc_report 里答,结论讲给客户,由客户 confirm_acceptance_criterion 确认。'

/** 增量复审(缺口 #16):上一张本层 token,已交质检且 pass 时只重审变更镜。 */
const BASE_REVIEW_ARG = z.string().optional().describe('增量复审:上一张本层 review_token(已交 agent 质检且 verdict=pass)。带上只重审变更镜及其相邻镜,素材与质检只覆盖它们;不满足条件自动退回整集')

/**
 * 审查返回体分页 / 摘要(drama 784:一集 15 镜的 review_storyboards 回 4~17 万字符,超出客户端工具结果上限)。
 * 都不传 = 旧行为(全量)。token 覆盖全部素材,分页只改这次返回哪些。
 */
const REVIEW_PAGE_ARGS = {
  materials_view: z.enum(['full', 'summary']).optional().describe('agent_qc.materials 的视图:summary=每件只给 ref/kind/tool(去掉 shot_spec 等细节,体积降一个量级),full=全量(默认)'),
  materials_offset: z.number().int().min(0).optional().describe('agent_qc.materials 分页起点(从 0 起);返回 agent_qc.materials_page.next_offset 指下一页'),
  materials_limit: z.number().int().min(1).max(50).optional().describe('agent_qc.materials 每页件数(1~50,默认 10);只给 offset 也会按默认 10 分页'),
}
const REVIEW_PAGE_HINT =
  '★返回体太大(超出工具结果上限)时:先带 materials_view=summary 拿结论与素材清单,再用 materials_offset / materials_limit(如 0/5、5/5…)分页拉 full 逐件质检;' +
  '每页都是免费重调,review_token 覆盖全部素材——翻完再用最后一次拿到的 token 调 submit_qc_report,inspected 仍要列全部 ref。不带这三个参数时返回与以前完全一样。'
type ReviewPageArgs = { materials_view?: 'full' | 'summary'; materials_offset?: number; materials_limit?: number }
function reviewBody(base_review_token: string | undefined, a: ReviewPageArgs): Record<string, unknown> | undefined {
  const b: Record<string, unknown> = {}
  if (base_review_token) b.base_review_token = base_review_token
  if (a.materials_view) b.materials_view = a.materials_view
  if (a.materials_offset !== undefined) b.materials_offset = a.materials_offset
  if (a.materials_limit !== undefined) b.materials_limit = a.materials_limit
  return Object.keys(b).length ? b : undefined
}

/** 资产层 token:出镜头图同时要分镜层(review_token)与资产层两张,资产层这张单独一个参数。 */
const ASSET_REVIEW_ARG = {
  asset_review_token: z.string().optional().describe('★来自 review_assets 的凭据(资产层硬闸:角色形象图/场景图/道具图;灰度剧必填,缺了 400 会点名 review_assets)。与分镜层的 review_token 一起传'),
}
/** 出镜头图的第二道闸提示(与分镜层并存)。 */
const ASSET_GATE_HINT =
  '\n★【资产层硬闸·免费】还要先跑 review_assets(角色形象图/场景图/道具图),把它的 review_token 作为 asset_review_token 传进来' +
  '(与分镜层的 review_token 并存,两张都要;灰度剧缺了会 400 并点名 review_assets)。出完帧不会让资产 token 失效。'
/** 资产生成工具的「完成后质检」引导(每一步完成后都要质检,2026-10-14 用户拍板)。 */
const ASSET_QC_HINT =
  '\n★【完成后质检·免费】出完等图落库(轮询对应 get_* 看状态,pending 别重复调),再调 review_assets 审资产层' +
  '(缺图 / 生成中 / 失败 / 被一致性闸拒收 / 道具时代冲突 / 色彩脚本),findings 原样告诉客户、按 action 修完复审;' +
  '再按它返回的 agent_qc 亲自逐张看图(像不像档案、是不是同一个人、时代对不对;设定图本身各角度齐不齐、比例与结构对不对;' +
  '道具与场景图放在剧情里合不合理——对照素材 used_in_shots 那几镜),submit_qc_report 提交质检报告;' +
  '出镜头图时把它的 review_token 作为 asset_review_token 传给 generate_frames / generate_shot_frame。'
/**
 * 道具图就绪后平台自动跑的两笔小额视觉检查(后台 fire-and-forget,不需要也不该手动再触发)。
 * 2026-10-26 客户实测:账单里冒出没提示过的检查费,且道具那笔曾被标成「产品画面分析」。
 */
const PROP_IMAGE_AUTO_CHECKS_HINT =
  '\n★【出图后自动检查·按用量后付】道具图落库(AI 出图或上传)后,平台会自动做一次道具外形分析(看图补尺寸提示,账单名「道具外形分析」;' +
  '剧级 auto_derive_assets=false 时 AI 出图后不再自动分析,上传换图仍会重算尺寸),' +
  '灰度阀开时还会自动做一次道具时代审核(结果见 get_props 的 era_audit)。两笔都是小额视觉审核,事先告诉客户;别再手动 audit_prop_era 重复付费。'
/** 剧级 auto_derive_assets 管哪些自动动作、关掉的代价(update_project_settings 的描述与参数共用)。 */
const AUTO_DERIVE_ASSETS_EFFECT =
  '开着时 extract_assets 提取完会自动给有描述、还没有图的道具逐件出道具图(按张计费,不单独报价),图落库后再自动做一次道具外形分析(小额后付);' +
  '拆分镜/导入分镜落库后也会自动补全分镜空字段、服装时间线与道具标注(文本步后付)。' +
  'false=这些自动动作都不跑,道具照常落库但没有图,要图用 generate_prop_sheet 逐件出(或 upload_prop_sheet 传自有图),' +
  '缺的辅助资产要手动补;已生成的内容不受影响。客户想先看报价再出图、或不想要平台自动出的道具图时关掉。'
/** 角色外貌 / 道具描述改动后平台自动跑的设定一致性检查(防抖合并,同值保存不触发)。 */
const SETTING_LINT_AUTO_HINT =
  '约 5 分钟后会自动做一次设定一致性检查(文本后付,账单名「设定一致性检查」;同一部剧 5 分钟内多次改动合并成一次,同值保存不触发)'
/** 视频与配音生成工具的「完成后质检」引导。 */
const VIDEO_QC_HINT =
  '\n★【完成后质检·免费】出完等它落库(get_storyboards 看 video_status / get_pipeline_status),再调 review_videos 审视频与配音层' +
  '(缺视频 / 旧帧出的视频 / 片尾硬切 / 意外人声 / 配音缺失 / 音色未分配 / 原声声线过期),修完复审;' +
  '再按 agent_qc 亲自逐镜看视频、听配音(动作到位、不变脸、台词念全、嗓音对),submit_qc_report 提交;compose_episode 要带它的 review_token。'
/**
 * 成片前自检:review_videos 之后、compose_episode 之前(2026-10-19 外部 agent 复盘:五个工具全在却一个没调,
 * 靠反复导出整片、手工试转场定位问题)。只是提示,不加闸;trim_shot / audit_seams 不进视频层指纹,做完不用复审。
 */
export const PRE_COMPOSE_CHECK_HINT =
  '★★【成片前自检·review_videos 通过后、compose_episode 之前】别靠反复导出整片、手工试转场来找问题——逐镜与接缝的问题有专门工具,拼之前按序过一遍:' +
  '①这一集换过定妆图 / 设定图 / 场景图 / 镜头帧 → 先 get_stale_portrait_frames(episode_id,免费)看哪些镜的在用帧还基于旧资产,' +
  '拿不准该用哪一版的镜再 get_asset_versions(storyboard_id,免费)逐镜看版本与依赖(unknown 是证据不足、不是已过期;重出要付费,清单讲给客户由客户定);' +
  '②scan_intra_shot_cuts(episode_id,免费)查厂商在单镜内自行硬切的镜;' +
  '③逐镜 recommend_trim_window(storyboard_id,免费)看冻结尾段与有效动作区间(组内镜返回 applicable=false,跳过),有推荐就 trim_shot 应用(免费);' +
  '④audit_seams(episode_id)查相邻镜接缝的剪辑连续性:默认 dry_run 只列待审范围(免费),真执行按实际文本 token 计费,' +
  '讲给客户、客户明确接受后才带 dry_run:false + confirm_usage_billing:true,结果看 get_storyboards 的 seam_review;' +
  '⑤再 compose_episode。拼完成片发现跳切 / 拖尾 / 接不上,回到这几个工具按镜定位后只修那几镜,别整片反复导出试错。' +
  '这些都是提示性检查,不过闸;裁剪与接缝审核不让 review_videos 的 token 失效。'

/** 三个被闸的收费工具共用的参数(zod 形状,展开进各自 schema)。 */
const REVIEW_ARGS = {
  review_token: z.string().optional().describe('★来自本层 review_* 工具的凭据(受闸项目必填;缺了会 400 并告诉你该调哪个审查工具)'),
  acknowledge_review: z.boolean().optional().describe('审查有 error 时,客户本人已知情并明确要求照现状继续才传 true(默认拦截)。★任何执行模式都只代表客户本人同意——托管环节不许用它替客户放行,只能用 auto_acknowledge(受白名单限制)'),
  auto_acknowledge: z.boolean().optional().describe('★一键 / 混合模式的托管环节专用:审查 error 全在自动放行白名单内(review_* 返回 autopilot.auto_ackable=true)时传 true 直接继续,平台记进决策日志;不在白名单回 400 AUTOPILOT_MUST_ASK(must_ask_customer=true 才暂停汇总问客户;false = 自修轮数没到上限,按 action 修完复审)。专业模式传了也无效'),
}

// 完整工作流顺序(照 get_pipeline_status 的 10 步真相走,不要跳步):
//   create_drama → set_script(原始) → rewrite_script(AI改写) → [get_script/edit_rewritten_script 审改]
//   → extract_assets(角色/场景/道具) → quote/generate_storyboards(先分镜·纯文本拆镜)
//   → generate_portraits_and_sheets(定妆图+设定图·一致性关键·分镜后建:先 delete_character 删**全剧**都不出场的出镜角色再出图——角色是剧级的,删了别的集也没了,拿不准就留着;它对所有未删的出镜角色出图、不看分镜绑定;画外音 voiceover 角色不出图也别删,配音还靠它;设定图不能省)
//   → generate_color_script(剧目级资产·分镜后出图前·文本步无报价)
//   → quote/generate_frames(默认只出首帧) → tail_frame_plan(免费) → generate_frames(frame_type=last_frame) → quote/generate_videos
//   → compose_episode → get_final_cut / get_export
// 项目设定随时可 update_project_settings;色彩脚本保留主干，动作模板仅可选实验。
/** 一键出片:托管环节单镜重出硬上限(服务端判,见后端 autopilot-policy.ts SHOT_REGEN_LIMIT)。 */
const SHOT_REGEN_HINT = (what: string) =>
  `\n★一键出片托管环节:同一镜${what},到上限回 **409 AUTOPILOT_SHOT_REGEN_LIMIT**(未派发、未扣费,quote 未消耗)——` +
  '别换个工具绕,停下问客户:客户同意再出就照常报价、生成时带 customer_approved_more_regens:true(再给一份上限);' +
  '客户接受现状就往下走,下一步收费调用带 acknowledge_review:true 记下确认。专业模式与客户把控的环节不受这个上限约束。'
const SHOT_REGEN_ARG = {
  customer_approved_more_regens: z.boolean().optional().describe(
    '只在收到 409 AUTOPILOT_SHOT_REGEN_LIMIT、并且**客户亲口同意**这一镜再重出后才带 true(再给一份上限);平时不传,不许替客户同意'),
}

/**
 * 产线总纲 WORKFLOW_HINT 约 1.5 万字,此前原样拼进 set_script / rewrite_script / extract_assets 三个描述(共 4.6 万字,
 * 占全部工具描述的两成多)。2026-11-10 起只留 set_script 一处,另两处换成这句指引——客户端一次加载全部工具时省 3 万字。
 */
export const WORKFLOW_POINTER =
  '\n★产线总纲(执行模式:哪些步要问客户 / 产线顺序 / 五道审查闸 / 成片前自检)只写在 set_script 的描述里,不在这里重复;' +
  '还没读过就先读它,或调 get_capabilities_guide。跳步的返工都是真扣费。'
/** 执行模式总纲(一键出片第二期):WORKFLOW_HINT 开头,先定「问不问客户」再谈产线顺序。 */
export const AUTOPILOT_HINT =
  '★★【执行模式总纲·开工先读】确认过开场方案的剧先 get_production_plan 读 autopilot:' +
  '专业模式(pro,或 autopilot.enabled=false、未确认方案)→ 下文所有「讲给客户、客户同意才做」照字面执行;' +
  '一键(auto)/ 混合(custom)的**托管环节** → 不问客户:照 get_pipeline_status 的 next_action 按序推进,报价在预算硬上限内自行确认,' +
  '每层产出后照常 review_* + agent 质检,审查与质检返回的 autopilot.next_step 告诉你这一层怎么走' +
  '(白名单 error 带 auto_acknowledge:true / 自修第几轮 / 暂停问客户),照做;遇到选择照 autopilot.default_decisions;' +
  'autopilot.never_auto_actions(mode=replace、删资产、覆盖客户上传图、allow_era_ref_conflict、克隆声音、交付验收)任何模式都要客户同意。' +
  '★托管环节同一镜重出帧(generate_shot_frame)最多 3 轮、重出视频(regenerate_shot_video / edit_video_shot)最多 3 次,到上限平台回 409 AUTOPILOT_SHOT_REGEN_LIMIT(未扣费)——别换个工具绕,停下问客户:' +
  '客户同意再出就照常报价、生成时带 customer_approved_more_regens:true(再给一份上限);客户接受现状就往下走,下一步收费调用带 acknowledge_review:true 记下确认。' +
  '402 BUDGET_WOULD_EXCEED / 409 MODEL_UNAVAILABLE / 409 AUTOPILOT_SHOT_REGEN_LIMIT / 400 AUTOPILOT_MUST_ASK 且 must_ask_customer=true / pending_questions 非空 → 暂停,' +
  '把 get_autopilot_log 的 pending_questions **汇总后一次性**问客户;客户把控的环节照专业模式问。出完片用 get_autopilot_log 的 report 向客户交付。'

export const WORKFLOW_HINT =
  AUTOPILOT_HINT +
  '★三档执行策略(别把三档混着问客户):' +
  '①【基础项目设定·免费·必做地基·建剧即设好,别建空壳】project_type/setting_brief(世界观·ERA LOCK)/' +
  'ethnicity(族裔)/画幅分辨率,以及一致性锚 cinematography_prompt(摄影DNA)·art_bible(美术圣经)·visual_lock(视觉锁定)——' +
  '全免费,是驱动全链一致性的地基;不设好,后续所有生成都跑偏、返工重花钱。用 create_drama/update_project_settings 直接设。' +
  '★visual_lock/art_bible 只写画面级/世界级锁(镜头语言·环境·美术基调·禁入元素),**绝不为具体角色钉服装/发型/外观细节**——' +
  '角色外观的唯一真相源是 extract_assets 产出的人物档案(要改走 update_character);两处都写必然互相矛盾,' +
  '定妆图跟档案、设定图跟视觉锁,一致性闸按定妆图拒收 → 设定图/镜头帧**结构性连拒**,重掷多少次都过不了、纯白花钱。' +
  '★★【时代契约·免费·非当代或超现实题材出图前必设】setting_brief 里的世界观是**自由文本**,只能提供背景、压不住画面;' +
  '真正能压过视觉锁的是**结构化时代契约**:用 set_era_contract 设本集档位' +
  '(modern/republican/historical/fantasy/surreal),get_era_contract 读现值。**不设就是空着**——' +
  '平台只能靠提示词正文堆字对抗,现代物件混进古代画面、场景图画成别的时代,基本都由这里空着导致。' +
  '★仙侠/奇幻/仙境类**必须填 fantasy,别填 historical**:后者要求考据写实,会把发光灵气、悬浮地貌、' +
  '非人化形一并判成「不合时代」,把画面往写实古代拽。某一场要破例(如奇幻世界里一场现代回忆)' +
  '用 update_scene 的 era_contract 单独覆写,场级压过集级。' +
  '★★【逐环节审查协议·全部免费·这是防废片的主线,不是可选项】每个环节产出后先审查、把结论原样告诉客户,再进下一步。' +
  '**五道硬闸(不过会被 400 拒;④⑤与 agent 质检见下文)**:①改写稿产出后 → review_script(在 extract_assets / generate_storyboards 之前);' +
  '②分镜产出后 → review_storyboards(在 generate_frames 之前);③镜头图片产出后 → review_frames(在 generate_videos 之前)。' +
  '每次审查返回 review_token,把它随下游收费工具一起传;findings 逐条讲给客户(code=问题类型·shots=命中镜号·action=该调哪个工具修),' +
  '按 action 修完后**复审**再走。审查后又改了内容 → token 自动失效,复审一次即可(免费)。' +
  '有 error 时默认拦截,客户明确知情并坚持才带 acknowledge_review:true' + ALWAYS_ASK('acknowledge_review 只代表客户本人同意,') +
  ';托管环节只有白名单内的启发式 error 能带 auto_acknowledge:true(见【执行模式总纲】)。' +
  '**软引导(不阻断但强烈建议,同样免费)**:出图/出视频前跑 run_precheck(揪出必被厂商拒的镜,防白花钱)——' +
  '★**要跑全集就先 run_drama_precheck**(剧级汇总·免费·只读):一次拿到每集问题数与 attention(该先修哪几集),' +
  '按它定优先级,再对那几集跑 run_precheck 拿逐条明细;别一集一集盲扫。' +
  '注意它的 not_covered——剧级跳过唯一要看图的那道 lint,「全剧 0 条」≠「全查过了」。' +
  '★揪出来之后别自己盲改:plan_precheck_fix 让平台算出提案 → apply_precheck_fix 落库' + MODE_DECIDES('采纳哪几条,托管=全部采纳;带 requires_customer_consent 的提案除外') + ';' +
  '分镜后跑 get_health_report;定妆图出完用 get_characters 核对每个出场角色都有 image/sheet;' +
  '出帧后用 get_storyboards 看 frame_status 与 fail_reason/fail_hint(failed 的镜先修再往下,别带着废帧出视频;对客户转述用 frame_status_label,别说「失败」);' +
  '出视频后同样看 video_status;成片前用 get_pipeline_status 确认没有缺镜。' +
  '★**禁止一路 generate 到底**:不审查就连推的做法,问题会在每一层被放大,最后整集废掉重来——' +
  '而重来的每一次出图/出视频都是真扣费。审查全部免费,拦下来一分钱不花。' +
  '★换服装改的是结构化绑定:update_shot 的 active_wardrobe_id(整镜)/ appearance_wardrobes(多人逐角色),可覆盖、可清空——' +
  '改文字描述不换衣服,也不用让客户去网页改。' +
  '②【产线主干·按序不跳步·★先分镜再建资产】set_script→rewrite_script→★review_script→extract_assets→storyboards(先分镜·纯文本拆镜)→★review_storyboards→' +
  '★剧本纪律(端点强制,绕不过):原始素材(梗概/大纲/成品稿都算)一律放 set_script,**必须经 rewrite_script 产出 AI 改写稿**——' +
  '把自己写好的剧本直接贴进 edit_rewritten_script 绕过改写会被 400 拒(没有改写稿就没有可改的对象),extract_assets 同样要求基于改写稿。' +
  '改写后的所有修改按 AI 产物的结构化格式做:改稿 edit_rewritten_script(润色/纠正)、人物档案 update_character、分镜 update_shot/replace_shot_dialogue——' +
  '别回头整篇替换剧本或在设定字段里另写一套,两套真相源打架是一致性事故的头号根源。' +
  '★★**改写成功一次后就别再重跑 rewrite_script**:它是从原稿整篇重来,当前稿的所有修正全丢,' +
  '且新版不保证保留旧版已改好的地方(三版实测会来回摆)。要修就 edit_rewritten_script 点改' +
  '(get_script 取全文 → 只改那几场、其余逐字照抄 → 提交整篇),免费秒级、结果确定;' +
  '误重跑用 get_script(include_previous=1) 回捞上一版。' +
  'generate_portraits_and_sheets(定妆图+设定图·分镜后建:先用 delete_character 删掉**全剧任何一集都不出场、后续集也不打算用**的出镜角色再出图——角色是剧级的,删了每一集的出帧装配都不再带它,只看本集分镜判不出来、拿不准就留着(一张定妆图的钱远小于后面某集丢身份锚);定妆图步对**所有未删的出镜角色**出图、不看分镜绑定,留着的都照常扣费;' +
  '画外音角色(char_type=voiceover 的旁白/电话音)本就不出图、也没有分镜绑定,**别删**,配音还靠它)→' +
  '★generate_color_script(色彩脚本·统一调色)→assign_voices(分配音色;角色库里没合适的→design_voice 按描述造一个,定样后 set_character_voice;旁白先 get_narrator_voice 看来源,不是客户配的就问要不要 design_voice→set_narrator_voice 给本剧一个专属旁白声)→' +
  '★quote_scene_images+generate_scene_images(空景基板·出帧前必做)→frames(默认只出首帧)→★tail_frame_plan(免费·哪几镜要独立尾帧)→frames(frame_type=last_frame)→★chain_frames(接缝·先 dry_run:true)→★review_frames→videos→generate_tts→compose;' +
  '★【画外音讲解·宣传片/纪录片】片子出好后要加解说:逐镜 set_shot_voiceover(免费写入、不影响视频、任何镜都能挂、compose 时合成并出字幕);' +
  '别往 dialogue 里写旁白行(原声镜会被判视频待重生),revoice_narration 只用于替换片子里**已有**的旁白人声。' +
  '★★【接缝别跳·尾帧补完、review_frames 之前】首尾帧齐了之后调 chain_frames(dry_run:true,免费)看平台的接缝计划与 estimated_points' +
  '(copy 免费、reframe 每道一张图),讲给客户、确认后不带 dry_run 执行;已接好的缝不进计划,重复调不重复扣费。' +
  '★执行后 reframe 是**异步出图**:用 get_jobs 看计划里那些镜的 first_frame 出图行,等 pending/processing 全部结束(failed 的看 error_msg,单道用 chain_shot_from 重接)再 review_frames——' +
  '旧首帧还在时 get_storyboards 的 frame_status 仍是 ready,看不出新图在出还是失败了。' +
  'get_jobs 清空后再用 get_storyboards 核对 seam_state:晋升被拒的替换图不留在 get_jobs 里,那道缝会仍是 unchained(review_frames 也会报 seam_unchained),按它的 action 重接。' +
  '没落地就审,审的是旧首帧,token 在新首帧落地后作废。' +
  '逐镜/批量出帧的集平台多半没自动接过(get_storyboards 的 seam_state=unchained 就是),跳过它不报错——代价是镜与镜之间画面对不上,成片一处一个跳切。' +
  '接完还担心拼起来跳(人物左右位置、运动方向、景别对不上),出视频前可选 audit_seam_directions(查主体跳边/运动反向/景别跳级)(先 dry_run 报价,按 token 扣费,提示性不拦),结论用 get_seam_directions 读、讲给客户挑着修。' +
  '★★【尾帧别跳·出帧是两趟】generate_frames 默认只出首帧。约三成的镜**末态≠首态**(大运镜/物体脱手/状态改变),这些镜需要一张独立尾帧,而判据在平台侧、你从分镜文本猜不出来——' +
  '所以首帧出完必须调一次免费的 tail_frame_plan 拿逐镜清单,再 frame_type=last_frame 补上(generate_frames 的响应体里 shots_needing_last_frame 只数**出视频时送得到**的尾帧,不为 0 别直接去 review_frames;last_frame_seam_anchor_only 是送不到视频、只当接缝锚的镜,不需要就别出)。' +
  '跳过不报错、不拦你——代价是那些镜出视频时只有首帧一个锚,末态由模型自由发挥:动作做不到位。生产实测 32 集里 30 集整集只出了首帧,其中 23 集一路出完了视频。' +
  '★大运镜例外:出视频只送首帧(防首尾硬插值变形),平台生成的尾帧不送进视频,补了救不了结尾;要钉住大运镜的结尾,只能改成固定机位(update_shot 把 camera_movement 写成「固定」,并删掉 action 与 video_prompt 里的推/拉/摇/移/升降/环绕/变焦等运镜词——平台按这三处的运镜关键词判大运镜、不看幅度,只写「小幅摇镜」照样判中),或上传客户自有尾帧(upload_shot_frame frame_type=last_frame,上传的会送达)。' +
  '★★【尾帧被 TERMINAL_DESC_GATE 拦下时:改文本,不是重试】报「此镜标为状态改变,但没有任何地方说明结束时是什么样子」的镜,'  +
  '用 update_shot 把**结束时画面什么样**写进该镜 last_frame_prompt,再重出尾帧。' +
  '★更好的是**别撞**:出尾帧前先 get_storyboards 看一眼,terminal_desc_missing=true 的镜整集一次就列出来了(免费),' +
  '先把它们的 last_frame_prompt 补齐再出,一次都不用被拒。逐镜也能问(get_shot_prompts 同名字段),但一集几十镜别那么干。' +
  '不补描述直接重试是无效的——送厂商的提示词里根本没有终态段,画出来仍是首帧那个姿态、必然再次被终态审核拒,而每次都照常扣费' +
  '(生产实测:没写终态的镜尾帧成功率 9.4%,写了的 40.2%)。确实该「几乎不变」的镜才用 generate_shot_frame 的 allow_missing_terminal 放行。' +
  '★★【空景基板别跳·这一步长期被第三方漏掉】场景图是**背景锚**:同一场的每个镜头帧都锚在它上面。' +
  '不出基板照样能出帧、不报错、不拦你——代价是**每个场景的第一镜完全没有背景锚**(平台的兜底补图是' +
  '「发现缺图就后台补一张」,补的那张给同场景后续镜用,触发它的那一镜自己等不到),而首镜往往正是定调的那一镜;' +
  '后续镜之间背景也会漂。它跟定妆图是一对:定妆图锚人、场景图锚景,缺哪个漂哪个。' +
  '进度自检看 `get_pipeline_status` 的 generate_scene_images 步(completed/total),' +
  '`review_storyboards` 也会在出帧前把缺口报成 scene_plate_missing。' +
  '★★【设定图别跳·定妆图≠设定图】定妆图是单人单张的身份锚;设定图是平台据定妆图生成的多视角 turnaround,' +
  '是镜头帧/视频的一致性根锚(换角度·换光·服装几乎全靠它)。只出定妆图照样能出帧、不报错——代价是人物一换角度就漂、服装每镜不一样。' +
  '用 generate_portraits_and_sheets 一键两步(每调一次推进一步,定妆图齐了再调一次才出设定图),或定妆图后接 generate_character_sheets。' +
  '进度自检看 get_pipeline_status 的 generate_character_sheets 步(completed/total,portrait_only=只有定妆图的角色数)。' +
  '★客户自带图:定妆图须单人、单张单角度、无文字;场景图须空景无人、无叠加文字——set_character_portrait/upload_scene_image 会自动检查、不合规 422 拒收。' +
  '★别先建角色形象/道具设定图/动作模板再分镜——分镜是纯文本步、不依赖任何图;分镜后阵容才定,先删不出场角色再出图才省(动作模板本就必须分镜后)。收费步照现有 quote 报价确认流程。' +
  '广告另需 add_product+generate_product_sheet;MV 走 set_mv_lyrics→generate_mv_story→generate_mv_script(没有现成歌曲:set_mv_lyrics 后先 suggest_mv_song_styles→quote_mv_song→generate_mv_song→get_mv_song→select_mv_song)。' +
  '★★【④⑤两道新硬闸 + agent 亲自质检】④资产层:定妆图/设定图/场景图/道具图出完 → review_assets' +
  '(在 generate_frames / generate_shot_frame 之前,它的 token 作为 asset_review_token、与分镜层 review_token 一起传);' +
  '⑤视频与配音层:视频/配音/配乐出完 → review_videos(在 compose_episode 之前);成片出来后跑 review_final_cut。' +
  PRE_COMPOSE_CHECK_HINT +
  '★每一层审查之后你还要**亲自质检**:按返回的 agent_qc 逐件看素材(图下载看、视频抽帧看、文本通读),逐条答清单,' +
  'submit_qc_report 提交;灰度剧没交报告那张 review_token 进不了下一步,报告有问题与 error 同样默认拦。平台判有没有,你判像不像、对不对。' +
  '★★【单镜路径同样受审查闸】:generate_shot_frame 同样要带分镜层 review_token,regenerate_shot_video 同样要带镜头图片层 review_token——' +
  '别指望用逐镜工具绕开审查(实测有整集 25 镜全靠单镜出帧、一道闸都没碰到的做法,成片返工全是真扣费)。' +
  '出完帧**不会**让分镜层 token 失效(指纹只看分镜内容);只有改了分镜内容——update_shot / 导入 / 增删镜 / 改角色绑定——才要复审一次(免费、秒级)。' +
  '出完一镜的帧只让本镜与相邻镜的**镜头图片层** token 失效;要对它们 regenerate_shot_video 时带 base_review_token 增量 review_frames 即可。' +
  '★★【原声剧先锁声线,再批量出视频】use_clip_audio=true(默认)时每镜嗓音由视频厂商各自采样,不锁必漂,事后统一要逐镜重出。' +
  '有客户授权音源→clone_voice+set_character_voice,在 generate_videos 之前;没有→每个说话角色先用单镜工具 quote_regenerate_shot_video→regenerate_shot_video 出一镜台词较长的' +
  '(generate_videos 没有按镜参数、只批量补缺视频的镜;单镜重生对还没有视频的镜同样可用),' +
  '用 set_voice_anchor_from_shot 从那一镜选定声线,再出其余镜。get_pipeline_status 的 native_voice_anchor 会列出还没锁的' +
  ' unanchored_speakers 和锁之前出的、需要重出的 stale_shots。' +
  '★世界观概念图=默认必做(提升整剧一致性、很多第三方平台漏做这步):分镜后默认调 generate_world_concept,' +
  '仍走报价确认流程(告知客户预估点数、确认再扣)——不静默扣费、也别跳过。' +
  '★★【色彩脚本】generate_color_script 统一全片调色,分镜后、出帧前做;文本步无 quote_*,按用量后付。' +
  '进度自检看 get_pipeline_status 的 generate_color_script,review_storyboards 会报色彩脚本缺口。' +
  '重新生成默认替换同作用域上一次 AI 生成的套;所有 active 的行都会参与注入,一集挂了多套先 get_color_scripts 看清,再 set_active_color_scripts 只留一套(或 delete_color_scripts)。' +
  '★动作模板为可选实验:generate_motion_templates(动作模板提取)仅客户明确要求时在分镜后调用,文本步按用量后付。' +
  '首尾帧默认不注入动作模板;缺模板无需补做,不阻碍出图、出视频或成片。视频模板可能被裁剪,不承诺送达或增益。' +
  '★场景 Bible(每场景详细设定)顺序在**场景图片出图之后**——据出好的场景图完善(MCP 暂无此工具、在官网做);' +
  '别在出场景图前做场景 Bible。' +
  '★音频默认用视频原声(use_clip_audio 默认开、跳过 TTS 直接用 AI 视频自带声):' +
  '建剧/改设定时 AI 应主动告知客户「默认用视频原声,如需 TTS 配音把 use_clip_audio 设 false」,让客户选。' +
  '★图片模型默认 ChatGPT Image 2.5 Flare(gpt-image-2.5-flare·整剧统一画风):create_drama/update_project_settings 的 image_model 设,不传即默认它;' +
  '可选 gpt-image-2.5-sunburst(同价·中文字形与细节更准)/gemini-3.1-flash-image(香蕉2·71点)/gemini-3-pro-image(香蕉Pro·更精细·175点)/' +
  'gemini-3.1-flash-lite-image(香蕉2 Lite·便宜·31点)/doubao-seedream-5-0-260128(Seedream5.0);generate_frames 可临时覆盖某次。' +
  '★2.5 按输入量计费(基础11点+每张参考图18点),香蕉/Seedream 是一口价——参考图多的镜头要把这笔算进预算。' +
  '★视频引擎四选一(drama级·AI 建剧时必须主动按剧选型引导并给价差让客户定):' +
  '【选型决策树】★先调 get_production_menu:' + MODEL_AVAILABILITY_NOTE + ';菜单里不可用的模型别推荐。①写实真人剧→seedance-2.5(指令遵循/人脸细节最强·价格基准 720p=1×),预算敏感可 hailuo-3(约1/3成本·720p 约0.33×·强保真编辑·可出2K·但单镜约6分钟);★选定引擎后在 create_drama / update_project_settings 显式传 video_engine(取菜单里该题材可用的那个)——不传时平台只按画风兜底盖章,不保证落在菜单可用的引擎上;' +
  '②风格化/动画/3D卡通剧·空镜·产品镜→wan3.0(约4折·720p 约0.4×·最长30秒·最短2秒计费·单镜约2分钟),赶交付用 wan3.0-prime(720p 约0.6×·约1分钟);★价格一律按相对倍数讲(以 seedance-2.5 720p 为 1×),要给客户绝对点数先调 quote_* 报价;' +
  '③★写实真人剧绝不选 wan3.0/prime——WAN 输出侧真人脸审核在 720p+ 一致拒、重试救不回;' +
  '④★★叙事剧(有对白、讲连贯故事、镜头节奏要稳的)慎选 wan3.0/prime:WAN 会在**单个分镜片内自行换机位硬切**' +
  '(实测 11/12 镜有镜内跳切,对照 seedance-2.5 仅 1/6、hailuo-3 为 0/5),成片观感是「一个镜头里画面跳来跳去、切太快」;' +
  '这是厂商指令遵循弱、提示词层拦不住(我方负向约束早已在其中且实测无效),事后只能换引擎重生。' +
  'WAN 适合镜头本就短平快的风格化/空镜/产品镜;要稳定单镜叙事请选 seedance-2.5 或 hailuo-3。生成后可用 scan_intra_shot_cuts 核查;' +
  '④b★★对白密集剧慎选 hailuo-3(与上一条的「镜内自剪」是两回事,这条讲**说不说得全台词**):' +
  '原生音频引擎会念到镜头结束就停、也会自说自话,实测「台词没念完整」占比 hailuo-3 **50%**(26 镜,均为 8-30 原生音频修复之后所生成,故是引擎本身)、' +
  'seedance-2.5 **23%**(294 镜);wan3.0 该维度**样本不足未测**(26 个样本全在同一修复之前,修复后仅 2 镜)——不要据此认为 WAN 差。' +
  '客户报「话没说完」时先跑 scan_dialogue_coverage 分族,别默认去加长镜头(实测镜长够的镜里仍有 32% 没念全);' +
  '⑤★镜长控制(所有引擎通用,WAN 上尤其明显):单镜保持 3~5 秒。镜头越长模型自由发挥空间越大——' +
  '实测一个 16 秒单镜(邻镜都是 3~5 秒)在片内换了 4 次场景、人物中途消失 4 秒后又从画面边缘长出来,' +
  '客户看到的就是「凭空多出一个人」。要长表演请拆成多个短镜再靠帧链衔接,别写 15 秒以上的单镜;' +
  '【分辨率决策】草稿/迭代期:WAN 剧 480p(约0.2×最省)、其余 720p;成片交付:seedance 剧 720p(要高清交付选 1080p,约 720p 的 2.5 倍)、hailuo-3 剧 1080p(=2K·约0.53×)、WAN 剧 1080p(约0.8×);hailuo-3 无独立 480p 档(选了也按 768P 计费);' +
  'create_drama/update_project_settings 的 video_engine/video_resolution 设,★都必须在出视频前定——切换不回溯已生成镜头,同剧混用会画风/身份漂移。' +
  '★图片生成慢≠失败:每张几十秒~数分钟、整集可能十几分钟,轮询 get_storyboards 看 frame_status——pending=还在生成(耐心等、别重复调 generate_frames 白花钱)、ready=完成、failed=没出成(对客户转述用 frame_status_label,如「未通过质检」,别说「失败」)。' +
  '★改某一镜画面 / 换定妆图后要让新图生效,走**单镜重生 generate_shot_frame**(平台自动带该镜身份锚·场景道具参考·画风锚,保全片一致);' +
  'generate_frames 只批量补「缺帧」的镜、已有首帧的镜跳过(正常、不是"拒绝")。★首帧出完调免费的 tail_frame_plan 看哪几镜要独立尾帧,再 frame_type=last_frame 批量补。换定妆图(set_character_portrait)后响应里的 stale_frames 就是被旧图污染、需逐镜重生的镜。' +
  '★绝不用外部工具自制首尾帧再 upload_shot_frame 来"改画面"——外部图无身份锚/画风锚,人物·服装·画风必漂,那才是废片根源;upload_shot_frame 只用于客户自有真实素材。' +
  '③【可选增强·AI 主动提示客户·报价确认才做】美术圣经生成/视觉锁抽取/场景组/口型/海报/音效/配乐/字幕翻译——' +
  '这些提升一致性/质量、大多收费。★AI 应主动告知客户这些可做并给报价' + MODE_DECIDES('跑不跑') + ';既不默默跳过、也不擅自扣费。' +
  '★两条锁定纪律:①**画幅比例**在 create_drama 即定、drama 级锁定,之后所有出图/出视频/成片都用它、**别中途改**' +
  '(改了已生成内容画幅会不一致、漂移);不设默认 9:16;Seedance 2.5 剧可用自由宽高比(数值,如 2.35),限制见 create_drama 的 aspect_ratio 说明。②**拆镜每镜 5-7 秒是对 AI 出视频优化的正常时长**(动作镜例外:按节拍约 4 秒写 2~3 拍,短也正常),' +
  '别因「镜偏长」误判就重拆——generate_storyboards 会**替换整集所有分镜**、已出图白费,已有分镜后端会拦、需 confirm_replace。' +
  '★改写保真(默认 auto 智能路由):set_script 的原稿**本身已是剧本形态**(场景头/对白行结构)时,rewrite_script 自动走两步保真——' +
  '客户台词逐句由机器闸锁定(丢一句即内部拒收重做)、AI 绝不加戏;剧作缺口(钩子/情感锚点)不自动补,写进 get_script 返回的 dramaturgy_suggestions' + MODE_DECIDES('采不采纳') + '。' +
  '原稿是小说/大纲则自动走创作型改写(AI 铺钩子造情感点),两种客户各得其所、无需手动切换。' +
  '要覆盖默认用 update_project_settings 的 rewrite_pipeline(auto/two_pass/single_forced)与 fidelity_enforce(1=保真硬闸)。' +
  '客户说「AI 把我的剧本改偏了」时的处置:①确认完整原稿已进 set_script;②rewrite_pipeline 设 two_pass 强制保真后重跑 rewrite_script;' +
  '③客户确认角色外观后用 update_character 的 profile_locked=1 锁定档案,防后续提取覆盖外貌导致定妆图换脸。' +
  '★客户想在**别的 AI 平台**改写剧本(常见诉求:第三方模型评估我方改写"改动太大",客户想自己掌控改动幅度):'+
  '先调 get_script_format_spec 拿平台认可的格式契约(markdown 范本 + 可直接转发给外部模型的 external_prompt + 空白骨架),'+
  '把 external_prompt+范本+客户原稿一起交给那个平台;拿回整理稿后**先调 check_script_format 自查**(免费·纯规则·不调模型),'+
  'errors 清零后有两条出口:【A】adopt_external_script 直接落为可拍稿(我方 AI 不介入·秒级·不计费,前提是外部稿含制作层标注);'+
  '【B】set_script 灌回原稿位 + rewrite_script 走保真两步(外部只做剧情层时选这条,标注由平台补;客户自写的标注在这条路上会被剥掉重写)。'+
  '★别把外部整理稿塞进 edit_rewritten_script(未跑过改写会被 400 拒),也别跳过 check_script_format 直接灌——格式不合规的稿子进来照样被闸拦,白跑一轮。' +
  '★★客户交来的**已经是成品分镜表**(逐镜写了秒数/景别/运镜)时,以上两条都不适用——直接用 import_storyboard_table 建分镜,'+
  '跳过改写与拆镜。走改写那条路会把秒数/景别/运镜/STYLE/文字卡当非剧情内容剥掉(生产实测 8 镜 36 秒→20 镜 109 秒)。' +
  '★两条导入通道都是确定性的——写错了也会原样建进去,所以**先取契约再自检再导**:分镜表走 get_storyboard_table_spec → check_storyboard_table → import_storyboard_table;' +
  '客户自己的工具/表格能导出结构化数据、或让外部 AI 直接产 JSON 时走 get_bulk_import_spec → check_bulk_import → bulk_import_storyboards(只建分镜;角色/场景/道具由 extract_assets 从剧本提取,导入按名字绑定已有的——先 extract 再导)。' +
  '两条导入默认带 auto_complete(后台 AI 补专业字段 + 出图/视频提示词,文本步后付,调用前告知客户):回执 started=true 就用 get_autofill_status 轮询到 done 再 review_storyboards——补全会改镜,先审的 token 会失效。' +
  '用 get_pipeline_status 查进度(按项目类型返回专属步骤)。' +
  '★★【开场方案·建剧后第一件事·免费】先问基本视频参数(项目类型/画幅/集数×每集分钟/题材:写实真人 realistic_human·动漫风格化 stylized·产品空镜 product/原声还是配音),' +
  '再调 get_production_menu 拿**当前可用**的三档套餐(效果说明+实时预估(含文本步)+建议预算+不计入项)讲给客户——别凭记忆推荐模型,某些模型对某些题材会临时不可用,菜单已过滤;' +
  '然后让客户选执行模式(pro 每步自己把控 / auto 一键出片 / custom 选环节托管)、预算 budget_points 与自动追加上限(0/10/20/30/50%):' +
  '**默认建议**预算=所选档的 recommended_budget(不含文本的上界×1.2 再加文本估计)、追加=菜单的 recommended_overrun_pct(30%)——质检重出不在上界里,由追加兜底;建议归建议,最终数字由客户定,客户改了就按客户的。' +
  '把汇总讲清楚、客户明确同意后才调 confirm_production_plan(customer_confirmed:true)——不许替客户确认。' +
  '确认过方案的剧:收费派发前平台复核模型仍可用、报价上界不超过预算×(1+追加%),被拦(402 BUDGET_WOULD_EXCEED / 409 MODEL_UNAVAILABLE)就停下问客户,别自己换模型或调预算。' +
  'confirm 返回 403 PRODUCTION_PLAN_NOT_OPEN = 本剧未开放(灰度),照原流程逐步确认。'

const ETHNICITY_CODES = [
  'east_asian', 'southeast_asian', 'south_asian', 'central_asian',
  'caucasian', 'middle_eastern', 'african', 'latin_american',
  'native_american', 'aboriginal_australian', 'mixed', 'custom',
] as const

// 画幅/分辨率的可选值 —— create_drama 与 update_project_settings **共用同一源**,防两处漂移。
// 与后端发现接口 produce-options.ts 的 ASPECT_RATIO_OPTIONS / VIDEO_RESOLUTION_OPTIONS 键集一致
// (video_resolution 与后端 VIDEO_RES_WHITELIST 钉死;aspect_ratio 后端柔性,这里给同一策展集)。
// 帧类型(与后端 produce-facade.parseFrameParam 同一枚举):整集/单镜出帧共用。
/** generate_bgm 的结构化锁定字段（整集与按幕共用；校验与上限以后端为准）。 */
const BGM_LOCK_FIELDS = {
  mood: z.array(z.string()).max(3).optional().describe('情绪词,最多 3 个,每个 ≤12 字(如 压抑、苍凉)'),
  instruments: z.array(z.string()).max(3).optional().describe('主奏乐器,最多 3 件,每件 ≤16 字(如 古筝、大提琴);人声/环境声会被丢掉'),
  bpm: z.number().min(40).max(160).optional().describe('速度 40~160'),
  tonality: z.enum(['major', 'minor', 'modal']).optional().describe('major 大调明亮 / minor 小调暗色 / modal 调式色彩'),
}
const FRAME_TYPE_ARG = z.enum(['first_frame', 'last_frame', 'both'])

const ASPECT_RATIOS = ['9:16', '16:9', '1:1', '4:5', '4:3', '21:9'] as const
// 自由宽高比(Seedance 2.5 专属·按剧灰度):与后端 lib/free-aspect.ts classifyDramaAspectInput 同口径——
// 数值 / '2.35' / '2.35:1' / '47:20'(分隔符 : x * × /),宽÷高须在 [0.4, 2.5];规范化(两位小数)与组合校验都在后端。
// 这里只挡掉解析不出或越界的值,省一次 400;固定档仍走上面的枚举,旧调用逐字不变。
export const FREE_ASPECT_MIN = 0.4
export const FREE_ASPECT_MAX = 2.5
/** 数值写法 → 宽÷高;解析不出 → null(范围另判)。 */
export function parseAspectNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s)
  const m = /^(\d+(?:\.\d+)?)\s*[:x*×/]\s*(\d+(?:\.\d+)?)$/i.exec(s)
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null
}
const inFreeAspectRange = (raw: unknown) => {
  const r = parseAspectNumber(raw)
  return r != null && r >= FREE_ASPECT_MIN && r <= FREE_ASPECT_MAX
}
const FREE_ASPECT_RANGE_MSG = `自由宽高比的宽÷高必须在 ${FREE_ASPECT_MIN}~${FREE_ASPECT_MAX} 之间`
const ASPECT_RATIO_ARG = z.union([
  z.enum(ASPECT_RATIOS),
  z.number().min(FREE_ASPECT_MIN, FREE_ASPECT_RANGE_MSG).max(FREE_ASPECT_MAX, FREE_ASPECT_RANGE_MSG),
  z.string().refine(inFreeAspectRange, FREE_ASPECT_RANGE_MSG),
])
const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p', '4k'] as const
// 剧级视频引擎(与后端 video-engine-policy 白名单同源;短 id,后端归一化)。
// kling-4.0 为内测引擎:后端按剧灰度(KLING_VIDEO_DRAMAS),未开放的剧传它会 400——那不是调用错误,换回其它引擎即可。
const VIDEO_ENGINES = ['seedance-2.5', 'hailuo-3', 'wan3.0', 'wan3.0-prime', 'kling-4.0'] as const

// 「项目设定页」通用视觉/音频/字幕/转场设定 —— create_drama 与 update_project_settings 共用。
// 后端内部 PUT /dramas 已接受写库,facade 白名单 Wave3 已放行(produce-create-fields.ts)。
// 不含内部产线/成本开关(strict_mode/best_of_n/shoppable/budget_points 等,需产品决策)。
/** update_project_settings 的 color_lut 说明(参数与工具描述共用,防两处漂移)。 */
const COLOR_LUT_DESC =
  '整片调色(终拼时施加,在烧字幕之前,字幕保持原色;不重出视频、不扣费,下次 compose_episode / rerender_episode 生效;' +
  '改了调色平台会自动作废已烤进旧调色的单镜合成片,终拼按新调色重来)。取值二选一:' +
  '① 风格预设名 teal_orange / bleach_bypass / kodachrome / cool_night / warm_natural / high_key_pastel / mono_doc / fashion_film;' +
  '② 客户自带 3D LUT:先 upload_image(file_path=本地 .cube, kind=lut) 上传,把返回的地址填这里——只收本人上传到平台的 .cube,' +
  '外部链接不收;设置时平台会下载校验(须 LUT_3D_SIZE 2~65 的 3D 表,不收 1D 表),坏表当场 400。强度请烘焙进 .cube(平台按满强度施加)。' +
  '③ 客户只有色调参考图、没有 .cube:用 match_color_lut 由平台按参考图生成匹配的 .cube(免费),把返回的 lut_url 填这里(或该工具带 apply:true 直接写入)。' +
  '传 null 清除。当前值见 get_drama 的 color_lut。'

/** 水印元素的出现时段(台标与文字角标共用)。不给 end_s = 常驻全片。 */
const WM_TIMING_FIELDS = {
  start_s: z.number().min(0).max(7200).optional().describe('出现时刻(秒,成片时间轴),默认 0;要给就必须同时给 end_s'),
  end_s: z.number().min(0.1).max(7200).optional().describe('消失时刻(秒);不给 = 常驻全片'),
  fade_s: z.number().min(0).max(10).optional().describe('淡入、淡出各多少秒,默认 0(超过半个时段按半个时段算)'),
}
/** 文字角标元素(set_drama_watermark 的 title / handle)。 */
const WM_TEXT_ELEMENT = z.object({
  text: z.string().min(1).max(60).describe('角标文字(1~60 字)'),
  font: z.enum(['brush', 'gothic']).optional().describe('brush=毛笔楷(片名默认) / gothic=得意黑(署名默认)'),
  vertical: z.boolean().optional().describe('竖排(一字一行);片名默认 true,署名默认 false'),
  font_size: z.number().int().min(8).max(200).optional().describe('字号 px(720p 基准);片名默认 46,署名默认 30'),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional().describe('#RRGGBB,默认白'),
  opacity: z.number().min(0).max(1).optional().describe('不透明度 0–1,默认 0.92'),
  gravity: z.enum(['NorthEast', 'NorthWest', 'SouthEast', 'SouthWest']).optional().describe('角落;片名默认 NorthEast 右上,署名默认 SouthWest 左下'),
  margin_x: z.number().int().min(0).max(400).optional().describe('距左右边 px(720p 基准)'),
  margin_y: z.number().int().min(0).max(400).optional().describe('距上下边 px(720p 基准)'),
  line_spacing: z.number().int().min(0).max(100).optional().describe('行距/字距 px(720p 基准)'),
  ...WM_TIMING_FIELDS,
})

const PROJECT_SETTINGS_FIELDS = {
  // 剧级输出语言：改写 / 分镜 / 审计理由 / 摘要等面向观众与创作者的文本，以及 Whisper 转写语言都按它走。
  // 不设 = 按剧本文字自动推断（汉字 → zh-CN、假名 → ja、谚文 → ko、拉丁字母 → en；西/葡/法靠字母分不出，要显式设）。
  output_language: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'pt-BR', 'fr']).nullable().optional()
    .describe('剧级输出语言(对白/旁白/描述/审计文案/转写语言)。不传=保持现状;null=清除、回到按剧本文字自动推断;' +
      '非中文剧、尤其西/葡/法语剧务必显式设(字母分不出语种)'),
  creative_contract: z.object({
    version: z.literal(1),
    speech: z.enum(['unspecified', 'forbidden', 'required']).optional(),
    music: z.enum(['unspecified', 'forbidden']).optional(),
    pacing: z.enum(['unspecified', 'quiet']).optional(),
    ambient: z.enum(['normal', 'minimal']).optional(),
  }).strict().nullable().optional().describe('客户明确创作约束：speech=forbidden 禁止对白/旁白/演唱，music=forbidden 仅禁止本片输出混入配乐（允许生成/保存/选择音乐素材），pacing=quiet 保持平静节奏，ambient=minimal 原声视频人声干净、环境音极轻、无底噪（客户嫌原声底噪/嘶声/嗡鸣大时设；默认 normal 保留自然环境音；只影响之后新出的视频，已出的要重出才生效）。不推断；★整对象替换——改其中一项要先 get_drama 读出现有 creative_contract 把其它键一并带上，否则被清掉；null 清除，省略保持。环境声/音效不受禁止人声影响。'),
  // drama 级图片模型(整剧统一画风):默认 ChatGPT Image 2.5 Flare(v0.9.1558)
  image_model: z.string().optional().describe('图片模型(★drama级·整剧统一画风·默认 ChatGPT Image 2.5 Flare)。可选:' +
    'gpt-image-2.5-flare(默认·基础11点+每张参考图18点)/gpt-image-2.5-sunburst(同价·中文字形与细节更准·慢约5秒)/' +
    'gemini-3.1-flash-image(香蕉2·71点)/gemini-3-pro-image(香蕉Pro·精细·175点)/gemini-3.1-flash-lite-image(香蕉2 Lite·31点)/' +
    'doubao-seedream-5-0-260128(Seedream 5.0)。建剧即定、整剧统一;generate_frames 可临时覆盖某次出图。★各模型实测优劣(一次过率/手部结构/安全拒绝率/画风稳定度)与选型步骤见 get_capabilities_guide(section=model_guide)'),
  // drama 级视频引擎(整剧统一,单镜/批量/场景组/重生全走它;按镜例外入口:quote_videos 的 shot_engines / quote_regenerate_shot_video 的 model / edit_video_shot 的 model)
  video_engine: z.enum(VIDEO_ENGINES).optional().describe('视频引擎(★drama级·整剧统一·AI必须按剧选型主动引导:写实真人剧→seedance-2.5 或降本 hailuo-3(' + MODEL_AVAILABILITY_NOTE + ');风格化/动画/3D卡通/空镜/产品镜→wan3.0(赶交付 wan3.0-prime);写实真人剧绝不选 wan——720p+ 真人脸被厂商审核一致拒;kling-4.0 为内测引擎,只在开放名单内的剧可选,未开放回 400,动作大场面单镜可试):' +
    'seedance-2.5(动漫/风格化剧默认·写实真人剧在该题材可用时也默认它·全能力:帧链/场景组/就地编辑/延长/参考图锚·价格基准 720p=1×) / ' +
    '★不传时平台按画风兜底:动漫/风格化→seedance-2.5;写实/未定画风→seedance-2.5 写实开关开着用它,否则 hailuo-3——这只是兜底盖章,不查菜单的题材可用性,所以按 get_production_menu 选定后要显式传。' +
    'hailuo-3(MiniMax H3:约1/3成本 720p 约0.33×·原生对白与音效·支持2K·单镜约6分钟·支持就地编辑(强保真)与成片续写·关键帧组/时间戳区间暂不可用;编辑/续写输入视频另按秒计费) / ' +
    'wan3.0(WAN 3.0:约4折成本 720p 约0.4×·原生对白与音效·支持1080P·单次最长30秒·最短2秒计费·支持就地编辑(强语义)与成片续写·关键帧组/时间戳区间暂不可用;★写实真人720p+可能被厂商审核拒绝,风格化/动画剧适用;★★会在单个分镜片内自行换机位硬切(实测11/12镜)→叙事剧慎用,详见选型决策树④) / ' +
    'wan3.0-prime(WAN 3.0 高速版:能力同wan3.0·出片约2×·费率为 wan3.0 的 1.5×=720p 约0.6×;镜内自剪同 wan3.0)。' +
    '★必须在出视频**前**设置——切换不回溯已生成的镜头,同剧混用引擎会有画风/身份漂移风险。' +
    '只想给个别镜换引擎别改这里:批量出视频用 quote_videos 的 shot_engines,重出单镜用 quote_regenerate_shot_video 的 model(都只作用于那一次)'),
  // 整剧视觉一致性锚(注入所有出图/视频 prompt,决定跨镜一致)
  cinematography_prompt: z.string().optional().describe('摄影DNA:镜头/镜片/光圈/调色一揽子,注入所有出图/视频prompt,整剧镜头一致。' +
    '★★写**单镜**摄影规格,不要写整部剧的镜头序列:本字段会被原样注入**每一个分镜**,' +
    '写成「航拍大远景开场→中景→跟摇→推近→剪影收尾」这类序列 = 在要求厂商把 5 段机位塞进每个 3 秒镜。' +
    '正确写法举例:「浅景深长焦,黄金时刻光线与体积光,逆光轮廓,冷暖对比」——只描述镜片/光线/调色等全片统一的摄影属性'),
  art_bible: z.string().optional().describe('美术圣经:色调/材质/气质,注入所有生图prompt,统一视觉风格'),
  visual_lock: z.string().optional().describe('视觉锁定:民族外貌/服装约束/禁止元素,最高优先级、无条件注入所有生图prompt'),
  video_style_prompt: z.string().optional().describe('视频风格锁定·正向风格词(前置注入,描述渲染质感/美术)'),
  video_negative_prompt: z.string().optional().describe('视频风格锁定·负向排除词(末尾追加,防风格跳变)'),
  motifs: z.string().optional().describe('视觉母题:反复出现的物件/颜色,逗号分隔(每个应≥3镜复现)'),
  theme: z.string().optional().describe('主题(一句话核心冲突·防跑题);★≠theme_statement,这是UI「主题」框对应的列'),
  // 音频(BGM 源/开关/音量 + 用视频原声)
  bgm_enabled: z.boolean().optional().describe('BGM总开关:false=终拼不混任何BGM,保留视频原声'),
  bgm_source: z.enum(['own', 'clip']).optional().describe("BGM来源:own=自有BGM流水线(默认,抑制裸片BGM);clip=保留视频原生BGM、终拼不叠加"),
  bgm_volume_preset: z.enum(['off', 'low', 'auto', 'high']).optional().describe('BGM音量档:off静音/low轻(-28dB)/auto自适应(默认,静段可闻·对白不压麦)/high强'),
  bgm_volume_db: z.number().optional().describe('自定义BGM音量(dB,负值),覆盖预设档、关自适应'),
  lufs_target: z.number().min(-23).max(-10).optional().describe('成片整体响度目标(LUFS,默认-16;越接近0越响)。终拼母带按它处理,改完需 compose_episode 重新合成'),
  use_clip_audio: z.boolean().optional().describe('用视频原声(★默认开):true/不传=跳过TTS配音直接用视频自带声;false=改回TTS配音。所有类型默认视频原声,建剧时应主动告知客户可切换配音(★直接改成片音频)'),
  // 字幕(烧录/双语/仅译文/位置/边距/动效)
  show_subtitles: z.boolean().optional().describe('字幕烧录总开关:false=不烧字幕轨'),
  subtitle_secondary_lang: z.string().optional().describe('双语字幕第二语言(如 en/ja);设了即双语(需先字幕同步翻译该语言)'),
  subtitle_translation_only: z.boolean().optional().describe('仅显示译文(不显原文)'),
  subtitle_position: z.enum(['bottom', 'top']).optional().describe('字幕位置(默认 bottom)'),
  subtitle_margin_v: z.number().optional().describe('字幕边距 MarginV 像素(与画面边缘距离,默认 80)'),
  subtitle_animation: z.string().optional().describe('字幕动效:fade(默认)/bounce弹跳/typewriter打字机/highlight高亮'),
  // 转场 + 多画幅裁切 + 片头尾卡
  default_transition: z.string().optional().describe('镜头间转场预设(默认 fade;21种+智能)'),
  default_transition_ms: z.number().optional().describe('转场时长 ms(默认 250;短剧 200-400 体感佳)'),
  reframe_mode: z.string().optional().describe('一源多画幅裁切策略'),
  reframe_anchor: z.string().optional().describe('多画幅裁切锚点'),
  cover_card_default: z.string().optional().describe('片头封面卡剧级默认,值是 JSON 字符串,结构同 poster_card_default(拼在成片最前);传空串清空'),
  poster_card_default: z.string().optional().describe('片尾海报卡剧级默认(各集没单独设时回退用它),值是 JSON 字符串:单个对象或数组(多张依次播放),每张 {imageUrl(必填·upload_image 返回的 https 地址或 static/ 路径),fit:"cover"铺满裁切|"contain"留黑边居中,durationMs(默认3500),fadeInMs/fadeOutMs(默认500),qrUrl?,ctaText?,ctaColor?("#RRGGBB"),font?};传空串清空。★只改某一集用 set_episode_poster_card(带校验,填错直接报错),这里填错的项会被静默丢掉'),
}

/** 把友好 ethnicity 枚举 + note 组装成后端认的结构化族裔锁 { code, note? }。 */
function buildEthnicityLock(ethnicity?: string, note?: string): Record<string, unknown> | undefined {
  if (!ethnicity) return undefined
  return ethnicity === 'custom' ? { code: 'custom', note: note ?? '' } : { code: ethnicity }
}

// 中间关键帧候选提示（tail_frame_plan / review_frames 共用一段，判据在后端 shot-keyframe-advice.ts）
const KEYFRAME_ADVISORY_HINT =
  '★响应可能带 keyframe_advisory(只提示,不影响 review_token / 报价):candidates = 动作有多个节点、只靠首尾帧时中段会由模型自由发挥的镜'
  + '(状态变化或关键镜、≥5 秒、引擎 seedance-2.5 / kling-4.0、结构上送得到、还没有中间帧),可选加 1~3 张中间关键帧钉住关键一拍;'
  + '把镜号讲给客户、问要不要加,同意后 plan_shot_keyframes(dry_run:true) → 客户确认 → 逐镜 set_shot_keyframes 写入确认的预览(免费;预览不写库,不写入报价会 400) → quote_shot_keyframes → generate_shot_keyframes(首帧要先定稿)。'
  + 'undeliverable = 值得加但结构上送不到视频的镜(场景组 / 续拍 / 2.5 严格接缝,message 是原因),别为它们出中间帧。'
const FIRST_FRAME_NOT_DELIVERED_HINT =
  '★响应带 first_frame_not_delivered 时,列出的镜首帧整集出视频时**不送进视频**(reason=group_unit:场景组不是关键帧组,只送组头首帧,group_head_shot 是组头;' +
  'extension:续拍以上一镜视频为参考),只当审片/接缝的画面参考——花在这些首帧上的点数不进成片画面,与 quote_videos 的 frame_delivery 同一判据,先原样告诉客户。' +
  '关键帧组(Seedance 2.5 引擎)的组员首帧会作为组关键帧送达,不在清单里。'

export function registerProduceTools(server: McpServer, client: StarReelClient) {
  // ---------- 建剧前:列可选项 ----------
  server.tool(
    'list_project_options',
    '列出建剧的全部可选项:项目类型(短剧/广告/MV/品牌片)、画幅比例、视频分辨率、视频引擎(Seedance 2.5/MiniMax H3,带价差与能力差)(带中英标签+说明+默认值)。' +
      '建剧前先调它,把选项给用户挑,再照 key 传给 create_drama。免费。',
    {},
    async () => jsonResult(await client.produceGet('/project-options')),
  )

  // ---------- 建剧 ----------
  // 参数=「项目设定 / 新建项目」页对外能设的全部通用字段(不含内部产线开关)。
  // 尤其 setting_brief(世界观 Brief)与 ethnicity:它们是全链 ERA LOCK / 族裔单一真相源,
  // 建剧时设好,下游剧本改写·分镜·所有出图都据它约束——不设则按剧本语言自动推断(旧行为)。
  server.tool(
    'create_drama',
    '新建一部短剧(剧壳)。★强烈建议建剧时一并设好基础项目设定——project_type/setting_brief(世界观·ERA LOCK)/' +
      'ethnicity(族裔)/画幅分辨率,以及一致性锚(cinematography_prompt/art_bible/visual_lock)。这些全免费、' +
      '是驱动全链一致性的地基;只传 title 建空壳会让后续所有生成跑偏、返工重花钱。' +
      '按 total_episodes 自动建 N 空集,返回 drama_id 与各集 episode_id。免费。' +
      '★Seedance 2.5 剧的画幅可设自由宽高比(如 2.35),限制与灰度口径见 aspect_ratio 参数说明。',
    {
      title: z.string().describe('剧名'),
      total_episodes: z.number().int().min(1).max(200).optional().describe('集数(默认 1),自动建 N 个空集'),
      genre: z.string().optional().describe('题材,如 都市/悬疑/古装'),
      style: z.string().optional().describe('风格描述'),
      description: z.string().optional(),
      aspect_ratio: ASPECT_RATIO_ARG.optional().describe('画幅比例(默认 9:16 竖屏短剧;固定档 ' + ASPECT_RATIOS.join(' / ') + ')。★drama级锁定:建剧即定、之后所有出图/出视频/成片都用它,别中途改(改了已生成内容画幅不一致、漂移)。' + FREE_ASPECT_NOTE),
      video_resolution: z.enum(VIDEO_RESOLUTIONS).optional().describe('视频分辨率(默认 720p;成本随分辨率上升)。按引擎选:' +
        '倍数以 seedance-2.5 720p 为 1×,实价以 quote_* 报价为准。seedance-2.5 在售 480p/720p/1080p(约 0.45×/1×/2.5×,无 4K);hailuo-3 选 720p(=768P 约0.33×)或 1080p(=2K 约0.53×),无独立 480p 档;' +
        'wan3.0/prime 三档全售(wan3.0 约 0.2×/0.4×/0.8×,prime 约 0.3×/0.6×/1.2×)。草稿迭代用低档,成片交付才上高清'),
      setting_brief: z
        .string()
        .optional()
        .describe(
          '世界观 Brief:一段话锁定语言/文化/时代/地点,作为 AI 强制约束(ERA LOCK),' +
            '影响剧本改写·分镜·所有出图。不设则按剧本语言与文化自动推断。' +
            '★别把具体的生物、天体、物件写进来:这里的文字会被注入**每一张**空景基板(场景图、场景变体图),' +
            '包括回忆场景与不同时段的场景——写进一个具体元素,所有场景基板都会画出它。只写世界观层面的约束' +
            '(时代、地域、文化、技术水平、整体基调),具体元素写进出现它的那几镜的分镜。',
        ),
      ethnicity: z.enum(ETHNICITY_CODES).optional()
        .describe('全剧角色族裔锁(单一真相源)。不设=按剧本自动推断;custom 时用 ethnicity_note 写自由描述'),
      ethnicity_note: z.string().optional().describe("ethnicity='custom' 时的自由文本(如 北欧/波斯);其余取值忽略"),
      project_type: z.enum(['drama', 'ad', 'mv', 'brand_film']).optional()
        .describe('项目类型(默认 drama)。ad=广告(改写走 ad_script_rewriter);mv=音乐(走歌词→故事→剧本子流程);brand_film=品牌微电影(默认16:9)'),
      rewrite_mode: z.enum(['standard', 'director']).optional().describe('AI改写深度(★默认 director):director=只做格式规范化与最小可拍性修正,不擅自补台词补动机;standard=按商业短剧剧作律优化,会主动加戏'),
      rewrite_pipeline: z.enum(['auto', 'two_pass', 'single_forced']).optional().describe('改写流水线:auto(默认,按原稿形态智能路由——剧本形态走两步保真,小说/大纲走创作改写)/two_pass(强制两步保真,客户自带成熟剧本必选)/single_forced(强制单步创作)'),
      fidelity_enforce: z.number().int().min(0).max(1).optional().describe('1=改写保真硬闸:丢台词/丢人物/丢动作节拍直接拒收重做(客户要求逐句保留时开)'),
      director_style: z.string().optional().describe('导演风格包 key'),
      ...PROJECT_SETTINGS_FIELDS,
    },
    async (args) => {
      const { ethnicity, ethnicity_note, ...rest } = args
      const body: Record<string, unknown> = { ...rest }
      const lock = buildEthnicityLock(ethnicity, ethnicity_note)
      if (lock) body.ethnicity_lock = lock
      return jsonResult(await client.producePost('/dramas', body))
    },
  )

  // ---------- 灌本(原始内容) ----------
  server.tool(
    'set_script',
    '给某一集设置**原始剧本**(content)。这是 AI 改写的输入,不是最终可拍稿。免费。' +
      '梗概/大纲/自己写好的成品稿都放这里,设完**必须调 rewrite_script 做 AI 改写**——' +
      '不能跳过改写直接把稿子贴进 edit_rewritten_script(会被拒)。' + WORKFLOW_HINT,
    {
      episode_id: z.number().int().positive(),
      script: z.string().min(1).describe('该集的原始剧本文本(原稿)'),
    },
    async ({ episode_id, script }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/script`, { content: script })),
  )

  // ---------- AI 改写 / 审阅 / 改稿 ----------
  server.tool(
    'rewrite_script',
    'AI 改写:把原始剧本改写成可拍稿(读 content → 写 script_content)。按项目类型自动选改写 agent' +
      '★保真自动路由:原稿已是剧本形态时自动走两步保真(台词逐句机器锁定、AI 不加戏,剧作缺口进 dramaturgy_suggestions' + MODE_DECIDES('采不采纳') + ');原稿是小说/大纲则走创作型改写。' +
      '(广告走 ad 改写;MV 不走标准改写会被拦)。后台异步(分钟级),文本步按 token 后付、不欠费,无需报价。' +
      '完成后用 get_script 审阅、edit_rewritten_script 改稿。' +
      '★典型耗时 2~4 分钟(生产实测 ≈169 秒)。**60 秒内查不到结果是正常的,不是失败**——' +
      '用 get_run_status 判断还在不在跑,别急着重发。' +
      '★★**本工具是"从原稿整篇重来",不是"再改一版"**:已有可拍稿时重跑会把当前稿连同已做的所有修正' +
      '一起覆盖,而且新一版**不保证保留旧版已经改好的地方**(生产三版实测:上一版拆好的长旁白段下一版又' +
      '合回去、上一版正确的年代服装下一版漂走)。响应里的 overwrites_existing_script=true 就是这个意思。' +
      '所以**首次改写成功之后,后续所有修改一律用 edit_rewritten_script 点改**——免费、秒级、只动指定的' +
      '那几场,其余逐字不变,结果确定不抽卡;只有"要一个完全不同的版本"才重跑本工具。' +
      '误重跑后用 get_script(include_previous=1) 取回上一版。' + WORKFLOW_POINTER,
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/rewrite`)),
  )
  server.tool(
    'get_script',
    '读某一集的原始内容 + AI 改写后的可拍稿 + 改写状态 + dramaturgy_suggestions(两步保真模式下 AI 识别到但未自动补的剧作缺口——钩子/情感锚点;采纳与否' + MODE_DECIDES('') + ',忽略不影响产线)。免费。' +
      '★改稿工作流:先用本工具取回 rewritten_script 全文 → 只改客户要改的那几场 → 用 edit_rewritten_script 提交(不要重跑改写)。' +
      'previous_script_available=true 表示有上一版快照;传 include_previous=1 可取回上一版全文(误重跑/改坏了的回捞路径,默认不带以免响应翻倍)。' +
      '★rewrite_additions(永不为 null,先看 status):checked=本集走两步保真改写(剧本形态原稿,或剧级 rewrite_pipeline=two_pass),清单是真实结果、空数组=没有新增;' +
      'not_applicable=走创作型改写(小说/大纲原稿或 single_forced),加旁白是本职不追溯;not_rewritten=还没改写;unknown=判断不了,原因看 reason。' +
      'checked 时逐行点名改写稿里**原稿没有**的声音行(added_voice_lines:旁白/台词/OS/字幕,会被配音念出来)' +
      '与剪辑指令(edit_directives:硬切/叠化/转场等,镜间转场归平台转场字段管)。非空就逐条处置' + MODE_DECIDES('保留还是删') + ',不要的用 edit_rewritten_script 删掉;原稿已定稿的客户通常不要这些新增。',
    {
      episode_id: z.number().int().positive(),
      include_previous: z.boolean().optional().describe('取回上一版可拍稿全文(previous_script 快照)。默认 false;改坏了或误重跑时用'),
    },
    async ({ episode_id, include_previous }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/script${include_previous ? '?include_previous=1' : ''}`)),
  )
  server.tool(
    'edit_rewritten_script',
    '★改稿的**首选通道**:改 AI 改写后的可拍稿(写 script_content)。免费、秒级、结果确定不抽卡——' +
      '**改写成功一次之后,所有修改都走这里,不要重跑 rewrite_script**(那是从原稿整篇重来,当前稿的修正全丢、' +
      '已改好的地方会退回去)。' +
      '★怎么点改(三步,别跳):① get_script 取回 rewritten_script **全文**;② **只改要改的那几场**——' +
      '目标场次内改动词句/拆场/删挂错的 motif/补 [SFX]/移器物到 [道具] 行,其余场次连标点都逐字照抄;' +
      '③ 把改完的**整篇**提交本工具(本工具是全文覆盖,所以未改动部分必须原样带回,不能只发片段、也不要让模型' +
      '"顺手重写"没让它改的场)。典型可点改的问题:场次太长要拆、台词跨镜断句、时段/年代写错、' +
      'motif 挂在没有该元素的场、[角色档案] 服装段混进手持器物、缺 [SFX]/[BGM] 标注。' +
      '只用于修改 AI 改写产出的稿;本集还没跑过 rewrite_script 时会被 400 拒——这不是绕过改写的通道,' +
      '别把自己写好的剧本直接贴进来。改坏了可用 get_script(include_previous=1) 取回上一版。免费。',
    {
      episode_id: z.number().int().positive(),
      script: z.string().min(1).describe('改好的可拍剧本(覆盖 AI 改写稿)'),
    },
    async ({ episode_id, script }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/rewritten-script`, { script_content: script })),
  )

  // ---------- 外部平台改写的对接面(格式契约 + 回填前自查,都免费) ----------
  server.tool(
    'get_script_format_spec',
    '取本平台**认可的剧本格式契约**:markdown 范本全文 + external_prompt(可整段转发给任意外部 AI 的任务提示词) + skeleton(带 〈…〉 占位的模板) + filled_example(填好的成品对照)。免费·静态·不扣费。' +
      '★范本 v2 起把**制作层标注**全写进去了([角色档案] 六段格式/[外貌] 行首标记/[道具]/[SFX][BGM][VFX]/motif/场景头第四段光线/文末元信息)——'+
      'v1 只写剧情层,外部 AI 因此产不出完整稿、反复过不了自检。转发时**务必把 filled_example 一起给**:LLM 的格式正确率靠可模仿的完整样例,不靠规则条文。' +
      '★什么时候用:客户想自己掌控改写幅度、要拿到别的 AI 平台去改写、或反馈"你们的 AI 把我的剧本改动太大"时。' +
      '★两条出口(先问客户要哪条,这决定外部 AI 要不要写标注):' +
      '【A 直接采用】外部 AI 产出**含制作层标注**的完整稿 → check_script_format 全绿 → adopt_external_script 直接落为可拍稿,'+
      '我方 AI 完全不介入、秒级、不计费,客户写的 [角色档案] 原样生效。适合已经把外部 AI 调顺、要求零改动的客户。' +
      '【B 送 AI 改写】外部 AI 只产出剧情层(**不要写任何标注**) → set_script 灌回原稿位 → rewrite_script 走保真两步补标注。'+
      '★B 路径下客户自己写的标注**会被 G1 剥掉重写**,等于白写——所以选 B 就要明确告诉外部 AI 别写标注。' +
      '★怎么用(三步):① 本工具取 external_prompt + filled_example + markdown,连同客户原稿一起交给那个平台;' +
      '② 拿回整理稿先用 check_script_format 自查,errors 清零;③ 按出口 A 调 adopt_external_script,或按出口 B 调 set_script + rewrite_script。' +
      '★契约内容含:场景头三段格式/地点命名律/环境首句三要素/角色首次出场外貌行/声音行前缀/单行台词长度/禁写运镜与片尾标记,' +
      '以及"台词逐句保留·人物不许丢·动作节拍不许丢·不许加戏"四条保真要求(已写进 external_prompt)。',
    {
      drama_title: z.string().optional().describe('仅用于范本抬头,不影响格式契约本身'),
      episode_number: z.number().int().positive().optional().describe('仅用于范本抬头'),
    },
    async ({ drama_title, episode_number }) => {
      const q = new URLSearchParams()
      if (drama_title) q.set('drama_title', drama_title)
      if (episode_number) q.set('episode_number', String(episode_number))
      const qs = q.toString()
      return jsonResult(await client.produceGet(`/script-format/spec${qs ? '?' + qs : ''}`))
    },
  )
  server.tool(
    'check_script_format',
    '**回填前的格式自查**:把一段剧本正文按平台判据跑一遍,逐条返回问题。免费·纯规则·不调模型·不落库·可反复跑。' +
      '★errors = 系统会**无条件拒收**的(空/过短/无场景头/含运镜词/含片尾编辑标记),必须清零再灌;' +
      'warnings = 默认只告警(strictOnly=true 的那几条在项目开启严格模式后会变成拒收):场过长过短/无声音行/单行台词超上限/场景头缺段/场号跳号/'+
      '[角色档案] 段数不对/写了档案却缺 [外貌] 行/说话人位混写年龄身份。' +
      '★placeholder_left(残留 〈…〉 模板占位符)算 **error**:系统闸不查它,但占位符会原样落进正文被当画面内容,比被拒更糟。' +
      '★场长按**剧情层**字数算([角色档案]/[外貌]/[道具]/[SFX] 等标注行不计入)——写全标注不会把场撑超 120 字,别为了过闸去删标注。' +
      '★典型用法:外部 AI 整理完 → 本工具自查 → 把返回的 message 清单原样发回那个平台让它"只修这些点、其余逐字照抄" → 再查一遍 → 全绿后 set_script。' +
      '★它只查**格式**;台词是否逐句保留、人物有没有丢这类保真判据要等 rewrite_script 时由平台对着原稿判(本工具没有原稿侧输入)。',
    { content: z.string().min(1).describe('要检查的剧本正文(一次一集,上限 3 万字)') },
    async ({ content }) => jsonResult(await client.producePost('/script-format/lint', { content })),
  )

  server.tool(
    'import_storyboard_table',
    '【已有分镜表时用这个】把客户**做完的分镜表**直接建成分镜，跳过改写与拆镜——中间没有任何 agent。免费。' +
      '★三步走，别直接导：① get_storyboard_table_spec 取范本（景别/运镜白名单、正文落点、字卡语法、外部 AI 提示词）；' +
      '② check_storyboard_table 自检到 errors 清零、逐条看 warnings（缺秒数/景别没认出/没画面叙述都会原样建进去）；③ 再调本工具。' +
      '★什么时候用:客户交来的不是剧本而是成品分镜表(逐镜写了秒数/景别/运镜,常见于给电视台/品牌方的样片)。' +
      '走 set_script→rewrite_script→generate_storyboards 那条路会把这些制作参数当非剧情内容剥掉' +
      '(生产实测:8 镜 36 秒的表跑完变成 20 镜 109 秒,STYLE 块与数据卡全丢),所以这类客户必须走本工具。' +
      '★声明格式(每镜一行,字段用 | 或全角 ｜ 分隔):`[镜 001 | 4s | 微距 | 固定]`,' +
      '也认客户已有的加粗写法 `**镜 001 ｜ 4″ ｜ 微距 ｜ 摄影机固定不动**`(不必让客户重打一遍)。' +
      '顺序 = 镜号|秒数|景别|运镜|标记;标记 `不切` 表示该镜绝不可再拆、`★` 表示关键镜;' +
      '运镜的「横移」映射 tracking、「摇」映射 pan(两者在反光面上的倒影行为不同,别混)。' +
      '`[字卡 9s] 行一 | 行二` 会建成卡镜(成片层直接渲黑底卡,不出图不出视频;字号偏小用 set_card_shot_style 调档位)。' +
      '★道具:`[道具] 名A、名B` 行按**本剧道具库里的道具名**绑定 prop_ids,正文里完整出现的道具名也自动绑;回执 prop_names_unresolved 列出没绑上的名字(先建道具再导,或改名)。' +
      '★机位/站位/朝向/衔接(可选,原稿写了就照抄,没写别编):声明里加一段机位(侧拍/俯拍/仰拍/鸟瞰/过肩/反打/主观,如 `[镜 004 | 4s | 近景 | 固定 | 侧拍俯角]`)→ angle;' +
      '声明里加「接」(紧接上镜)或「切」(硬切)一段 → continuity_intent,来源记 author、压过系统推断;' +
      '正文 `[站位] 角色名 画左 面朝右;角色名 画右 面朝左` → character_positions / facing_directions(只给绑到本镜画面的角色落值;同场没写的镜由系统按已写朝向补齐)。' +
      '不写这些的话 angle 为空、站位朝向只能靠推断,同场人物左右与机位容易镜镜乱跳。' +
      '回执 camera_angle_shots(落了机位的镜号)、blocking{shots, unresolved:[{shot_number,name,reason}]}(reason: no_character_name=行里没有本剧角色名 / not_in_shot=该角色没绑到本镜 / no_direction=没认出方位词)、continuity_intent_marks(作者标记,首镜的 applied=false)。' +
      '★不传 content 时读本集「原始内容」。没有任何逐镜声明会被 400 拒(那是剧本不是分镜表,请走正常拆镜)。' +
      '★本集已有分镜时返回 409 并告知镜数,确认要替换再带 confirm_replace:true(旧镜转已删除状态、可恢复)。' +
      '秒数/景别缺失的镜照常导入但会在 issues 里列出——系统不替客户猜,猜错一个秒数就是成片时长错。' +
      '★★先核绑定、再补全:autofill 跑完之后再重导,补全结果作废、要重新付费。拿不准角色/道具/场景能不能按名字绑上时,' +
      '传 auto_complete:false 导入 → 对照**客户原稿**逐镜核对 get_storyboards 的 character_ids / scene_id / prop_ids' +
      '(回执 props_possibly_unbound 列出画面里像有物件、却一个道具都没绑的镜) → 用 update_shot 补绑 → 确认无误再 quote_autofill / autofill_storyboards。' +
      '导入后才发现漏绑也用 update_shot 补(prop_ids / character_ids),**不要整集重导**。' +
      '★导入后**默认自动补全**(auto_complete,跟随剧目「自动补齐辅助资产」开关、默认开):同一后台批次给全镜 AI 填空专业字段' +
      '(镜头意图/节拍/潜台词/J-L cut/声线等,只填空)并把每镜由平台拼的基础描述扩写成完整出图/视频提示词——客户导完即可出图。' +
      '文本步按 token 后付,**调用前告知客户**;只想导入不补传 auto_complete:false(**代价:不会生成构图契约**——可见人数、主体是人物/局部/道具、景别都只能靠文字推断,手部插入镜和画外配音镜容易被当完整人物出图和审核;回执 contract_coverage 列出缺几镜**并给出当前可行的补法,以它的 note 为准**——契约自动补全开着时是调 autofill_storyboards)。回执 auto_complete.started=true 后' +
      '用 get_autofill_status 轮询到 done(每镜数十秒)**再** review_storyboards——补全会改镜,先审查的 token 会失效。',
    {
      episode_id: z.number().int().positive(),
      content: z.string().optional().describe('分镜表全文;不传则用本集「原始内容」'),
      confirm_replace: z.boolean().optional().describe('本集已有分镜时必须显式传 true 才替换'),
      auto_complete: z.boolean().optional().describe('导入后自动补全(专业字段 + 每镜出图/视频提示词;文本步后付)。不传=跟随剧目开关(默认开);false=只导入'),
    },
    async ({ episode_id, content, confirm_replace, auto_complete }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/import`,
        { ...(content ? { content } : {}), ...(confirm_replace ? { confirm_replace } : {}), ...(typeof auto_complete === 'boolean' ? { auto_complete } : {}) })),
  )
  // ---------- 分镜表直通道的格式契约 + 导入前自检（都免费、纯函数、不落库） ----------
  server.tool(
    'get_storyboard_table_spec',
    '取本平台**认可的分镜表格式契约**：markdown 范本全文 + external_prompt(可整段转发给任意外部 AI 的任务提示词) + skeleton(〈…〉占位骨架) + filled_example(成品对照) + checklist + shot_types(景别白名单) + movements(运镜白名单与认得的中文写法)。免费·静态·不扣费。' +
      '★什么时候用:客户手上是成品分镜表(逐镜秒数/景别/运镜)、或想让外部 AI/自己的工具把镜头设计整理成我们认的格式时——**在 import_storyboard_table 之前**先调它。' +
      '★契约要点:一镜一行 `[镜 001 | 4s | 特写 | 固定]`(加粗式/全角竖线/繁体也认);景别与运镜只认白名单里的词(写别的会留空);声明之后的正文=画面叙述(至少一行,否则出不了图)+ `角色名：台词` + [SFX:]/[BGM:]/[VFX:] 标注;' +
      '整屏文字用 `[字卡 9s] 行一 | 行二`;STYLE/NEG 全片风格块**不写进表**(写进项目设定);`## 非场景标题` 会结束当前镜。' +
      '★可选的机位段(侧拍/俯拍/仰拍/过肩/反打…)、衔接段(接/切)与正文 `[站位] 角色名 画左 面朝右` 行:原稿里有就让外部 AI 照抄,能显著减少同场人物左右站位、机位乱跳。' +
      '转发给外部 AI 时**务必把 filled_example 一起给**:格式正确率靠可模仿的完整样例。',
    {
      drama_title: z.string().optional().describe('仅用于范本抬头,不影响契约本身'),
      episode_number: z.number().int().positive().optional().describe('仅用于范本抬头'),
    },
    async ({ drama_title, episode_number }) => {
      const q = new URLSearchParams()
      if (drama_title) q.set('drama_title', drama_title)
      if (episode_number) q.set('episode_number', String(episode_number))
      const qs = q.toString()
      return jsonResult(await client.produceGet(`/storyboard-table/spec${qs ? '?' + qs : ''}`))
    },
  )
  server.tool(
    'check_storyboard_table',
    '**导入前的分镜表自检**:用导入端点**同一个解析器**跑一遍,返回 errors / warnings / stats / shots(逐镜解析预览:每一镜会变成什么秒数·景别·运镜·标记·正文字数)。免费·纯规则·不调模型·不落库·可反复跑。' +
      '★errors = 导入会 400 的(空 / 没有任何逐镜声明=这不是分镜表)+ 残留 〈…〉 占位符;必须清零。' +
      '★warnings = 导入照常但结果会缺东西的:缺秒数(按 4 秒建)/景别没认出(留空)/运镜没认出(留空)/声明后没画面叙述(出不了图的死镜)/没有场景头(绑不上场景)/数据卡没用字卡语法(不进成片)/单镜>15 秒/STYLE 块/镜号重复/[站位] 行没认出方位词(blocking_no_direction)/第一镜写了接·切(continuity_mark_first_shot)——把 message 清单原样发回外部 AI 让它只修这些点。' +
      '★shots 逐镜预览另带 angle(将落库的机位)、continuityMark(接→continuous/切→cut)、blockingLines([站位] 行数);[站位] 里的名字能不能绑上要看本剧角色表,导入回执 blocking.unresolved 会报。' +
      '★这里绿了,import_storyboard_table 就不会有 issues(同一份代码)。',
    { content: z.string().min(1).describe('分镜表全文(一次一集,上限 6 万字)') },
    async ({ content }) => jsonResult(await client.producePost('/storyboard-table/lint', { content })),
  )

  // ---------- 批量导入 JSON:结构化通道(客户自己的工具 / 表格导出 / 第三方 AI 直接产 JSON) ----------
  server.tool(
    'get_bulk_import_spec',
    '取**批量导入 JSON 的格式契约**:markdown 范本全文 + template(占位符模板,<...> 必须替换) + filled_example(成品对照,可直接照结构填) + external_prompt(转发给外部 AI/自己工具的任务提示词) + checklist + enums(mode/role/char_type/shot_type/action_motion_class 的合法值,与校验器同源) + limits(数组与字段上限)。免费·静态·不扣费。' +
      '★什么时候用:客户能从自己的工具/表格导出结构化数据、或要让外部 AI 直接产出 JSON 一次建好本集分镜时——**在 bulk_import_storyboards 之前**先调它。' +
      '★与 import_storyboard_table(文本一镜一行)的分工:数据本来就是结构化的走 JSON;客户手上是文本分镜表走那条。' +
      '★契约要点:顶层 { mode, episode_meta?, characters?[], scenes?[], storyboards[] };characters[]/scenes[] **只是引用声明、不落库**(角色/场景/道具由 extract_assets 从剧本提取,导入按名字绑定已有的,所以先 extract 再导;道具不是角色,别写进 characters[]);storyboards 按 storyboard_number 去重;' +
      'bound_characters 引用 characters[].name(或本剧已有角色名)、bound_props 引用本剧道具库里的道具名(不传则按正文里出现的道具名自动绑)、scene_ref 引用 scenes[] 的 location+time——引用不到会**静默跳过**;每镜 action/description 至少一个;dialogue 是 `说话人：台词`、别写舞台指示(会被念出来);' +
      'image_prompt/video_prompt 可不填(没填的镜由平台按景别+场景+光线+action 拼基础描述);填了就**逐字照用**,平台不覆盖。frame_visual_contract 是内部帧契约,导入时忽略。',
    {},
    async () => jsonResult(await client.produceGet('/bulk-import/spec')),
  )
  server.tool(
    'check_bulk_import',
    '**导入前的 JSON 自检**:用导入端点**同一份 zod schema** 校验,再把导入路由的"静默行为"变成 warning。返回 errors / warnings / stats(镜数·总秒·角色·场景·mode·promptsToBuild)。免费·不落库·可反复跑。' +
      '★errors = 导入会 400 或会出错覆盖的:不是合法 JSON / schema 不过(逐条带 path,如 storyboards[2].shot_type)/ 镜号重复 + 残留 <...> 占位符;必须清零。' +
      '★warnings = 导入照常但会缺东西或有副作用的:bound_characters/scene_ref 引用不到(静默跳过)/ 没有 action+description(死镜)/ dialogue 含镜头语言(会被念出来)/ 单镜>15 秒 / action_overload(一镜塞了超过时长承载量的独立动作——约 3 秒 2 拍、5 秒 3 拍;一镜一个主要动作,另起的事拆下一镜;多人各做一件事可忽略)/ 镜号跳号 / mode=replace(替换本集全部分镜)/ 全无角色绑定(人物会漂)。' +
      '★这里绿了,bulk_import_storyboards 就能一次过。',
    { payload: z.union([z.string(), z.record(z.string(), z.unknown())]).describe('要检查的 JSON:对象,或 JSON 字符串(客户贴的文本)') },
    async ({ payload }) => jsonResult(await client.producePost('/bulk-import/lint', { payload })),
  )
  server.tool(
    'bulk_import_storyboards',
    '把一份结构化 JSON 一次性建成本集的分镜(按 storyboard_number 去重更新)。**不建角色/场景/道具**——它们由 extract_assets 从剧本提取,导入只按名字绑定已有的(回执 characters_unmatched / char_refs_unresolved 列出没绑上的;先 extract 再导)。免费·确定性·不调 AI。' +
      '★三步走:① get_bulk_import_spec 取契约与成品示例;② check_bulk_import 自检到 errors 清零;③ 再调本工具。' +
      '★mode=merge(默认)保留未提到的镜;mode=replace 替换本集**全部**分镜(旧镜与已生成图/视频归档可恢复、不会自动重挂)——replace' + ALWAYS_ASK('') + '。' +
      '★image_prompt / video_prompt 想自己写就直接写在每镜里,**逐字照用不被覆盖**;没填的镜平台拼基础描述(回执 base_prompts_built 是拼了几镜),导入后可用 get_shot_prompts 读、update_shot 改。' +
      '(frame_visual_contract 是内部帧契约,导入时忽略。)' +
      '★导入后:语速律会抬高装不下台词的镜(回执 speech_duration_raised / speech_duration_overflow)。' +
      '★★先核绑定、再补全:autofill 跑完之后再重导,补全结果作废、要重新付费。拿不准角色/道具/场景能不能按名字绑上时,' +
      '传 auto_complete:false 导入 → 对照**客户原稿**逐镜核对 get_storyboards 的 character_ids / scene_id / prop_ids' +
      '(回执 props_possibly_unbound 列出画面里像有物件、却一个道具都没绑的镜) → 用 update_shot 补绑 → 确认无误再 quote_autofill / autofill_storyboards。' +
      '导入后才发现漏绑也用 update_shot 补(prop_ids / character_ids),**不要整集重导**。' +
      '★导入后**默认自动补全**(auto_complete,跟随剧目「自动补齐辅助资产」开关、默认开):同一后台批次给全镜 AI 填空专业字段(只填空),' +
      '并只给**没填 image_prompt、由平台拼了基础描述**的镜扩写完整出图/视频提示词(客户自己写的绝不覆盖;回执 auto_complete.prompt_shots)。' +
      '文本步按 token 后付,**调用前告知客户**;只想导入传 auto_complete:false(**代价:不会生成构图契约**——可见人数、主体是人物/局部/道具、景别都只能靠文字推断,手部插入镜和画外配音镜容易被当完整人物出图和审核;回执 contract_coverage 列出缺几镜**并给出当前可行的补法,以它的 note 为准**——契约自动补全开着时是调 autofill_storyboards)。回执 started=true 后用 get_autofill_status 轮询到 done **再** review_storyboards。',
    {
      episode_id: z.number().int().positive(),
      payload: z.record(z.string(), z.unknown()).describe('通过 check_bulk_import 的载荷对象:{ mode, episode_meta?, characters?, scenes?, storyboards }'),
      auto_complete: z.boolean().optional().describe('导入后自动补全(专业字段 + 平台拼基础描述的镜写出图/视频提示词;文本步后付)。不传=跟随剧目开关(默认开);false=只导入'),
    },
    async ({ episode_id, payload, auto_complete }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/bulk-import`,
        { payload, ...(typeof auto_complete === 'boolean' ? { auto_complete } : {}) })),
  )
  server.tool(
    'get_autofill_status',
    '查本集后台补全批次(导入 auto_complete / autofill_storyboards 发起的 AI 一键填空)的进度与回执:{ status: running|done|failed|idle, total, done, ok, fail, skipped_no_gap, fields_written_counts, contract_coverage }。免费。' +
      '★回执就是「补全写了什么」的证据:补全写的是内部叙事字段与构图契约,get_storyboards / get_shot_prompts **读不到**,回读看不到变化属正常——看这里的计数即可。' +
      'skipped_no_gap=没有空缺、跳过未调 AI 未扣费的镜数;fields_written_counts=按字段名计的写入镜数(如 {shot_intent: 44});' +
      '导入通道的补全还会给画面里缺站位/朝向的角色补上(只填空,不覆盖分镜表 [站位] 行写的),计数在 facing_directions / character_positions 两项里。' +
      'contract_coverage={total, missing_contract}=本集出图镜数与仍缺构图契约的镜数。只给计数、不给字段内容,把这几个数原样告诉客户。' +
      '★导入带自动补全后必须等 status=done 再 review_storyboards / generate_frames——补全逐镜改写字段,先审查的 review_token 会因内容变化失效。' +
      '每镜数十秒,整集可能十几分钟;轮询间隔 ≥10 秒,别紧轮。status=failed 或 fail>0 时看 fail 数,少量失败的镜可直接 autofill_storyboards 重跑(只填空模式下已补过的镜跳过、不调 AI、不扣费;只有没补过的镜计费)。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/autofill-status`)),
  )
  server.tool(
    'adopt_external_script',
    '【出口 A】把外部 AI 按范本产出的稿子**直接采用为可拍稿**,我方 AI 完全不介入。秒级、不计费。' +
      '★前置硬闸:服务端会先跑一遍格式自检,errors 非空直接 400 并把清单原样返回——先用 check_script_format 改到全绿再调本工具。' +
      'warnings 不拦(与默认宽松模式的 save_script 同尺度)。' +
      '★什么时候用:客户要求「一个字都别改我的稿」、且外部 AI 已经产出含制作层标注的完整稿。' +
      '★什么时候**不要**用:客户只整理了剧情层(没写 [角色档案]/[外貌])——那种稿子直接采用会让下游缺角色档案与外貌锚,' +
      '走出口 B(set_script + rewrite_script)由平台补标注更稳。' +
      '★与 edit_rewritten_script 的分工:那个是**改已有改写稿**的点改通道(没跑过改写会 400);本工具是**首次落稿**的通道,' +
      '专为「稿子在外部做好了」这一种情形开的,不是绕过改写的后门——闸在服务端,过不了就是过不了。' +
      '旧稿会存进 previous_script,采用错了用 get_script(include_previous=1) 回捞。',
    {
      episode_id: z.number().int().positive(),
      content: z.string().min(1).describe('外部 AI 产出并已通过 check_script_format 的完整剧本正文'),
    },
    async ({ episode_id, content }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/script-format/adopt`, { content })),
  )

  // ---------- 提取(角色/场景/道具) ----------
  server.tool(
    'extract_assets',
    '从可拍稿提取角色/场景/道具(一次写三表,是下游一致性的地基)。后台异步,文本步后付不欠费。' +
      '前置:已 rewrite_script 产出改写稿(新项目强制;人物档案从改写稿提取才与剧本、分镜自洽)。' +
      '★分钟级后台任务;用 get_run_status 判断是否还在跑,别拿 60 秒当失败判据。' +
      REVIEW_GATE_HINT('review_script', '改写稿') + WORKFLOW_POINTER +
      '\n★【完成后质检】提取完用 get_characters / get_scenes / get_props 核对档案(名字、外貌、时代)与客户剧本一致;' +
      '定妆图/设定图/场景图/道具图出完后由 review_assets 统一审覆盖与质量。' +
      '\n★【提取时自动出道具图·按张计费】剧级 auto_derive_assets 开着(默认)时,提取完平台会自动给有描述、还没有图的道具逐件出道具图,' +
      '按道具张数计费、不单独报价,回执的 prop_sheets_auto_triggered 是这次自动发起的张数;每张图落库后还会自动做一次道具外形分析。' +
      '调用前把这一点告诉客户;客户想先看报价或不要自动出图,先 update_project_settings(auto_derive_assets=false) 再提取,之后按需 generate_prop_sheet。' +
      PROP_IMAGE_AUTO_CHECKS_HINT,
    { episode_id: z.number().int().positive(), ...REVIEW_ARGS },
    async ({ episode_id, review_token, acknowledge_review, auto_acknowledge }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/extract`, { review_token, acknowledge_review, auto_acknowledge })),
  )

  // ---------- 完整工作流进度 ----------
  server.tool(
    'get_pipeline_status',
    '查某一集完整工作流的进度(script_rewrite/提取/分镜/语音/出图/出视频/合成/配乐/终拼…各步 ' +
      'done/partial/pending/not_required)。照它按序推进、不跳步。免费。' +
      '带 slice_writeback_shots 时 = 这些镜的场景组视频已出、正逐镜切段写回(已扣费),别重出。' +
      '★一键 / 混合模式(托管灰度内)的剧额外返回 next_action(action=run 托管环节直接做 / wait_running 后台还在跑、等它落库别重复派 / wait_customer 客户把控环节或没有预算预检的步骤先问 / ask_customer 有待问事项先汇总问 / done 各步完成——先按 tool=review_final_cut 审成片、有问题修完重拼复审,再出交付报告;tool=该调哪个工具)与 pending_questions,照 next_action 推进。' +
      'asset_versions_summary 将 generated、input_consistent、review_valid、adopted 和 current_effective 分开计数；不能把 generate_videos.completed 当当前有效数量。' +
      '★generate_images / generate_videos 的 status=done 只表示「已生成」，不代表可交付：看同一步的 validity（current_effective 当前有效 / input_changed 生成后输入已变，changed_by 列出是剧级设定、镜头本身还是哪个角色变了 / input_unknown / unreviewed / review_failed），validity.note 不为空时先把它告诉客户。输入变了不一定影响画面，别据此整集重出（付费），先用 get_asset_versions 逐镜看原因。' +
      'validity.review_advised（asset_versions_summary 里同样单列 review_advised，stale 不含它）= 只有角色外观文本被改写（多是重新提取时换了写法）：仍算输入已变，但画面身份由定妆图锚定，属「建议复核」，review_advised_by 按角色列出——请客户对照定妆图确认，不要当作需重出。' +
      '★not_required=当前模式不需要该步(如原声剧的 TTS 三步、关配乐的 generate_bgm),不是没做完,别去补做。' +
      '图片/视频分母已剔除卡镜(shots_not_applicable);merge_episode.bgm_stale=true 表示配乐晚于成片,重新 compose_episode 即可。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/pipeline-status`)),
  )

  // ---------- 角色定妆图(一致性锚) ----------
  server.tool(
    'quote_character_portraits',
    '报价:给缺定妆图的角色批量出定妆图要多少点。返回 portraits_to_generate、estimated_points、quote_id。零扣费。' +
      '定妆图是身份一致性的锚(缺它角色会漂移),强烈建议出视频前先出。' +
      '★本报价只含定妆图;定妆图就绪后**还必须** generate_character_sheets 出设定图(无需报价·图片步后付,响应里 sheets_to_generate_after 是待出数)。' +
      '只出定妆图不出设定图,镜头人物换角度/换光/服装会漂——报价时把这一步一起告诉客户。' + QUOTE_RANGE_HINT,
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/portraits/quote`)),
  )
  server.tool(
    'generate_character_portraits',
    '确认后批量出角色定妆图(★仅定妆图):后台异步。定妆图只是单张身份锚——镜头一致性(尤其服装)还需**设定图**,' +
      '出完定妆图强烈建议 generate_character_sheets;或直接用 generate_portraits_and_sheets 一步到位。' +
      '用 get_pipeline_status/get_storyboards 查进度。' + CONFIRM_HINT + ASSET_QC_HINT,
    { episode_id: z.number().int().positive(), quote_id: z.string().describe('来自 quote_character_portraits') },
    async ({ episode_id, quote_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/portraits/generate`, { quote_id })),
  )
  // ---------- 设定图(镜头一致性根锚·批量 / 一键) ----------
  server.tool(
    'quote_character_sheets',
    '参考报价(免费、只读):generate_character_sheets 这一次会出几张设定图、给哪些角色、大约多少点。返回 sheets_to_generate、' +
      'characters(名单)、unit_points_upper / typical_unit_points(单张上界 / 单张通常花费)、estimated_points、typical_points、scope。' +
      'auto_reference_images = 设定图出完后平台还会给其中还没有的角色自动补的全身定装 / 发型参考图张数(同样计费,已算进 estimated_points)——张数连它们一起讲给客户。' +
      '不产生 quote_id——批量设定图不消费报价,名单与 generate_character_sheets 同源。' +
      '★scope=episode_on_screen:本集设了集级画风,只给**本集出镜**、还缺本集设定图的角色出(按本集画风);' +
      'scope=drama:给全剧缺设定图且已有定妆图的角色出(平台还会跳过画外音 / 总称角色,实际可能更少)。' +
      '★调 generate_character_sheets 之前先调它,把「几张、给谁、上界多少点、通常多少点」原样告诉客户,客户同意再出。' +
      'estimated_points 为 null = 当前取不到实时单价,稍后再报;sheets_to_generate=0 = 不需要再出。' + QUOTE_RANGE_HINT,
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/character-sheets/quote`)),
  )
  server.tool(
    'generate_character_sheets',
    '★先 quote_character_sheets(免费)看这次会出几张、给谁、多少点——estimated_points(上界,按它备余额)与 typical_points(通常花费)两个都讲给客户,客户同意再调本工具。' +
      '批量给角色出设定图(多视角 turnaround):普通集给全剧缺设定图的角色出;**设了集级画风的集只给本集出镜、还缺本集设定图的角色出**(按本集画风)。设定图是镜头帧/视频引用的**一致性根锚**——只出定妆图不出设定图,' +
      '镜头人物换角度/换光/服装会漂移(2.5 更直接用设定图切片做骨相锚)。只对缺设定图的角色出(不重复扣费)。' +
      '前置:角色须已有定妆图(缺则拦并提示先出定妆图)。图片步,按用量后付不欠费。轮询 get_characters 看 sheet_status:' +
      'pending=生成/审计中(设定图约 2~4 分钟,别重复点);ready=入库;**rejected=图已出但被一致性闸拒收**,' +
      '读 sheet_fail_hint 拒收判词——可重掷一次,连拒理由相同则是锚字段与人物档案冲突,先 run_precheck 再重掷。' + ASSET_QC_HINT,
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/character-sheets`)),
  )
  server.tool(
    'generate_portraits_and_sheets',
    '★一键:定妆图 + 设定图(推荐,产线标配)。设定图强依赖定妆图,故智能两阶段——有角色缺定妆图就先派定妆图并提示,' +
      '定妆图齐了再调一次即批量出设定图。避免只出定妆图导致镜头漂移。图片步,按用量后付不欠费。' +
      '轮询 get_characters 看 image/sheet_url 就绪;每调一次推进一步。' + ASSET_QC_HINT,
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/portraits-and-sheets`)),
  )

  // ---------- 拆镜(storyboards) ----------
  server.tool(
    'quote_storyboards',
    '报价:把某一集的剧本拆成分镜(storyboards)要多少点。零扣费。返回 quote_id 与一个**区间**:' +
      'estimated_points=预算上沿(按它备余额,拆到一半不会 402)、typical_points=通常花费——两个都告诉用户,' +
      '只报上沿显得贵得离谱,只报典型又会让余额备不够。拆出几镜由 AI 按剧本决定(estimated_shots 是估算),故无法精确到点。' +
      '★price_breakdown 里除「拆镜」外还有拆完**自动**触发的补全(每镜补空字段;有服装资产时排服装时间线)——' +
      '它们随拆镜一起发生、会一起扣费,告诉用户总数时要含在内。拿到后征求同意,再用 quote_id 调 generate_storyboards。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/quote`)),
  )
  server.tool(
    'generate_storyboards',
    '确认后拆镜:后台跑(分钟级),立即返回 status:generating。用 get_storyboards 轮询。' +
      '★注意:拆镜会**替换整集所有已有分镜**(已调好/已出图的全丢、要重花钱重来)。每镜 5-7 秒是对 AI 出视频' +
      '优化的**正常**时长(动作镜按节拍约 4 秒写 2~3 拍,短也正常),别因「一镜偏长」觉得有问题就重拆。已有分镜时后端会拦,确认重拆才带 confirm_replace=true。' +
      '★本集没做过资产提取(本集关联的角色、场景都是 0)时后端会拦:先对本集 extract_assets 再拆镜;quote_storyboards 的 blocked_reason 会提前说明。' +
      '只有已提取过、本集确实不需要任何角色或场景(如纯字卡集)才带 confirm_no_assets=true。' +
      '★典型耗时 5~10 分钟(生产实测 7~8.4 分钟;**单次 LLM 调用就可能 3~7 分钟**)。' +
      '**60 秒、甚至 3 分钟内查不到分镜都是正常的**——用 get_run_status 判断是否还在跑。' +
      'running:true 就继续等;重发一次等于把整集分镜重来一遍。' +
      REVIEW_GATE_HINT('review_script', '改写稿') + CONFIRM_HINT,
    {
      episode_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_storyboards'),
      confirm_replace: z.boolean().optional().describe('本集已有分镜时必须 true 才重拆(会替换整集所有分镜,已出图白费)'),
      confirm_no_assets: z.boolean().optional().describe('仅当已提取过、本集确实不需要任何角色/场景(如纯字卡集)时传 true,跳过「本集未做资产提取」拦截'),
      ...REVIEW_ARGS,
    },
    async ({ episode_id, quote_id, confirm_replace, confirm_no_assets, review_token, acknowledge_review, auto_acknowledge }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/generate`, {
        quote_id, review_token, acknowledge_review, auto_acknowledge, ...(confirm_replace ? { confirm_replace } : {}),
        ...(confirm_no_assets ? { confirm_no_assets } : {}),
      })),
  )
  server.tool(
    'get_frame_retry_diagnosis',
    '免费只读查询图片任务的连败诊断、证据任务 ID 和下一步动作。diagnosis_required 时先调用本工具：审计故障重审已有候选，未知原因先复核；不得原样重抽或擅自改剧本。' +
      '★返回的 recovery_options 是出图失败后的三选一（按免费→免费→付费排序，needs_attention=false 时不必打扰客户）：' +
      '① adopt_rejected 从被拒/落选候选里挑审计误判的（get_frame_candidates→adopt_frame_candidate，candidates 是可采用张数）；' +
      '② upload_fixed 拿本镜平台候选局部修补后 upload_shot_frame；③ regenerate 按诊断改内容后 quote_shot_frame→generate_shot_frame。' +
      'ask_customer=true 时三条都摆给客户由客户选，不许替客户放行或擅自付费重抽；failure_class=transient 是偶发失败、稍等按原输入重试即可，' +
      'not_self_healable 是欠费/点数不足/配额满/模型不可用、重生也无用（regenerate.available=false），先处理账户或换模型。',
    { image_id: z.number().int().positive() },
    async ({ image_id }) => jsonResult(await client.produceGet(`/images/${image_id}/diagnosis`)),
  )
  server.tool(
    'get_image_dispatch',
    '免费只读查询一张镜头帧的派发台账：实际用了哪几张参考图、每张的用途与所属角色、是否送达模型、没送达或派发前被剔除的是哪一步因什么被剔（如时代预检点名的冲突物件），以及真正发给图片模型的最终提示词。用于回答「到底用了哪张图、为什么画面不像」；先查清再决定是否重出，别靠猜反复付费重抽。ledger=none 不等于没送参考，看 ledger_note（code + 原因：局部返修 / 零参考派发 / 台账上线前 / 尾帧复用首帧等）；缺失字段如实为 null。',
    { image_id: z.number().int().positive() },
    async ({ image_id }) => jsonResult(await client.produceGet(`/images/${image_id}/dispatch`)),
  )
  server.tool(
    'get_frame_candidates',
    '免费只读：一个镜头首帧/尾帧的**全部候选**（出图验收工作台同一份数据）。每张候选给原图地址（被拒的也在，可直接打开看原尺寸）、状态、是否为当前在用（adopted）、' +
      '拒因 reject（main 主码 / code 具体病因 / details 明细 / class 分流：needs_content_fix=要改内容、content_retryable=内容问题但重掷约 1/3 能成、transient=审核没审成或偶发——不是画面不合格）、' +
      '审计证据 audit（warnings 中文结论、expected 设计要求、derived_shot_type 画面推出的景别及依据、boxes 主体与身体部位在画面里的位置框；2026-10-07 前的候选无存档为 null，不代表审过）、' +
      '以及这张图实际用了哪些参考图（references：用途/所属角色/是否送达）；reference_ledger_note 非空时说明为什么没有参考图记录或参考为空（no_references_sent=确实零参考派发，原因看 dropped_before_dispatch / local_frame_edit=局部返修只送底图裁片和蒙版 / zero_refs_unrecorded / legacy_before_ledger 等），空列表别说成「什么都没送」。storyboard.tail_endstate 是「尾帧≈首帧」检查结论（current=false 表示结论对应的不是现在这两张图）。' +
      '★镜头反复被拒、或客户问「被拒的那几张到底什么样 / 为什么不采用」时先调它：逐张看原图和证据，再决定改分镜、改参考还是重掷——别盲目付费重抽。要看某张的最终提示词用 get_image_dispatch(generation_id)。' +
      '客户看过原图确认画面没问题、是审计误判时，用 adopt_frame_candidate 人工采用（免费）；manual_adoption 非空 = 该候选是人工放行的。' +
      'recovery_options 按帧位给出失败后的三选一（挑误拒 / 修图上传 / 重生），与 get_frame_retry_diagnosis 同口径。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/frame-workbench`)),
  )
  server.tool(
    'adopt_frame_candidate',
    '免费：人工采用一张已出完的首帧/尾帧候选（被审计拒掉 rejected、落选 dismissed，或曾经在用后被换下的 completed），作为本镜在用帧——审计误判时的人工兜底（例如作者契约写明的设定被判成冲突），也可随时换回之前那张。' +
      '★必须先用 get_frame_candidates 让客户看过原图和拒因、客户明确同意采用后才调' + ALWAYS_ASK('采用被拒候选') + '；不许为了让流程走下去自行放行。' +
      '★采用前先对照本镜分镜（get_storyboards 的 first_frame_prompt / last_frame_prompt / action_in / action_out / movement）确认：采首帧要是动作起点、采尾帧要是动作终点——首帧候选若已是动作终态（人已到位、动作已做完）或把运镜终点画进了起点，采用后视频里就没有动作过程，换一张或改提示词重出。' +
      '只能采用本镜本帧位、已出完、有画面、且不是当前在用的那张；会在该候选上记录人工放行（谁/何时/原拒因），原拒因保留供统计。' +
      '本镜已有视频的会标成待重生（视频是按旧帧出的，需 regenerate_shot_video）。本镜该帧是客户上传或已定稿的，要带 replace_user_frame:true 才会替换（并解除定稿）。' +
      '同帧位有在途出图或本镜视频在途时返回 409，等它结束再采用。',
    {
      storyboard_id: z.number().int().positive(),
      generation_id: z.number().int().positive().describe('get_frame_candidates 返回的候选 generation_id'),
      frame_type: z.enum(['first_frame', 'last_frame']),
      replace_user_frame: z.boolean().optional().describe('本镜该帧是上传/定稿帧时，确认替换才传 true'),
    },
    async ({ storyboard_id, ...body }) => jsonResult(await client.producePost(`/storyboards/${storyboard_id}/frame-workbench/adopt`, body)),
  )
  server.tool(
    'get_stale_portrait_frames',
    '免费只读查询一集里哪些镜头的在用首帧/尾帧，是拿角色已被换掉的旧资产（旧定妆图、旧设定图、旧身体/发型图）画的。换定妆图后用它确认影响范围，再由客户决定重出哪些镜（重出要付费，本工具不改任何数据）。verdict=stale 必附证据：ledger-old-asset（派发台账直接记录用了旧图）/ references-previous-asset（参考图里有该角色以前的旧资产）/ portrait-born-after-frame（当前定妆图晚于该帧诞生）；证不了的标 unknown 并给原因，不当作已过期。has_video=true 表示该镜视频也基于旧帧，重出帧后视频需重生。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/stale-portrait-frames`)),
  )
  server.tool(
    'get_asset_versions',
    '只读查询一个镜头的全部图片/视频版本、历史查看链接、依赖 ID 与版本哈希，以及已生成→与当前输入一致→审核有效→已采用四项独立事实。历史缺少依赖记录时显示未知，不补造快照。免费。' +
      'video_lock 是客户锁定的已验收视频(lock_shot_video):locked=true 时这条按沿用算有效,frames_changed_since_lock=true 表示锁定后帧又改过但不需要重出。' +
      '★要镜头当前在用的那版直接读顶层 in_use(first_frame / last_frame / video 各给 id 与 url,没有为 null);versions 已按槽位分组、在用版本排在本组第一并标 in_use=true,别按「列表第一个」或创建时间猜在用版本。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/asset-versions`)),
  )
  server.tool(
    'lock_shot_video',
    '锁定某镜当前在用的视频为客户已验收版本(免费,不生成、不改素材)。用于客户明确说「这一镜就用这条」之后,首尾帧/场景/角色又被改过的情形:' +
      '锁定后资产变动不再把这镜判过期——review_videos 不报 video_stale(改报 warning video_locked_frames_changed)、get_asset_versions 里这条 acceptance_locked=true 仍算当前有效(漂移原因照实列在 drift_while_locked)、' +
      '原声剧声线 stale_shots 不列它、终拼预检不报编辑后未重生;regenerate_shot_video / edit_video_shot / repaint / reskin / 上传或清除实拍 / 整集 generate_videos 会替换它时一律 409 VIDEO_LOCKED。' +
      '锁里冻结视频行 id 与它当时的生成输入(首尾帧 URL、prompt、参考清单)。只能锁当前在用的那条(传 generation_id 时必须正好是它,否则 409 NOT_CURRENT_VIDEO;本镜没视频 409 NO_VIDEO)。' +
      '视频被别的路径换掉后锁自动失效(get_asset_versions 的 video_lock.broken=true)。★只有客户明确确认沿用才锁,不得把生成完成或模型判断当客户验收;要重出须客户同意后先 unlock_shot_video。',
    {
      storyboard_id: z.number().int().positive(),
      generation_id: z.number().int().positive().optional().describe('可选:核对要锁的视频行(来自 get_asset_versions 的 versions[].id),不是当前在用的会 409'),
      note: z.string().max(500).optional().describe('可选:客户确认的原话或场合,留痕'),
    },
    async ({ storyboard_id, generation_id, note }) => jsonResult(await client.producePost(
      `/storyboards/${storyboard_id}/video-lock`,
      { ...(generation_id ? { generation_id } : {}), ...(note ? { note } : {}) },
    )),
  )
  server.tool(
    'unlock_shot_video',
    '解除某镜的已验收视频锁(免费)。解锁后立刻恢复原判:帧改过的镜重新报 video_stale,可以 regenerate_shot_video 重出。★只在客户同意放弃锁定版本、要换新视频时调用。返回 was_locked。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceDelete(`/storyboards/${storyboard_id}/video-lock`)),
  )
  server.tool(
    'get_asset_binding_repair_plan',
    '只读生成一集历史缺失场景绑定的可审核修复提案。返回原始地点/时段、候选 ID、匹配依据、歧义和 proposed_scene_id；applied=false，绝不按名字自动回填。逐项核对后才由客户决定是否改绑。免费。' +
      '★客户确认后逐镜调 update_shot 传 scene_id=<proposed_scene_id 或客户从 candidates 里选的 id> 落库(免费);proposed_scene_id 为 null 或有歧义的镜先问客户,别替客户挑。改完再跑 review_assets 核对。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/asset-binding-repair-plan`)),
  )
  server.tool(
    'get_storyboards',
    '读某一集的分镜列表(供审阅/查进度)。含每镜首帧(first_frame_image)与视频(video_url)是否就绪。' +
      '★**video_status=slice_writeback(带 slice_writeback 字段)= 场景组视频已出、已扣费,平台正在逐镜切段写回**(每镜约 20 秒,组员依次换新):此刻 video_url 还是旧片(组首镜可能暂挂整组片)不代表没出,**别重出、别重跑场景组**,1~3 分钟后再查。' +
      '★**video_url 不一定是成片里用的那一版**:做过旁白换轨(revoice_narration)、声线统一、对白替换的镜,成片用的是换轨产物,' +
      '看 effective_video_url(effective_video_source=dialogue_replaced 即换轨产物,raw=就是 video_url);预览、自查声音、本地剪辑一律用 effective_video_url。' +
      '★video_quality_issues 含 narration_overflow = 旁白比视频长、句尾被截掉(overflow_s 秒),处置看 hint。' +
      'asset_versions 按首帧/尾帧/视频分别给出 generated(已生成)、input_consistent(与当前输入一致)、review_valid(审核有效)、adopted(已采用)、current_effective(当前有效)。null=缺少证据；ready 只表示存在产物，不代表当前有效。旧素材仍可查看。' +
      '★每镜带**台词与说话人**:dialogue(原文,无台词为 null)、dialogue_lines([{speaker,text}] 逐行,' +
      '与字幕/配音同一个解析器拆的——这里的 speaker 就是成片里被配音的那个;舞台提示已剥),' +
      '以及 is_key_moment(1=关键镜,走高端图模)与 emotion_intensity(1-10)。' +
      '核对「台词有没有丢/谁说的/关键镜是哪几镜/情绪曲线」用这一次调用即可,不用逐镜拉;update_shot 改完台词也在这里核对。' +
      '画面/视频/首尾帧提示词仍只在 get_shot_prompts 逐镜读。' +
      '★每镜还带**结构化状态**:frame_status/video_status(ready/pending/authorizing/rejected/failed/none/not_required)、' +
      '★frame_status_label=帧未就绪时**对客户的说法**(未通过质检 / 未通过内容审核 / 随批结束 / 未出图 / 人脸授权中;帧就绪或在生成时为 null),full 与 view=summary 都带:' +
      '向客户转述镜头图状态一律用它,别照 frame_status=failed 说「失败」(多数是图已出但没通过质检、未采用);判下一步分支仍看 frame_status / fail_reason / retryable。' +
      '★video_status=ready 只表示视频已生成，不等于画面验收通过。video_quality_issues 若含 terminal_cut：' +
      'status=suspected 表示片尾疑似短促切镜，cut_at_s/tail_duration_s 给出位置；status=unavailable 表示探测未完成，不能当检测通过。' +
      '两者均暂停本次自动尾帧回写与续接，先复核视频；字段缺席不代表做过检测，也不要直接重试收费生成。' +
      '★not_required=旁白/片尾卡镜:帧与视频由成片层渲染,本镜不需要生成——数补齐进度时把它当已完成,别重试。' +
      'fail_reason(sensitive/text_sensitive/copyright/face_mismatch/account_overdue/quota_full/authorizing/' +
      'insufficient_credits/transient/repeat_rejected/diagnosis_required/pair_collateral/model_unavailable/requote_required/needs_content_fix/contract_rejected/unknown)、retryable(true=可重试;false=先按fail_hint处理,勿原样重试)、fail_hint(人读文案)。' +
      '★视频失败的镜还带 video_charge_status(charged=已扣 video_charged_points 点/no_charge_recorded=本地流水未记扣费/pending=扣费结论未出;没有该字段=扣费状态未知)。只有 charged 是确定结论;no_charge_recorded 不等于已退款,别替平台承诺,要确认扣没扣用 get_drama_bill。★requote_required=报价条件已变、本镜未派发未扣费:先 quote_videos 重新报价(免费)再发起。' +
      '★model_unavailable=所选图片/视频模型的厂商已暂停或暂不可用:fail_hint 里列了当前可用的替代模型(扣没扣费以错误文案为准,别替平台向用户承诺已退款),' +
      '问用户后用 update_project_settings 改 video_engine/image_model(或只对本镜用 regenerate_shot_video 的 model / generate_shot_frame 的 image_model)再生成,原样重试只会再失败。' +
      '★diagnosis_required=同输入同细因连败或已有候选等待判决:先查看已有候选及审计依据。审计故障先重审同一候选,原因未知先复核,不得直接改剧本或重复生成。' +
      '照 retryable 判该重试还是该改内容,别解析中文。' +
      '★pair_collateral=同镜另一帧未通过、本帧随批结束——**本帧自身没被判不合格,别去改它**:有 reopen_pair_id 就用它只重掷有过错的一侧,否则直接重生本镜。' +
      '★若某镜带 degraded_frames:[{frame_type,reason,reason_label,since,hint}],表示该帧是系统在同因连拒熔断后**放行**的(判据照记未拒),' +
      'URL 上与干净帧无区别但需人工复核;不满意按 hint 修正输入后 generate_shot_frame 重生该帧。' +
      '★terminal_desc_missing=true:该镜标为「状态改变」却三处都没说结束时什么样——**出尾帧前**就能看出来,' +
      '现在整集一次拿到(此前只有 get_shot_prompts 能逐镜问,一集几十次没人会去问)。' +
      '先 update_shot 把结束状态写进 last_frame_prompt 再出尾帧:照现状硬出的历史成功率 9.4%,写了终态的 40.2%,' +
      '而每次被拒都照常扣费。确实该「几乎不变」的镜才用 generate_shot_frame 的 allow_missing_terminal 放行。' +
      '★continuity_intent_source=本镜衔接意图的来源:author(分镜表「接/切」或 update_shot 显式写)/ inferred(系统按文字推断)/ system(运行时防护或误标修复写入)/ null(旧数据未知)。' +
      '一集全是 inferred = 作者从没声明过哪镜接、哪镜切,同场人物站位与机位乱跳时先查这个;意图值本身用 get_shot_prompts 逐镜读。' +
      '★first_frame_source/last_frame_source=\'upload\' 表示该帧是**外部上传图**(绕开了身份锚/画风锚/' +
      'best-of-N/帧审计整条质量链路)——人物·服装·画风漂移排查先看这些镜;外部图导致的漂移不是平台生成质量问题,' +
      '修复正路是删掉外部图改走 generate_shot_frame 平台重生。' +
      '★若某镜带 reopen_pair_id:该镜首尾帧同时生成时只有一侧真的有问题、另一侧是无辜陪拒,' +
      '原样传给 generate_shot_frame 的 reopen_pair_id 参数可以只重掷有问题的那一侧(省一半算力/费用,' +
      '不会拿去生成一张这次根本没打算重做的图)。没有这个字段就按 fail_reason/retryable 走常规重试。免费。' +
      '★每镜还带**绑定**(只有 ID):character_ids(本镜绑定的角色)、character_bindings[{character_id,presence}]' +
      '(presence=on_screen 在画面 / voice_only 只有声音、不进画面)、scene_id、prop_ids、active_wardrobe_id(整镜服装)、' +
      'appearance_wardrobes[{character_id,wardrobe_id}](逐角色服装锚,只列声明了服装的角色)。' +
      '出图注入谁的定妆图/哪张场景图/哪些道具图由这几项决定;角色名对照 get_characters、道具名对照 get_props。' +
      '改绑用 update_shot 的 character_ids(★全量覆盖,先从这里读现值再改,漏传即解绑)与 character_presence;改道具绑定用 update_shot 的 prop_ids(同样全量覆盖,[] 清空);' +
      '改服装用 update_shot 的 active_wardrobe_id / appearance_wardrobes(可覆盖、可传 null 清空);' +
      '改完再读一次本工具核对。character_bindings 缺席 = 这次没读到(不是没绑),空数组才是没绑。' +
      '★启用双边版本审核时，seam_review.status 为 passed/failed/not_checked/stale；stale 是证据过期，不是画面失败，不据此付费重生。continuity_intent 可用 update_shot 明确。' +
      '★每镜带 **seam_state**(本镜与上一镜的镜间接缝,与官网帧时间线同一判据):' +
      'ok=已续接(首帧就是上镜尾帧,或平台做过首尾帧衔接、已落地且之后两侧都没再重生) / ' +
      'unchained=该连续却没接上(标了连续从没接过,或平台发起的衔接重生没落地:被拒/失败/还在生成——本镜 frame_status 会是 failed/processing;' +
      '或衔接审过之后本镜首帧又被重生过) / ' +
      'broken=接过但没接上(seam_failed_dims 给出哪几维不连续:characters/wardrobe/props/lighting/scene;' +
      'seam_audit_status=stale 且没有维度 = 上一镜尾帧在衔接之后又重生过,本镜首帧接的还是旧尾帧) / ' +
      'intended=有意切换(硬切/换场/时间跳跃/景别大跳/插入镜/外部上传帧),不用管 / missing=两侧帧没齐 / ' +
      'unknown=没标意图也没接过(系统没判,不是有问题) / na=首镜或旁白卡。' +
      'seam_audit_status=pending 表示衔接已落地、平台的衔接审计还没出结论。' +
      '出视频前只需处理 unchained 与 broken:整集用 chain_frames(先 dry_run),单道用 chain_shot_from_prev / chain_shot_from。' +
      '★返回体太大(超出工具结果上限)时:带 view=summary 先看整集进度,再用 offset / limit 分页拉 full 看具体几镜(带这三个参数时返回 {storyboards:[…], page:{offset,limit,returned,total,next_offset}, view},next_offset=null 即最后一页);都不传时返回与以前完全一样。',
    {
      episode_id: z.number().int().positive(),
      view: z.enum(['full', 'summary']).optional().describe('summary=每镜只回镜号/时长/进度状态/失败分类/产物 URL/绑定 ID/接缝状态(去掉 asset_versions、台词逐行、fail_hint 等,体积降一个量级);full=全量(默认)'),
      offset: z.number().int().min(0).optional().describe('分页起点(按镜序,从 0 起);返回 page.next_offset 指下一页'),
      limit: z.number().int().min(1).max(50).optional().describe('每页镜数(1~50,默认 10);只给 offset 也会按默认 10 分页'),
    },
    async ({ episode_id, view, offset, limit }) => {
      const q = new URLSearchParams()
      if (view) q.set('view', view)
      if (offset !== undefined) q.set('offset', String(offset))
      if (limit !== undefined) q.set('limit', String(limit))
      const qs = q.toString()
      return jsonResult(await client.produceGet(`/episodes/${episode_id}/storyboards${qs ? `?${qs}` : ''}`))
    },
  )

  // ---------- 在途运行状态(免费):区分「还在跑」和「已经死了」----------
  server.tool(
    'get_run_status',
    '(★免费·长耗时操作后必用)查这一集当前有没有 agent 正在跑。' +
      'rewrite_script / extract_assets / generate_storyboards 都是**分钟级**后台任务,' +
      '它们只回一句 status:"generating",本工具是唯一能区分「还在跑」与「已经结束」的手段。\n' +
      '★典型耗时(生产实测):改写 2~4 分钟、拆镜 5~10 分钟——**单次 LLM 调用就可能 3~7 分钟**。' +
      '所以 60 秒内查不到结果是完全正常的,绝不是失败。\n' +
      '用法:发起后每 30~60 秒调一次。running:true = 还在跑,继续等,**千万不要重发**' +
      '(重发拆镜会替换整集分镜,已调好/已出图的全丢、要重花钱);' +
      'running:false = 那次已经结束,这时才去 get_storyboards / get_script 看产物有没有落库。\n' +
      '⚠️ 服务重启会让 agent 在途登记归零,重启期间发起的运行也会显示为无在途。\n' +
      '★generate_videos 整集出视频的接力链看返回里的 video_run 段(它落库,重启不会凭空消失):' +
      'shots_total / shots_with_video / shots_remaining = 共几镜、已出几镜、剩几镜;running:true = 链在跑,别重发 generate_videos;' +
      'resumed_after_restart>0 = 中途服务重启过、已自动续跑(已出视频与中断前已派发的镜不重出不重扣);' +
      'status=interrupted = 重启后没自动续跑(interrupt_reason 写原因),重新 quote_videos 后 generate_videos 会跳过已出的镜;' +
      'shots_dispatched_without_video = 派发过但没出片的镜,用 get_jobs 看原因、regenerate_shot_video 单补;' +
      'status=cancelling / cancelled = 客户用 cancel_videos 停了这条链,cancelled_shot_numbers 是没出没扣费的镜。\n' +
      '★批量出图(整集出帧 / 帧链 / 定妆图 / 设定图 / 场景图等)看 image_batches:每批 kind / status(running / done / cancelled)/' +
      ' dispatched / in_flight / completed / targets_not_dispatched;status=cancelled = 客户用 cancel_images 停了这一批。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/run-status`)),
  )

  // ---------- 取消批量出图(免费) ----------
  server.tool(
    'cancel_images',
    '(免费)停掉本剧还在跑的批量出图:整集出帧(generate_frames)、工作台出帧批次、帧链(chain_frames 与自动帧链)、' +
      '定妆图、设定图、场景图、世界观图、角色变体图、锚图。语义:**已交给厂商的图照常出完、照常扣费(不退,含 best-of-N 已派出的候选)**;' +
      '还没派的不再派、不扣费;之后的质量重试、补派、服务重启后的重排也不会再派;被取消的出帧批次重启后不续跑。' +
      '可选 episode_id 只停这一集的批次、kind 只停一种(frames / frame_batch / frame_chain / portraits / sheets / scene_images / world_images / character_variants / anchors),不传 = 本剧全部。' +
      '回执每批给 in_flight_items(已派出、会出完扣费)、completed_items(已出完)、cancelled_targets(没派、不扣费;null = 该批次没预先登记目标清单)。' +
      '被取消的镜 / 角色 / 场景之后可以重新报价再发起对应的 generate_*(已出的会跳过),或单张重出。' +
      '★只在客户明确要停时调用;单张出图(generate_shot_frame 等)不能取消;没有可取消的批次返回 409 NO_ACTIVE_IMAGE_BATCH。出视频的取消用 cancel_videos。',
    {
      drama_id: z.number().int().positive(),
      episode_id: z.number().int().positive().optional(),
      kind: z.enum(['frames', 'frame_batch', 'frame_chain', 'portraits', 'sheets', 'scene_images', 'world_images', 'character_variants', 'anchors']).optional(),
    },
    async ({ drama_id, episode_id, kind }) => jsonResult(await client.producePost(`/dramas/${drama_id}/images/cancel`, { ...(episode_id ? { episode_id } : {}), ...(kind ? { kind } : {}) })),
  )

  // ---------- 分镜级 AI 操作:2 个免费质量闸 + 3 个 AI 增强(★都在出图前做)----------
  server.tool(
    'run_precheck',
    '(★推荐·免费质量闸)出图/出视频前跑生成前预检,把会被拒的镜提前揪出。免费、不扣费。' +
      '强烈建议 generate_frames/generate_videos 前调,防白花钱被拒。\n' +
      '查这几类:①真人肖像/克隆音色授权 ②图像审核高危词 ③配音覆盖与大空档 ' +
      '④**指令自相矛盾(kind=prompt-conflict)**——同一镜里互斥的要求(如宽景别却标了特写主体、' +
      '既要站立又要坐姿;标中景/近景却写奔跑追逐、整个人腾空跃起这类全身动作——画完整只能拉到脚,' +
      '会被景别闸反复拒;客户写明「腰部以上」等局部取景的不报),这类镜**任何正确的图都满足不了**,不改就会反复被拒并反复扣费,' +
      '出现时应先按提示改分镜再出图,而不是重试。\n' +
      '⑤**特写里要多人同框(kind=tight-multi-person,只提示不拦)**:标特写/大特写,构图契约却要 2 人及以上同框——' +
      '特写只装得下一张脸,模型为画全几个人会退成中景,被景别闸判画宽反复拒、每次扣费(出图后的裁切救援只救单人镜)。' +
      '修法三选一,讲给客户选:放宽到中景/中全景;split_shot 拆成正反打两镜;或保留特写、让次要人物只露局部或出画外,' +
      '再 rederive_shot_contract 把契约人数重推为 1(只改描述不改契约,闸仍按多人要求)。近景多人、过肩构图不报;写明双人特写的照样提示但属有意构图。\n' +
      '★**怎么改不用你猜**:调 plan_precheck_fix 让平台算出提案(哪一镜、把什么改成什么),' +
      '再用 apply_precheck_fix 落库' + MODE_DECIDES('采纳哪几条,托管=全部采纳;带 requires_customer_consent 的提案除外') + '——比你自己用 update_shot 盲改稳,' +
      '那条路绕开了乐观锁与落库前复核。部分类别系统不替你改(提案里的 blocked),那些才需要人工调。\n' +
      '★★**镜已经反复出不来时也回来跑这个**——本工具不只是事前预检。' +
      '它同时报「同镜同因连拒已熔断(repeat-reject,24h 自动解除)」与「帧契约自相矛盾」,' +
      '那正是"这一镜怎么重掷都出不来"的答案。**别盲重掷**:熔断在档时每次重掷都是全价重复同一个拒绝。\n' +
      '⚠️ 它**不**检查首帧是否处在"动作发生前"(平台暂无该契约字段),也不替代 get_health_report。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/precheck`)),
  )
  server.tool(
    'run_drama_precheck',
    '(★免费·只读)**整部剧**的体检汇总:一次拿到每一集有多少问题、哪几集该先修。' +
      'run_precheck 是集级的,几十集的剧要打几十次还得自己汇总 —— 要跑全集时先调这个。\n' +
      '回什么:episodes[] 逐集的 blockers/warnings/by_kind(按判据码计数),' +
      'totals 全剧合计,attention[] = 最该先修的几集(按阻断数、告警数降序)。\n' +
      '★**怎么用**:先看 attention 定优先级 → 对那几集调 run_precheck 拿逐条明细 → ' +
      'plan_precheck_fix / update_shot 去改 → 改完重跑本工具确认总数下来了。\n' +
      '⚠️ **「全剧 0 条」不等于「全查过了」**:剧级为了能在一个请求里跑完,' +
      '强制跳过唯一要看图的那道 lint(一集 25s 墙钟)。返回体的 not_covered 列着跳过了哪一类,' +
      '要查那一类就去对应集跑 run_precheck。\n' +
      '⚠️ episodes[].failed=true 的集是**没查成**(不是没问题),重调一次即可。' +
      'truncated=true 说明集数超过 limit 上限,没扫完。',
    {
      drama_id: z.number().int().positive(),
      scope: z.enum(['all', 'frames']).optional()
        .describe('frames = 只留与出图有关的问题(出图前用);缺省 all = 全部,含配音/音色类'),
      limit: z.number().int().positive().max(60).optional()
        .describe('最多扫多少集(默认也是上限 60)。超出的不扫,返回体 truncated=true'),
    },
    async ({ drama_id, scope, limit }) => {
      const qs: string[] = []
      // ★传了就原样拼上(而不是只在 ==='frames' 时拼):后端对非 frames 一律当 all,
      //   两种写法行为等价;但 openapi 生成器靠「哨兵值出现在 URL 里」反查参数,
      //   写成条件比较的话 scope 永远进不了 REST 文档 —— 走 REST 的第三方就看不见它。
      if (scope) qs.push(`scope=${encodeURIComponent(scope)}`)
      if (limit) qs.push(`limit=${limit}`)
      return jsonResult(await client.produceGet(`/dramas/${drama_id}/precheck${qs.length ? `?${qs.join('&')}` : ''}`))
    },
  )
  server.tool(
    'plan_precheck_fix',
    '让平台**算出**该怎么改 run_precheck 揪出的「指令自相矛盾」类问题(第①步,只算不改)。'
      + '按文本用量计费(很小),不走报价确认。\n'
      + '★两段式,这一步不动任何数据:拿到提案后**逐条讲给客户**(哪一镜、把什么改成什么、为什么),'
      + '再把采纳的那几条**原样**传给 apply_precheck_fix 落库' + MODE_DECIDES('采纳哪几条,托管=全部采纳;带 requires_customer_consent 的提案除外') + '。\n'
      + '★**带 requires_customer_consent: true 的提案任何执行模式都必须先问客户**(托管也不例外):'
      + '现在只有一类——task=forbidden_lighting_move,把含光影/色温禁区词的分句整句挪到 lighting 字段。'
      + '它处理的是禁区词,平台规定禁区词必须由客户本人确认;把逐字段的旧值/新值讲给客户,客户同意后才传给 apply_precheck_fix。'
      + '客户没同意的这类提案不要传,其余提案照常按执行模式处理。\n'
      + '★**专业模式不要替客户决定**:这些判据有假阳,平台刻意不做「一键自动修」——'
      + '曾实测同一批提案里近半是判据误报,静默改会把本来正确的分镜改坏。\n'
      + '★返回的 blocked 列出「系统不替你改」的类别:那些要人工按 run_precheck 的提示调整分镜。'
      + '看到 blocked 不等于没问题,反而是**必须人工处理**的那部分。\n'
      + '★返回的 manual 是「只给人工修法、没有可 apply 提案」的问题(目前只有 task=tight_multi_person:特写里要多人同框):'
      + '每条带 shot_id / note / options(三条修法)。改景别、拆镜、改人数是创作决定,平台不替客户选——把 options 讲给客户,'
      + '客户选定后用 update_shot(改 shot_type 或描述)/ split_shot 去改;选了「次要人物只露局部或出画外」的,改完描述必须对该镜 rederive_shot_contract,'
      + '否则契约仍按多人出图。manual 不传给 apply_precheck_fix。\n'
      + '不传 shot_id 就算整集;只想修某一镜就传它。',
    {
      episode_id: z.number().int().positive(),
      shot_id: z.number().int().positive().optional()
        .describe('只算这一镜的提案;不传则整集。注意首帧类判据始终要看上一镜,所以上下文仍取整集'),
    },
    async ({ episode_id, shot_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/precheck-fix/plan`, shot_id ? { shot_id } : {})),
  )
  server.tool(
    'apply_precheck_fix',
    '把客户**确认过**的提案落库(第②步)。免费(纯文本写库)。'
      + '入参就是 plan_precheck_fix 回的提案对象,**原样传回**即可——只传客户勾选采纳的那几条。\n'
      + '★提案上带 requires_customer_consent: true 的(禁区词分句挪到 lighting 字段),托管模式也必须是客户本人明确同意过才传;'
      + '没问过客户就别放进 proposals。\n'
      + '★落库前平台还会再过三道闸:乐观锁(库里的值变了就跳过,绝不覆盖别人的改动)、'
      + '准入复判、自净闸(改完判据没转绿也跳过)。所以部分条目进 skipped 是正常的,不是失败。\n'
      + '★返回的 remaining = 本集**还剩几条**预检问题,不是「改了几个字段」。'
      + '改完重跑 run_precheck 确认,再往下出图。',
    {
      episode_id: z.number().int().positive(),
      proposals: z.array(z.object({
        shot_id: z.number().int().positive(),
        task: z.string().optional(),
        changes: z.array(z.object({
          field: z.string(),
          old_value: z.string().nullable().optional().describe('★必须是 plan 给的原值:落库时做乐观锁,库里已经不是它了就跳过'),
          new_value: z.string().nullable().optional(),
        })),
      })).describe('plan_precheck_fix 回的提案,原样传回;只放采纳的那几条(专业模式=客户点头的,托管=全部;带 requires_customer_consent 的任何模式都须客户点头)'),
    },
    async ({ episode_id, proposals }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/precheck-fix/apply`, { proposals })),
  )
  server.tool(
    'get_health_report',
    '(★推荐·免费诊断)读分镜出体检报告:时长超标/母题覆盖不足/问题镜。纯读、免费。出图前查,识别问题先改再出、别出了片才发现。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/health-report`)),
  )

  // ---------- 分阶段审查(三道硬闸的凭据来源;全部免费) ----------
  // 每层审查返回 { pass, error_count, warning_count, findings[], review_token }。
  // findings 每条 = { level, code, shots?, count?, action } —— code 是稳定问题类型码、
  // action 直接告诉你该调哪个工具去修,照着做即可,不需要理解平台内部判据。
  server.tool(
    'review_script',
    '【第①道硬闸·免费】审查 AI 改写稿:对白行长度、情绪转折完整性、开场钩子、末场悬念。' +
      '★extract_assets 与 generate_storyboards 之前必须先跑本工具——人物档案和分镜都从改写稿派生,' +
      '稿子里的问题会被逐层放大到定妆图/出图/出视频,等成片才发现就是整集重来。' +
      '把 findings 逐条告诉客户、按 action 修完(改稿走 edit_rewritten_script)后复审,再拿 review_token 往下走。' + AGENT_QC_HINT +
      '\n★【剧本评估与建议】materials 里有客户原稿(script:original)和改写稿(script):先评估客户给的稿子本身(主线、动机、冲突、节奏、漏洞、能不能拍),' +
      '再核对改写稿;每个问题在 submit_qc_report 的 suggestions 里给出具体改法(能直接改字的给 before/after)。' +
      '提交后把评估和建议逐条讲给客户,让客户选:采纳其中几条 / 全部直接执行 / 不改直接往下做' + MODE_DECIDES('选哪条路') + ';托管环节默认只执行 priority=must 且不改客户原台词的,其余写进交付报告。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/review/script`)),
  )
  server.tool(
    'review_storyboards',
    '【第②道硬闸·免费】审查分镜:禁区词(会被厂商审核拒、白扣费)、镜头时长分布、相邻构图重复、' +
      '同场景角色站位漂移、情绪曲线峰谷、关键镜标记、景别与画面描述/动作矛盾。★generate_frames 之前必须先跑本工具——' +
      '分镜里的问题一旦整集出图就变成整集废图,单镜修不回来。按 findings.action 用 update_shot/split_shot 修完再复审。' +
      '★code=forbidden_term 的 finding 一次列全所有命中(不再只报前几处),带 `hits`:[{shot 镜号, field 字段, term 命中词}],' +
      'field 是 description / image_prompt / video_prompt / sound_effect 之一;先 get_shot_prompts 读该字段现值,再 update_shot 改掉那个词,不用逐字猜。' +
      '★code=shot_size_action_mismatch:这几镜标了中景/近景,动作却是奔跑追逐、腾空跃起等全身动作,出帧会被景别闸反复拒、每次扣费。' +
      '二选一:update_shot 把 shot_type 改成全景/中全景;或保留景别,把动作描述改成只呈现上半身(写明「腰部以上跟拍」);改完 rederive_shot_contract。' +
      '★code=tight_multi_person:这几镜标了特写/大特写,构图契约却要 2 人及以上同框,出图会被判画宽反复拒。三选一:update_shot 放宽到中景/中全景;' +
      'split_shot 拆成正反打两镜;或保留特写、让次要人物只露局部或出画外并 rederive_shot_contract 把契约人数重推为 1。近景多人、过肩构图不报。' +
      '★要表达用光(逆光/侧光/光线明暗)别写进画面描述或提示词,写进 update_shot 的 lighting 字段——它不在禁区词扫描范围,出视频与出图都读它。' +
      '★禁区词判**否定语义**:写「无背景音乐」「不要配乐」不算违规(那是在遵守约束),不必为此改稿。' +
      '★warnings 里的「动作过载」(action_overload,advisory 不拦):一镜塞了超过时长承载量的独立动作,出视频前用 split_shot 拆开或删动作——成片后靠慢放/叠化补救不了。多人各做一件事或本身连贯的一串可忽略。' + REVIEW_PAGE_HINT + AGENT_QC_HINT,
    { episode_id: z.number().int().positive(), base_review_token: BASE_REVIEW_ARG, ...REVIEW_PAGE_ARGS },
    async ({ episode_id, base_review_token, ...page }) => jsonResult(await client.producePost(`/episodes/${episode_id}/review/storyboards`, reviewBody(base_review_token, page))),
  )
  server.tool(
    'review_frames',
    '【第③道硬闸·免费】审查镜头图片层:角色身份锚覆盖(缺定妆图的角色在镜头里必漂)、出图失败率、' +
      '孤儿角色变体、场景图被人物污染。★generate_videos 之前必须先跑本工具——出视频是全链最贵的一步,' +
      '拿着漂移的首帧整集出视频是最典型的废片形态。按 findings.action 修完(多为 generate_character_portraits / ' +
      'generate_shot_frame 单镜重生)再复审。' +
      '★还会报**镜间接缝**(warning,不拦):code=seam_unchained(标了连续却从没做过首尾帧衔接,或发起的衔接重生没落地 / 衔接后首帧又被重生)/' +
      'seam_broken(接过但没接上,或上一镜尾帧在衔接之后又重生过),shots 是「与上一镜的缝有问题」的那一镜。出视频前修最便宜——视频按首帧生成,' +
      '首帧与上镜尾帧对不上,成片就是一次跳切。修法看 action(整集 chain_frames 先 dry_run;单道 chain_shot_from_prev / chain_shot_from)。' +
      '★有相邻镜时响应还带 seam_direction_advisory(提示性,不影响 review_token):相邻镜方向对照(主体跳边/运动反向/景别跳级)的已有结论;' +
      '还没观察过的接缝要先 audit_seam_directions dry_run 报价,客户同意后再执行。' +
      '★按剧灰度还会报**跨镜连续性**(warning,不拦,免费):cross_shot_side_flip(同场相邻镜人物左右站位互换)/ cross_shot_near_duplicate(景别写得不同、首帧却几乎同一画面)/ ' +
      'cross_shot_grade_jump(相邻镜色调跳变)带 pairs(每组两镜镜号 from→to);tail_framing_mismatch(尾帧取景与首帧不一致,照现状出视频大概率作废)。' +
      '单张图看不出这些,出视频前讲给客户、按 action 修最便宜。' +
      FIRST_FRAME_NOT_DELIVERED_HINT + '这些镜首帧有小问题不必重画(重画不改变视频画面),先看组头 / 送得到的镜。' +
      UNCHAINED_SEAM_HINT + KEYFRAME_ADVISORY_HINT + REVIEW_PAGE_HINT + AGENT_QC_HINT,
    { episode_id: z.number().int().positive(), base_review_token: BASE_REVIEW_ARG, ...REVIEW_PAGE_ARGS },
    async ({ episode_id, base_review_token, ...page }) => jsonResult(await client.producePost(`/episodes/${episode_id}/review/frames`, reviewBody(base_review_token, page))),
  )
  server.tool(
    'review_assets',
    '【资产层硬闸·免费】审查本集**出镜**用到的角色形象图、场景图、道具图——覆盖与质量:' +
      '出镜角色缺定妆图 / 缺设定图 / 还在生成 / 生成失败 / 设定图被一致性闸拒收(hint 带拒收理由);' +
      '场景缺空景基板;分镜引用的道具缺道具图 / 被拒;道具图与本镜时代形制冲突;缺色彩脚本(warning)。' +
      '★出完定妆图、设定图、场景图、道具图后都调一次;generate_frames / generate_shot_frame 之前必须审过——' +
      '把返回的 review_token 作为 **asset_review_token**,连同分镜层的 review_token 一起传(两张都要)。' +
      '只看资产本身:出完镜头图不会让它失效;换了定妆图/场景图/道具图会失效,复审即可(免费、秒级)。' +
      'findings 逐条讲给客户(code=问题类型、names=哪个角色/场景/道具、shots=影响的镜号、action=该调哪个工具修)。' + REVIEW_PAGE_HINT + AGENT_QC_HINT,
    { episode_id: z.number().int().positive(), base_review_token: BASE_REVIEW_ARG, ...REVIEW_PAGE_ARGS },
    async ({ episode_id, base_review_token, ...page }) => jsonResult(await client.producePost(`/episodes/${episode_id}/review/assets`, reviewBody(base_review_token, page))),
  )
  server.tool(
    'review_videos',
    '【视频与配音层硬闸·免费】审查本集视频与配音——覆盖与质量:缺视频 / 还在生成 / 生成失败 / 被厂商拒;' +
      '首帧换过而视频还是旧帧出的(video_stale);疑似片尾硬切、无台词镜意外人声(warning);' +
      '配音剧:台词镜缺配音、会开口的角色没音色、缺旁白角色;原声剧:出片时没挂上当前声线的镜、没锁声线的角色;缺配乐(warning)。' +
      '★出完视频、配音(generate_tts)、配乐后都调一次;compose_episode 之前必须审过,带返回的 review_token。' +
      '\n' + PRE_COMPOSE_CHECK_HINT + '返回体的 pre_compose_checks 是同一份清单(结构化,逐项 tool/scope/when/cost)。\n' +
      '更细的检查(要解码画面/音轨)另有 scan_intra_shot_cuts / scan_dialogue_coverage / audit_silent_shot_audio;拼完成片再跑 review_final_cut。' +
      '★返回带 post_production_advisory = 剧本标注「后期」的叙事必需特效还没处理(平台不会合成):原样告诉客户,用 get_post_production_checklist 看清单。' +
      '★findings 里 video_intra_shot_cut = 厂商在单镜片内自行硬切(换机位/机位倒转),逐镜切点秒数与建议裁剪窗口在 intra_shot_cut_advisory(suggested_trim 可直接 trim_shot,免费;为 null 才考虑重出);判据读出视频时与 scan_intra_shot_cuts 留下的探测结果,没扫过的旧视频先跑一次 scan_intra_shot_cuts。' +
      'hit_stop_advisory = 上一次成片里被加了命中定格的镜(画面在打击点停一下),客户嫌卡顿就 set_shot_post 关掉或校正落点。' + REVIEW_PAGE_HINT + AGENT_QC_HINT,
    { episode_id: z.number().int().positive(), ...REVIEW_PAGE_ARGS },
    async ({ episode_id, ...page }) => jsonResult(await client.producePost(`/episodes/${episode_id}/review/videos`, reviewBody(undefined, page))),
  )
  server.tool(
    'submit_qc_report',
    '提交你(agent)亲自看素材做的质检报告。免费。先调对应层的 review_*(script / storyboards / assets / frames / videos),' +
      '按返回的 agent_qc 逐件打开 materials 看、逐条回答 checklist,再调本工具。' +
      '★平台只校验报告**是否完整**,不评判你的结论:checklist 每个 id 都要答(ok / issue / na,issue 必须写 note 说清哪件什么问题);' +
      'materials 里的每个 ref 都要列进 inspected(漏一件就拒收并点名漏了哪些);有问题就 verdict=issues 并在 issues 里逐条写,有问题却报 pass 会被拒。' +
      '★别走过场:没打开看就列进 inspected,等于替客户签了字——出了废片照常扣费。' +
      '★verdict=issues 时这张 token 默认进不了下一步:把问题讲给客户,修完重新 review + 质检;客户明确知情并坚持照现状继续,下一步才带 acknowledge_review:true。' +
      '★suggestions(修改建议):剧本层(agent_qc.suggestions_required=true)报了问题就必须给,其它层可选。每条写 problem + proposal,能直接改字的再给 before/after;' +
      '返回会给每条编号(s1…)。把建议讲给客户,客户选采纳几条 / 全部直接执行 / 不改直接往下做' + MODE_DECIDES('选哪条路;托管=只执行 priority=must 且不改客户原台词的') + '。' +
      '审查之后内容又变了,报告会被拒,重新 review 后按新的 agent_qc 再质检。',
    {
      episode_id: z.number().int().positive(),
      review_token: z.string().describe('对应层 review_* 返回的 review_token(资产层也是这个值,出图时再作为 asset_review_token 传)'),
      verdict: z.enum(['pass', 'issues']).describe("'pass'=本层没问题;'issues'=发现了问题"),
      checklist: z.array(z.object({
        id: z.string().describe('agent_qc.checklist[].id'),
        result: z.enum(['ok', 'issue', 'na']),
        note: z.string().optional().describe('result=issue 时必填:哪一件(ref)、看到了什么问题'),
      })).describe('agent_qc.checklist 里每一项都要回答'),
      inspected: z.array(z.string()).describe('亲自打开看过的素材 ref(agent_qc.materials[].ref),必须一件不漏'),
      issues: z.array(z.object({
        ref: z.string().optional().describe('哪一件(materials 的 ref)'),
        problem: z.string().describe('看到的具体问题'),
        action: z.string().optional().describe('建议怎么修(用哪个工具)'),
      })).optional().describe("verdict='issues' 时至少一条"),
      summary: z.string().optional().describe('给客户看的一段质检小结'),
      suggestions: z.array(z.object({
        ref: z.string().optional().describe('针对哪一件(materials 的 ref,如 script:original / script / prop:12)'),
        problem: z.string().describe('什么问题'),
        proposal: z.string().describe('具体怎么改(给客户看、也是你执行修改的依据)'),
        before: z.string().optional().describe('能直接改字时:原文片段(逐字,便于定位替换)'),
        after: z.string().optional().describe('能直接改字时:改成什么'),
        priority: z.enum(['must', 'should', 'could']).optional().describe('must 不改会出问题 / should 建议改 / could 可改可不改;默认 should'),
      })).max(50).optional().describe('修改建议,最多 50 条。剧本层报了问题必填,客户可采纳或直接执行'),
    },
    async ({ episode_id, ...report }) => jsonResult(await client.producePost(`/episodes/${episode_id}/review/qc-report`, report)),
  )
  server.tool(
    'review_all',
    '(推荐·免费)三层一次跑完的整体体检:剧本+分镜+镜头图片。开工前摸底、交付前复查用。' +
      '★它**不发 review_token** —— 进收费步前仍需对应层的 review_script / review_storyboards / review_frames 各跑一次' +
      '(闸认的是「针对当前产出物刚审过」,不是「审过一次」)。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/review/all`)),
  )
  server.tool(
    'quote_autofill',
    '报价:autofill_storyboards 要多少点。零扣费、不改任何数据。口径与补全本身一致:只填空模式下已经没有空缺的镜跳过、不计费;overwrite:true 全部计费。' +
      '返回 { shots_to_fill(会真正调 AI 的镜数), shots_skipped_no_gap(没有空缺、跳过不扣费的镜数), estimated_points(预算上沿,按它备余额), typical_points(通常花费) }——' +
      '两个点数都告诉客户,客户同意后再用**同样的** overwrite / storyboard_ids 调 autofill_storyboards。补全是后付文本步,报价不发 quote_id,也不锁价。',
    {
      episode_id: z.number().int().positive(),
      overwrite: z.boolean().optional().describe('与 autofill_storyboards 相同:true=覆盖已有字段、全部计费(默认 false 只填空缺)'),
      storyboard_ids: z.array(z.number().int().positive()).min(1).max(50).optional()
        .describe('与 autofill_storyboards 相同:只报这些镜(本集镜 id,1~50 个);不传 = 整集。含别集的镜 → 400'),
    },
    async ({ episode_id, overwrite, storyboard_ids }) => jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/autofill/quote`, {
      ...(overwrite ? { overwrite } : {}),
      ...(storyboard_ids ? { storyboard_ids } : {}),
    })),
  )
  server.tool(
    'autofill_storyboards',
    '(推荐)AI 一键给全集(或 storyboard_ids 指定的几镜)分镜补全空缺字段,默认**只填空缺、不覆盖已有**(overwrite=true 才覆盖)。提升分镜完整性,出图前做。后台异步,文本步后付(按实际调 AI 的镜计费)。' +
      '★跑之前先确认角色/场景/道具绑定无误(对照客户原稿逐镜核对 get_storyboards 的 character_ids / scene_id / prop_ids)。' +
      '补全之后发现漏绑用 update_shot 补绑即可,**不要整集重导**——重导会替换分镜、补全结果作废、要重新付费。' +
      '★**先 quote_autofill 报价**(同样的 overwrite / storyboard_ids),把 shots_to_fill 与 estimated_points / typical_points 告诉客户,**客户同意再跑**本工具。' +
      '★跑完用 get_autofill_status 看回执(写了哪些字段各几镜、跳过几镜、还缺几镜契约)告诉客户——补全写的内部字段 get_storyboards 读不到,别让客户以为白扣。' +
      '★拆镜落库时平台已自动补过一轮:只填空模式下已没有空缺的镜(六个叙事文本字段都已有、有台词的镜声音方向也已有,契约阀开时契约也已有)直接跳过,不调 AI、不扣费;overwrite:true 才会整集重跑并逐镜计费。' +
      '★补全写的是叙事/节奏类内部字段与构图契约,get_storyboards / get_shot_prompts 不返回这些字段,回读看不到变化属正常,看 get_autofill_status 回执里的计数即可;它**不改**出图/视频提示词正文。' +
      '★平台开启契约自动补全时,也会尝试给**没有构图契约**的镜补上契约(是否开启以导入回执 contract_coverage 的 note 为准;可见人数/主体范围/景别,出图与审核都按它判;默认 overwrite:false 时已有契约不动,**overwrite:true 会连已有契约一起重写**)——导入时关了 auto_complete、回执 contract_coverage 的 note 指向本工具的,出图前调一次。本集已有补全在跑时本次**不排队**(防重复点击重复扣费),新导入的镜要等 get_autofill_status 到 done 后再调。' +
      '★想先小范围试跑看效果:传 storyboard_ids(1~50 个本集镜 id,用 get_storyboards 取),只补这些镜,其它镜不调 AI、不扣费;不传 = 整集。本集已有补全在跑时子集不启动,回执 started=false、reason=fill batch already running,等 get_autofill_status 到 done 再调。',
    {
      episode_id: z.number().int().positive(),
      overwrite: z.boolean().optional().describe('true=覆盖已有字段(默认 false 只填空缺)'),
      storyboard_ids: z.array(z.number().int().positive()).min(1).max(50).optional()
        .describe('只补这些镜(本集镜 id,1~50 个),其它镜不调 AI、不扣费;不传 = 整集。含别集的镜 → 400'),
    },
    async ({ episode_id, overwrite, storyboard_ids }) => jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/autofill`, {
      ...(overwrite ? { overwrite } : {}),
      ...(storyboard_ids ? { storyboard_ids } : {}),
    })),
  )
  server.tool(
    'enhance_shot_prompts',
    '(可选增强·★非必须·有副作用)AI 批量增强全集 image_prompt。★会**改写已有 prompt**(含手调的);且**务必 generate_frames 之前**做——' +
      '出图后再改 prompt 会让图陈旧、要重生浪费钱。非跑通一部片的必需,客户点名再做。后台异步,文本步后付。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/enhance-prompts`)),
  )
  server.tool(
    'complete_ending_motifs',
    '(可选增强·★非必须·条件性)给结尾段补全缺失的视觉母题(嫁接视觉回响到结尾镜)。' +
      '★前置:该剧已设 motifs(没设=空操作);会**改结尾镜 action/描述**,务必出图前做(否则结尾镜已出图会陈旧)。后台异步,文本步后付。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/storyboards/complete-motifs`)),
  )

  // ---------- 出首帧(frames) ----------
  server.tool(
    'tail_frame_plan',
    '★免费只读:这一集**哪几镜需要独立尾帧**(末态≠首态的镜——大运镜/物体脱手/状态改变)。' +
      '运镜镜(摇/推/拉/移/升降,起止画面不同)按剧灰度计入;运镜要写进分镜的 movement 或 action(如「镜头缓慢向下摇到…」),只写在提示词里的「固定机位」会被当成静止。' +
      '判定用的就是平台出视频时那套判据,你自己是猜不出来的,所以出完首帧务必调一次。' +
      '返回 shots_needing_last_frame(总数)、ready(已有首帧、现在就能补尾帧的镜)、' +
      'pending_first_frame(还需要尾帧但首帧尚未落地的镜——等首帧出完再调一次本工具)。' +
      '★只列**出视频时送得到**的尾帧(与 quote_videos 的 frame_delivery 同一判据):场景组内镜(group_unit)、续拍镜、' +
      '下游会把尾帧换成首帧的镜(static_shot_last_eq_first)等送不到的,不进 ready/pending、批量出尾帧不派发不计价,' +
      '单列在 not_delivered(带 reason/message)。少数送不到但保留的镜(客户显式要过独立尾帧、或运镜镜要它给下一镜当接缝锚)' +
      '仍在 ready/pending 里(本工具的 shots_needing_last_frame 也算上它们),但标 tail_delivered=false——此镜尾帧不会送达视频,只在 chain_frames 当接缝锚时有用,先跟客户说清再出;' +
      'generate_frames(first_frame) 回执里的 shots_needing_last_frame 不含这些镜(单列 last_frame_seam_anchor_only),两个数对不上就是这个原因。' +
      '★批量 frame_type=last_frame 会把这些保留镜也一起出、一起计价——ready/pending 全是 tail_delivered=false 时,客户不要接缝锚就别出尾帧。' +
      '拿到 ready 清单后:quote_frames + generate_frames 带 frame_type=last_frame 即可批量补。' +
      '★尾帧补完(或本工具报 0)之后的下一步是接缝:chain_frames(dry_run:true) 看计划与预估、客户确认后执行,再 review_frames。' +
      FIRST_FRAME_NOT_DELIVERED_HINT + KEYFRAME_ADVISORY_HINT +
      '★跳过尾帧不会报错,但那些镜出视频时只有首帧一个锚,末态由模型自由发挥——' +
      '动作做不到位多半就是这么来的。' +
      '★大运镜例外:出视频只送首帧(防首尾硬插值变形),平台生成的大运镜尾帧不送进视频,补了救不了结尾画面(所以它们标 tail_delivered=false 或进 not_delivered)。' +
      '客户要钉住大运镜的结尾,只有两条路:改成固定机位(update_shot 把 camera_movement 写成「固定」,并删掉 action 与 video_prompt 里的推/拉/摇/移/升降/环绕/变焦等运镜词——平台按这三处的运镜关键词判大运镜、不看幅度,只写「小幅摇镜」照样判中),或上传客户自有尾帧(upload_shot_frame frame_type=last_frame,上传的尾帧会送达)。零扣费,可随时调。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/frames/tail-plan`)),
  )
  server.tool(
    'quote_frames',
    '报价:给某一集批量出帧要多少点。返回 frames_to_generate、estimated_points、quote_id。零扣费。' +
      'frame_type 默认 first_frame(只给缺首帧的镜出);last_frame 只给「已有首帧且缺尾帧」的镜出;both 两者都补。' +
      '★报价按**实际会用的模型与分辨率**分档,响应带 price_breakdown(逐档张数与单价);' +
      '打算在 generate_frames 里临时换模型,报价时就要把同一个 image_model 传进来,否则两边不是一个价。' +
      '★两边必须传同一个 image_model —— 不一致会被直接拒(400 IMAGE_MODEL_MISMATCH),因为模型决定计费档,不同源就是「预估≠扣费」。两边都不传也算一致(用该剧设定的模型)。已下架的型号(FLUX 全系列)一律拒收,别再传。' +
      '★响应带 frame_contract_advisory 时,列出的镜构图契约(画面里几人、主体是人物还是局部/道具)可能已过期或与绑定矛盾——出图仍按旧契约来;先讲给客户,同意后对这些镜调 rederive_shot_contract 再重新报价。' +
      FIRST_FRAME_NOT_DELIVERED_HINT +
      '客户只想为送得到视频的首帧付费时,带 first_frame_scope:\'delivered_only\' 重新报价(这些镜不出首帧、也不出尾帧;generate_frames 按报价时的范围出,不用再传)。' +
      '代价:它们没有首帧就没有审片画面;之后改分镜 / 换引擎让场景组拆开,这几镜改逐镜出视频,届时 quote_videos 会报 no_first_frame,要先补首帧。' +
      QUOTE_RANGE_HINT,
    {
      episode_id: z.number().int().positive(),
      frame_type: FRAME_TYPE_ARG.optional().describe('默认 first_frame;last_frame=补尾帧;both=首尾都补'),
      image_model: z.string().optional().describe('按这个模型报价(★须与随后 generate_frames 传的一致,否则 generate 会 400;不传=用 drama 级设定,默认 ChatGPT Image 2.5 Flare)'),
      first_frame_scope: z.enum(['all', 'delivered_only']).optional().describe("默认 all=所有缺首帧的镜都出;delivered_only=只出整集出视频时送得到的首帧(first_frame_not_delivered 里的镜不出)。generate_frames 跟随报价"),
    },
    async ({ episode_id, frame_type, image_model, first_frame_scope }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/frames/quote`, { frame_type, image_model, first_frame_scope })),
  )
  server.tool(
    'generate_frames',
    '确认后批量出帧:后台异步。用 get_storyboards 轮询,first_frame_image/last_frame_image 逐镜填充即完成。' +
      '★图片生成较慢——每张几十秒到数分钟(尤其高清模型),整集可能十几分钟。轮询看 frame_status:' +
      '**pending=还在生成(继续耐心等,别当失败、别重复调 generate_frames,重复触发=白花钱)**、' +
      'ready=完成、failed=才是真没出成(对客户转述用 frame_status_label——多为「未通过质检」「未出图」,别照枚举说「失败」;判分支仍看 fail_reason/retryable)。别因为「等了一会儿还没出」就判定生成失败或重试。' +
      '出视频前必须先出帧,否则视频会退化成无一致性锚点的画面。' +
      '★**出帧前先把两个锚备齐**:定妆图(generate_portraits_and_sheets,锚人)与' +
      '空景基板(generate_scene_images,锚景)。缺基板不会拦你,但每个场景的第一镜会没有背景锚' +
      '(平台的兜底补图只惠及同场景后续镜),背景从首镜起就开始漂。' +
      '用 get_pipeline_status 的 generate_scene_images 步核对 completed/total。' +
      'frame_type 要与 quote_frames 用的一致(默认 first_frame)。' +
      'frame_type=last_frame / both 只给 tail_frame_plan 列出的镜出尾帧:出视频时送不到的尾帧(组内镜等,见 tail_frame_plan 的 not_delivered)不派发、不扣费。' +
      '★这是**批量补缺帧**:只给「缺该帧」的镜出图,已有首帧的镜会跳过——这是正常设计、不是"系统拒绝重出"。' +
      '要**重出/重画某一镜已有的帧**(如换了定妆图要让新图生效),用 generate_shot_frame(单镜重生,平台带身份锚),不是这个工具、更不是自制图 upload_shot_frame。' +
      '★**本工具默认只出首帧,出帧是两趟**:首帧出完必须调一次免费的 tail_frame_plan——它按平台自己的判据告出哪几镜需要独立尾帧' +
      '(末态≠首态:大运镜/物体脱手/状态改变,占比约三成,你自己猜不出来),再用 frame_type=last_frame 批量补。' +
      '生产实测 32 集里 30 集整集只出了首帧、其中 23 集一路出完视频:那些镜出视频时只有首帧一个锚,末态由模型自由发挥。' +
      '本工具响应体里的 shots_needing_last_frame 只数**出视频时送得到**的尾帧,不为 0 就别直接去 review_frames;' +
      '为 0 而带 last_frame_seam_anchor_only=N 时,那 N 镜尾帧送不进视频(如细微运动镜只送首帧),只在 chain_frames 当接缝锚时有用,不需要就别花钱出。' +
      '★响应里的 frames_planned 是**计划数,不是已成功数**——本接口在后台派发循环开跑之前就返回了。' +
      '真实进度只看 get_storyboards 的 first_frame_image / get_jobs 的逐条生成记录;' +
      '余额不足(402)会中止整批,此时轮询再久也不会有结果,应去查余额而不是继续等。' +
      '首帧范围(first_frame_scope)跟随报价,不用再传。' +
      '★★**个别镜反复出不来、其余镜都好了**:那不是等得不够久,是这几镜被内容闸连拒。' +
      '看 get_storyboards 的 fail_reason(repeat_rejected / diagnosis_required / needs_content_fix / contract_rejected),' +
      '若 diagnosis_required,先按 fail_hint 诊断已有候选;审计错误先重审,证据不足先复核,不要原样重抽或擅自改剧本。' +
      '然后**跑 run_precheck**(事后也能跑,会告诉你是哪种矛盾),按它的提示用 update_shot 改景别/描述/绑定角色再重生。' +
      '别继续 generate_frames 空转,也别把客户支去外部工具做图——外部图绕开身份锚与帧审计,人脸服装画风必漂。' +
      REVIEW_GATE_HINT('review_storyboards', '分镜') + ASSET_GATE_HINT + CONFIRM_HINT,
    {
      episode_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_frames'),
      ...REVIEW_ARGS,
      ...ASSET_REVIEW_ARG,
      frame_type: FRAME_TYPE_ARG.optional().describe('默认 first_frame,须与报价时一致'),
      image_model: z.string().optional().describe('临时覆盖本次出图模型(★必须与 quote_frames 传的那个一致,否则 400;不传=用 drama 级设定,默认 ChatGPT Image 2.5 Flare)。可选:' +
        'gpt-image-2.5-flare(默认·基础11点+每张参考图18点)/gpt-image-2.5-sunburst(同价·中文字形与细节更准)/' +
        'gemini-3.1-flash-image(Nano Banana 2·71点)/gemini-3-pro-image(Nano Banana Pro·更精细·175点)/' +
        'gemini-3.1-flash-lite-image(Nano Banana 2 Lite·便宜·31点)/doubao-seedream-5-0-260128(Seedream 5.0)'),
      confirm_stale_contract: z.boolean().optional().describe('★默认不传。本镜构图契约已过期时出图会被拦下(409 frame_contract.stale,未扣费、报价未消耗):正解是 rederive_shot_contract 重推。只有**客户确认改动只是措辞、画面人数与主体都没变**时才带 true 放行' + ALWAYS_ASK('confirm_stale_contract ')),
      allow_era_ref_conflict: z.boolean().optional().describe('★默认不传。时代审核判定角色定妆参考与时代设定冲突时,出图会被拦下(未扣费):客户上传的定妆图及其派生图报 400 ERA_USER_REF_CONFLICT,平台生成的定妆图报 era_identity_ref_blocked。**先把冲突原因告诉客户、由客户确认造型无误**后才带 true' + ALWAYS_ASK('allow_era_ref_conflict ') + ':这些图保留不剔、照常出图。造型真不对就改定妆图,时代设定错了就 set_era_contract'),
    },
    async ({ episode_id, quote_id, frame_type, image_model, review_token, asset_review_token, acknowledge_review, auto_acknowledge, allow_era_ref_conflict, confirm_stale_contract }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/frames/generate`, {
        quote_id, frame_type, image_model, review_token, asset_review_token, acknowledge_review, auto_acknowledge, allow_era_ref_conflict, confirm_stale_contract,
      })),
  )

  // ---------- 单镜出帧/重生(改某一镜的画面走这里,别去外部平台出图再传回来) ----------
  const CONTINUITY_MODE_ARG = z.enum(['auto', 'independent', 'follow_previous']).optional().describe(
    '首帧的跨镜承接方式(只对 first_frame/both 的首帧生效):不传=auto,平台按剪辑意图、在画角色、景别与构图判断要不要把上一镜尾帧钉在参考图第 1 位;' +
    'independent=这一镜独立出,绝不带上一镜画面(跳切、换场、局部特写);follow_previous=强制承接上一镜(即使两镜之间标了切)。★报价与生成须传同一个值,否则 409 重新报价')
  server.tool(
    'quote_shot_frame',
    '报价:重画/补出**某一镜的某一帧**要多少点(一帧=一张图)。返回 estimated_points、quote_id。零扣费。' +
      '客户说「第 N 镜画错了/要改」时用它,而不是拿别的图像平台出图再 upload_shot_frame。' +
      '★响应带 billing_kind/unit_points(实际计费档与单价);要在 generate_shot_frame 里换模型,报价时传同一个 image_model。' +
      '★两边必须传同一个 image_model —— 不一致会被直接拒(400 IMAGE_MODEL_MISMATCH),因为模型决定计费档,不同源就是「预估≠扣费」。两边都不传也算一致(用该剧设定的模型)。已下架的型号(FLUX 全系列)一律拒收,别再传。' +
      '★frame_type=both 时,平台判这一镜不需要独立尾帧(末态≈首态、没有运镜)会只出首帧:报价 frames_to_generate=1、只计首帧,并带 last_frame_skipped 说明原因——**原样告诉客户尾帧不会出**。' +
      '客户确实要尾帧(例如起止画面不同的运镜)就报价与生成都带 force_independent_last_frame:true。' +
      '★响应带 frame_contract_advisory 时,列出的镜构图契约(画面里几人、主体是人物还是局部/道具)可能已过期或与绑定矛盾——出图仍按旧契约来;先讲给客户,同意后对这些镜调 rederive_shot_contract 再重新报价。' +
      '★出首帧(first_frame/both)时响应带 continuity:follows_previous_shot=true 表示上一镜尾帧会钉在参考图第 1 位(承接上一镜的人物、姿势与机位),note 说明原因。' +
      '这一镜不该接上一镜(跳切、换场、只拍手/道具的局部特写等),报价与生成都带 continuity_mode:\'independent\'。' +
      '★响应带 first_frame_not_delivered 时,本镜首帧整集出视频时不送进视频(场景组只送组头首帧 / 续拍),重出只改审片与接缝参考、不改视频画面——先告诉客户再确认。' +
      '★auto_chain_after_frame.will_fire=false:单镜出帧 / 采用落定后平台不会自动重画相邻镜首帧;要接缝走 chain_frames(先 dry_run 报价)。' +
      QUOTE_RANGE_HINT,
    {
      storyboard_id: z.number().int().positive(),
      frame_type: FRAME_TYPE_ARG.optional().describe('默认 first_frame;both=首尾各一张'),
      image_model: z.string().optional().describe('按这个模型报价(★须与随后 generate_shot_frame 传的一致,否则 generate 会 400;不传=用 drama 级设定,默认 ChatGPT Image 2.5 Flare)'),
      force_independent_last_frame: z.boolean().optional().describe('只对 frame_type=both 有意义:true=客户明确要独立尾帧,不让平台判据跳过(报价按首尾两张算)。★须与 generate_shot_frame 传的一致,否则 409 重新报价'),
      continuity_mode: CONTINUITY_MODE_ARG,
    },
    async ({ storyboard_id, frame_type, image_model, force_independent_last_frame, continuity_mode }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/frame/quote`, { frame_type, image_model, force_independent_last_frame, continuity_mode })),
  )
  server.tool(
    'generate_shot_frame',
    '确认后给**某一镜**出帧或重生该帧(异步)。这是修某一镜画面的正路:平台会带上该镜的角色身份锚、' +
      '场景/道具参考图、画风锚与帧审计,重生出的图与全片一致;用外部工具出图再上传会绕开这整条链路,人物/服装/画风必漂。' +
      '重生会覆盖该帧现有图(含此前上传的),并把本镜视频标为待重生。尾帧需本镜首帧已就绪(否则先用 first_frame 或 both)。' +
      '完成判据:轮询 get_storyboards 看该镜 first_frame_image/last_frame_image 变化。' +
      '★回执的 frames_dispatched 是真派出去的张数;both 的尾帧被平台判为不需要时会带 skipped_frames(没出、没扣尾帧的钱),原样告诉客户。' +
      '出首帧的回执带 continuity(这次承接没承接上一镜、原因);continuity_mode 须与报价时一致,否则 409 重新报价。\n' +
      '★继承重开(reopen_pair_id):get_storyboards 某镜带这个字段时,原样传进来可以只重掷首尾帧里' +
      '真正有问题的那一侧——另一侧此前已经生成好的候选原样保留,不重新生成、不重新计费。传了它就' +
      '不用再传 frame_type(会被忽略,由平台判定该重哪一侧);quote_id 仍要用 quote_shot_frame 报价' +
      '(frame_type 传 first_frame 或 last_frame 均可,单帧同价)。若该镜没有 reopen_pair_id 字段' +
      '(不满足继承条件),这个参数不要传,走常规 frame_type 重试。\n' +
      '★★出尾帧若被拦下并提示「此镜标为状态改变,但没有任何地方说明结束时是什么样子」:' +
      '正解是用 update_shot 把结束状态写进 last_frame_prompt 再出,**别直接加 allow_missing_terminal 硬上**——' +
      '这类镜照现状出尾帧的历史成功率只有 9.4%(有终态描述的 40.2%),硬上多半是白扣一次钱。' +
      '只有确认这一镜就是要「几乎不变」的画面时才带那个参数。' + SHOT_REGEN_HINT('重出帧最多 3 轮(一次调用算一轮,both 也算一轮)') + REVIEW_GATE_HINT('review_storyboards', '分镜') + ASSET_GATE_HINT + CONFIRM_HINT,
    {
      storyboard_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_shot_frame'),
      ...REVIEW_ARGS,
      ...ASSET_REVIEW_ARG,
      frame_type: FRAME_TYPE_ARG.optional().describe('默认 first_frame,须与报价时一致;传了 reopen_pair_id 时会被忽略'),
      replace_user_frame: z.boolean().optional().describe('默认 true(显式重生允许覆盖已上传帧);传 false 则保护已上传帧'),
      reopen_pair_id: z.string().optional().describe('来自 get_storyboards 该镜的同名字段;只重掷有问题的那一侧,不必再传 frame_type'),
      image_model: z.string().optional().describe('临时覆盖本次重画的图片模型(★必须与 quote_shot_frame 传的那个一致,否则 400 IMAGE_MODEL_MISMATCH;不传=用 drama 级设定,默认 ChatGPT Image 2.5 Flare);取值同 generate_frames'),
      allow_missing_terminal: z.boolean().optional().describe('★逃生门,默认不传。本镜标为「状态改变」却没写终态时,出尾帧会被前置闸拦下;带 true 表示「我知道,照现状出」。正解是先 update_shot 补 last_frame_prompt——那类镜照现状出的成功率 9.4%,这个参数只用于确认本镜就该「几乎不变」的场合'),
      force_independent_last_frame: z.boolean().optional().describe('只对 frame_type=both 有意义:true=客户明确要独立尾帧,绕过平台判据(★须与 quote_shot_frame 传的一致)'),
      continuity_mode: CONTINUITY_MODE_ARG,
      confirm_stale_contract: z.boolean().optional().describe('★默认不传。本镜构图契约已过期时出图会被拦下(409 frame_contract.stale,未扣费、报价未消耗):正解是 rederive_shot_contract 重推。只有**客户确认改动只是措辞、画面人数与主体都没变**时才带 true 放行' + ALWAYS_ASK('confirm_stale_contract ')),
      allow_era_ref_conflict: z.boolean().optional().describe('★默认不传。时代审核判定角色定妆参考与时代设定冲突时,出图会被拦下(未扣费):客户上传的定妆图及其派生图报 400 ERA_USER_REF_CONFLICT,平台生成的定妆图报 era_identity_ref_blocked。**先把冲突原因告诉客户、由客户确认造型无误**后才带 true' + ALWAYS_ASK('allow_era_ref_conflict ') + ':这些图保留不剔、照常出图。造型真不对就改定妆图,时代设定错了就 set_era_contract'),
      ...SHOT_REGEN_ARG,
    },
    async ({ storyboard_id, quote_id, review_token, asset_review_token, acknowledge_review, auto_acknowledge, frame_type, replace_user_frame, reopen_pair_id, image_model, allow_missing_terminal, force_independent_last_frame, continuity_mode, allow_era_ref_conflict, customer_approved_more_regens, confirm_stale_contract }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/frame/generate`, { quote_id, review_token, asset_review_token, acknowledge_review, auto_acknowledge, frame_type, replace_user_frame, reopen_pair_id, image_model, allow_missing_terminal, force_independent_last_frame, continuity_mode, allow_era_ref_conflict, customer_approved_more_regens, confirm_stale_contract })),
  )

  // ---------- 镜头图局部返修(只修一小块,其余像素原样保留;按剧灰度) ----------
  const LOCAL_EDIT_ARGS = {
    storyboard_id: z.number().int().positive(),
    frame_type: z.enum(['first_frame', 'last_frame']).optional().describe('默认 first_frame'),
    base_image_url: z.string().describe('★该镜**当前**这一帧的地址(get_storyboards 的 first_frame_image / last_frame_image 原样传)。帧换过会 409 BASE_FRAME_CHANGED,防止改的是旧图'),
    regions: z.array(z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })).describe('修改区:归一化矩形(0~1,相对画面宽高,x/y 是左上角),1~8 块,合计不超过画面 40%(超过请走 generate_shot_frame 整张重画)。框紧一点:框外像素平台保证不变,框越大越容易连带改到已确认的细节'),
    instruction: z.string().describe('这块要改成什么,一句话说清(≤500 字),例如「嘴闭上、表情平静」「去掉发丝边缘的白边」'),
    edit_kind: z.enum(['face', 'mouth', 'hair', 'costume', 'hand', 'edge_cleanup', 'object_remove', 'other']).describe('修改类型。face / mouth = 修脸类:必须带 character_id;face / mouth / hair / costume 生成后会过身份审计'),
    character_id: z.number().int().positive().optional().describe('修脸类(face / mouth)必填:改的是哪个角色的脸,贴回后按他做身份审计。平台**不送定妆图**(送了模型会直接画成定妆图),只要求「同一个人」。hair / costume 可选'),
    candidates: z.number().int().min(1).max(4).optional().describe('出几个候选,默认 2,最多 4。每个候选单独计费'),
  }
  server.tool(
    'quote_local_frame_edit',
    '报价:**局部修改某一镜的某一帧**(修脸、闭嘴、去毛边、擦掉多出来的东西)要多少点。零扣费。' +
      '客户只想改画面的一小块时用它,别拿外部图像工具改完再 upload_shot_frame——外部工具会连带改动已确认的其他细节、绕开身份锚与审计、来源链也断了;' +
      '要整张重画才用 quote_shot_frame / generate_shot_frame。' +
      '平台把修改区按羽化蒙版贴回原图:框外像素原样保留,只有框内被改。' +
      '★计费:每个候选按一次出图扣(unit_points × candidates;张数固定,estimated_points 就是实扣,typical_points 与它相等)。' +
      '**被平台判据拒掉的候选(贴回有接缝、没改到、身份审计不过)一律不退点**——报价时就要把这一点和点数一起讲给客户。厂商出图失败由平台自动退。' +
      '★按剧、按类型灰度开放:没开放回 403 LOCAL_FRAME_EDIT_UNAVAILABLE,响应里 open_kinds 列出已对所有剧开放的类型(如 object_remove);要改的类型不在里面就只能 generate_shot_frame 整张重画。' +
      '修脸类不带 character_id 回 400 CHARACTER_REQUIRED;修脸不送定妆图(只送底图局部),贴回后比对人脸判是不是同一个人(判不像的拒、拿不准的交人看,都照常计费)。',
    LOCAL_EDIT_ARGS,
    async ({ storyboard_id, ...rest }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/frame/local-edit/quote`, rest)),
  )
  server.tool(
    'local_frame_edit',
    '确认后**局部修改某一镜的某一帧**(异步,扣费)。参数必须与 quote_local_frame_edit 那次完全相同(区域 / 指令 / 类型 / 角色 / 候选数 / 底图任一项变了 → 409 QUOTE_PARAMS_CHANGED,重新报价即可,免费)。' +
      '返回 edit_id,之后用 get_local_frame_edit 轮询。' +
      '★**不会自动替换当前帧**:候选出完先给客户看(composited_url),客户选定后调 adopt_local_frame_edit 才写进这一镜、并把本镜视频标为待重生;不采用,当前帧就不变。' +
      '★被判据拒掉的候选照常计费、不退点。' + REVIEW_GATE_HINT('review_storyboards', '分镜') + ASSET_GATE_HINT + CONFIRM_HINT,
    { ...LOCAL_EDIT_ARGS, quote_id: z.string().describe('来自 quote_local_frame_edit'), ...REVIEW_ARGS, ...ASSET_REVIEW_ARG },
    async ({ storyboard_id, ...rest }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/frame/local-edit/generate`, rest)),
  )
  server.tool(
    'get_local_frame_edit',
    '查一次局部返修的进度与结果(免费)。status=running 继续等;completed 后逐个候选看:' +
      'composited_url(贴回原图后的成品,给客户看的就是它)、verdict(pass=可直接用;warn=能用但要人看——REGION_SEAM_WARN 边界可能有接缝 / EDIT_NOT_APPLIED 基本没改到 / IDENTITY_NEEDS_REVIEW 修脸后人脸比对分在灰区、平台不自动放行 / IDENTITY_NOT_JUDGEABLE 侧脸·低头·脸太小等判不了 / IDENTITY_COMPARE_LOW 旧版身份比对分偏低 / IDENTITY_AUDIT_UNAVAILABLE 身份没审成;' +
      'reject=不建议用——REGION_MISALIGNED 贴回错位 / IDENTITY_MISMATCH 修脸后人脸比对判定换了人 / IDENTITY_AUDIT_REJECTED 帧审计不过,可能是原帧本身的构图问题)、reason_text(每条原因的中文说明,原样讲给客户)、metrics、identity_audit、' +
      'identity_compare(修脸类身份比对:method=face_embedding 时按人脸特征向量判——与修改前同一张脸相似度 ≥0.75 放行、<0.60 判不像、中间交人看,vlm_reference 只记录;没有 method 字段的是旧版,只作参考)。★修脸结果仍要亲眼看是不是同一个人——侧脸、低头、小脸时平台判不了。' +
      '下载 composited_url 亲眼看过、讲给客户,客户选定后用 adopt_local_frame_edit。被拒候选不退点(包括原帧本身问题导致帧审计不过的)。',
    { storyboard_id: z.number().int().positive(), edit_id: z.string().describe('来自 local_frame_edit') },
    async ({ storyboard_id, edit_id }) =>
      jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/frame/local-edit/${encodeURIComponent(edit_id)}`)),
  )
  server.tool(
    'adopt_local_frame_edit',
    '采用某个局部返修候选:把它写成这一镜的当前帧(免费)。与上传帧同一套后续处理:本镜视频标为待重生、相邻接缝跟着修。' +
      '★只在客户看过并选定后调用。返修之后这一帧若已换过 → 409 BASE_FRAME_CHANGED(对当前帧重新发起);' +
      'verdict=reject 的候选默认拒绝采用(409 CANDIDATE_REJECTED),客户看过坚持要用才带 accept_rejected:true。',
    {
      storyboard_id: z.number().int().positive(),
      edit_id: z.string().describe('来自 local_frame_edit'),
      generation_id: z.number().int().positive().describe('要采用的候选(get_local_frame_edit 里的 generation_id)'),
      accept_rejected: z.boolean().optional().describe('默认不传。verdict=reject 的候选客户看过仍坚持要用时才传 true'),
    },
    async ({ storyboard_id, edit_id, generation_id, accept_rejected }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/frame/local-edit/${encodeURIComponent(edit_id)}/adopt`, { generation_id, accept_rejected })),
  )

  // ---------- 出视频(videos,大额) ----------
  server.tool(
    'quote_videos',
    '报价:给某一集批量出视频要多少点(与实际扣费同函数,较准)。返回 estimated_points、quote_id。零扣费。' +
      '⚠️ 视频是大额花费,务必把点数清楚告诉用户并等其确认。' +
      '\n★分辨率:成片画布按剧的画幅定(如 16:9 = 1920x1080),镜头源分辨率由所选视频模型 / resolution 决定(如 720p = 1280x720);源低于画布时成片是**放大**出来的、不增加实际清晰度,报价时一并讲给客户。' +
      '\n★**shot_billing = 逐镜计费明细**(duration_sec 镜长 / billed_sec 计费秒数 / points):视频按厂商实际出片秒数计费,短于引擎最低计费秒数的镜按最低秒数计' +
      '(Seedance 与 MiniMax H3 4 秒、可灵 4.0 3 秒、WAN 3.0 2 秒),成片仍按镜长剪辑。advisories 出现 short_shot_min_billing 就把它的说明原样讲给客户' +
      '(多少镜、多计几秒、为什么比按镜长算的贵),客户要省就合并相邻短镜成场景组或换引擎后重新报价。' +
      '\n★**frame_delivery = 本次逐镜真正送到厂商的帧**:列出有独立尾帧的计价镜,以及首帧不送达的计价镜(带 reason,如 reference_video_exclusive=挂了定妆视频锚/运动参考);' +
      'first_frame.verified=false = 预览没跑完、送不送未核验,别当已送达讲,可逐镜 quote_regenerate_shot_video 核对;没列出的计价镜 = 已核验首帧照常送达、无独立尾帧。advisories 里出现 av_anchor_strips_frames = 这些镜被角色定妆视频锚剥掉首尾帧,' +
      '把镜号讲给客户,要保住首尾帧就 get_av_anchors 看来源、客户同意后 clear_character_av_anchor 摘锚再重新报价。' +
      '\n★**只计这次真会派发的镜**:已出视频的镜整集续跑时跳过,不重出不计价——shots_total = 这次计价的镜数(不是集内总镜数),' +
      'shots_already_done = 已出视频、这次跳过的镜数。例外:场景组只要有一镜没出视频就**整组重出**,组内已出的镜同样计价。' +
      '全部已出视频 ⇒ 400(没有可派发的镜,要重出某镜用 regenerate_shot_video)。' +
      '\n★**local_static = 由平台本地渲染成静帧的镜**(回执带该字段时才有):这些镜的描述被判为黑场 / 字卡类画面(origin=black_shot),' +
      '或首帧和尾帧是客户锁定的同一张图(origin=locked_freeze),出视频时不调厂商、视频按 0 点计——已含在 estimated_points 里,' +
      'shot_billing 对应行 points=0 并带 local_static。把 local_static.message 原样讲给客户;origin=black_shot 的镜如果本该有动作,' +
      '先 update_shot 改掉描述里的黑场 / 黑屏 / 字卡字样再重新报价,否则出来就是一张不动的图。场景组内的镜随组一次出,不适用这一条;' +
      '例外:场景组的**第一镜**是这类镜时,整组会拆成逐镜出(第一镜 0 点,其余组员各按单镜计价),报价已按此计算。' +
      '报价之后若有镜的视频被清空(变成待出视频),generate_videos 会 409 要求重新报价,不按报价外的镜扣费。' +
      '\n★**按镜指定视频引擎**:传 shot_engines={分镜id: 引擎} 即只为这些镜、这一次整集生成换引擎(不改剧级 video_engine,其余镜照旧)。' +
      '报价按它逐镜计价,quote_id 把引擎钉死,generate_videos 派发的就是它——要改引擎必须重新报价。' +
      '回执 shot_engines = 实际生效的映射;shot_engines_ungrouped = 因含指定镜而**拆成逐镜出**的场景组' +
      '(场景组的时长与多关键帧是按剧引擎规划的,换引擎整组出会丢镜/丢关键帧;拆组后组内其余镜仍按剧引擎逐镜出,' +
      '失去组内一次成片的连贯性,所以别为一镜去拆一个好好的组——先看 get_scene_group_plan)。' +
      '所选引擎必须支持本剧分辨率(seedance-2.5 只有 480p/720p;hailuo-3 只有 720p/1080p;wan3.0/wan3.0-prime 480p~1080p),' +
      '且镜头时长不超过该引擎单镜上限(seedance-2.5/wan3.0 30s,hailuo-3 15s),否则 400(超长会被厂商截断,要么换引擎要么 split_shot)。' +
      '指定引擎的镜必须这次会出视频:已出视频的镜整集生成不会重出,给它指定引擎 ⇒ 400;' +
      '拆成逐镜的场景组只计没出视频的组员。' +
      '只想重出个别已出过视频的镜,用 quote_regenerate_shot_video 的 model 更省。' +
      ENGINE_COMPARE_HINT('把该引擎条目里的 shot_engines(或 recommendation.shot_engines)原样传回 quote_videos 重新报价') +
      ENGINE_UNAVAILABLE_HINT('把该项的 shot_engines 原样传回 quote_videos ') +
      '整集的 engines[] 是「能换的镜全换成该引擎」:inapplicable_shots = 这个引擎接不了的镜(带原因,通常是时长超单镜上限),它们留在原引擎计价;' +
      'ungrouped_groups = 换引擎会拆开的场景组数。' +
      '**recommendation = 推荐的省钱组合**(没有更省的就是 null):场景组整组留在原引擎(保留组内连贯与关键帧,即「需要连续动作的组仍用原引擎」),' +
      '镜头设置 / 动作镜 / 客户本次已指定引擎的镜不动,其余单镜逐镜换成更便宜且适用的引擎(写实真人剧不推 WAN,内测引擎不推);' +
      '给 estimated_points、saving_points、by_engine 与可直接传回的 shot_engines;dialogue_shots_to_hailuo3 = 换到 hailuo-3 的有台词镜数' +
      '(它台词念不全更多,出完先 scan_dialogue_coverage)。客户没同意就照原报价走,别擅自换。' + UNCHAINED_SEAM_HINT,
    {
      episode_id: z.number().int().positive(),
      shot_engines: z.record(z.string().regex(/^\d+$/), z.enum(VIDEO_ENGINES)).optional().describe(
        '可选:按镜指定引擎 {分镜id: 引擎}(分镜 id 见 get_storyboards)。缺省=全部跟随剧 video_engine'),
      ...COMPARE_ENGINES_ARG,
    },
    async ({ episode_id, shot_engines, compare_engines }) =>
      jsonResult(await videoQuote(() => client.producePost(`/episodes/${episode_id}/videos/quote`, { ...(shot_engines ? { shot_engines } : {}), ...(compare_engines === false ? {} : { compare_engines: true }) }))),
  )
  server.tool(
    'generate_videos',
    '确认后批量出视频:一条后台链跑完整集,余额不足会自动中止整链(防重复扣)。' +
      '要求本集已出首帧(未出会被拒)。用 get_storyboards 轮询 video_url 逐镜填充即完成。' +
      REVIEW_GATE_HINT('review_frames', '镜头图片') + CONFIRM_HINT + VIDEO_QC_HINT + UNCHAINED_SEAM_HINT,
    {
      episode_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_videos'),
      ...REVIEW_ARGS,
    },
    async ({ episode_id, quote_id, review_token, acknowledge_review, auto_acknowledge }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/videos/generate`, { quote_id, review_token, acknowledge_review, auto_acknowledge })),
  )

  // ---------- 取消整集出视频(免费) ----------
  server.tool(
    'cancel_videos',
    '(免费)停掉本集 generate_videos 发起的整集出视频接力链。语义:**已派给厂商的镜照常出完、照常扣费(不退)**;还没派的不再派、不扣费;' +
      '取消后服务重启也不会自动续跑。回执里 in_flight_shot_numbers = 已派出、会照常出完扣费的镜;cancelled_shot_numbers = 被取消、没出没扣费的镜。' +
      'status=cancelling 表示链会在当前镜之后停下,用 get_run_status 等 video_run.status 变成 cancelled。' +
      '被取消的镜之后可以重新 quote_videos 再 generate_videos 接着做(会跳过已出视频的镜),或 quote_regenerate_shot_video / regenerate_shot_video 单镜补。' +
      '★只在客户明确要停时调用。单镜在途的视频(regenerate_shot_video 等)不能中途取消;本集没有在跑的整批链会返回 409 NO_ACTIVE_VIDEO_RUN。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/videos/cancel`)),
  )

  // ---------- 成片(compose/终拼) ----------
  server.tool(
    'compose_episode',
    '把某一集所有镜头视频拼成一条成片(终拼)。**免费**(纯拼接,无需报价确认),后台异步。' +
      '发起前有终拼预检:缺视频的镜或仍在生成中的视频任务会 400 硬阻断并列出问题镜(blockers),' +
      '补齐后重试;确要拼部分成片传 force=true(缺视频镜被跳过,成片缺镜,留痕)。' +
      '响应里的 advisories(时长偏差/孤儿任务/缺TTS/post_production_pending 后期特效未完成)只提醒不阻断,建议逐条处理后再拼。发起后用 get_final_cut 轮询。' +
      REVIEW_GATE_HINT('review_videos', '视频与配音') +
      '\n' + PRE_COMPOSE_CHECK_HINT +
      '\n★成片时长 ≠ 分镜合计:每道非硬切转场(叠化等)会把相邻两镜重叠掉转场时长(7 道 300ms 叠化 ≈ 少 2.1s)。回执的 declared_total_s 是分镜合计,不是成片时长;' +
      '成片实测时长、差值与来源看 get_final_cut / review_final_cut 的 duration_check。要成片时长等于分镜合计就用硬切(default_transition=cut)。返回的 transition 字段给出本集最多几处切点叠转场、合计最多短多少秒,转场不是硬切时把这个数告诉客户。' +
      '黑底字卡镜的入场转场看 transition.card_fade_in:带 follows_settings=true 的剧,字卡跟随转场设置(字卡镜自己的 transition_type / transition_duration_ms 优先,其次剧级默认;设硬切即无),ms_total 是这些字卡切点合计重叠的毫秒;' +
      '不带的剧每张字卡固定淡入 ms_each 毫秒、设成硬切也在(分镜合计与成片会差这一截,如实告诉客户)。' +
      '\n★分辨率:成片画布按剧的画幅定(如 16:9 = 1920x1080),镜头源分辨率由所选视频模型 / resolution 决定(如 720p = 1280x720);源低于画布时成片是**放大**出来的、不增加实际清晰度——get_final_cut 的 resolution 会写明。' +
      '\n★【完成后质检·免费】成片出来后跑 review_final_cut(缺镜/字幕放不下/身份锚/跳轴/错别字,proofread=false 则不扣费),' +
      '结论讲给客户;客户确认后才 confirm_delivery_acceptance' + ALWAYS_ASK('交付验收') + '。force 只越过终拼预检,不越过审查闸。',
    {
      episode_id: z.number().int().positive(),
      force: z.boolean().optional().describe('true=预检有硬阻断也强制照拼(默认拦截)。缺视频的镜会被静默跳过,成片为部分'),
      ...REVIEW_ARGS,
    },
    async ({ episode_id, force, review_token, acknowledge_review, auto_acknowledge }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/compose`, {
        review_token, acknowledge_review, auto_acknowledge, ...(force ? { force: true } : {}),
      })),
  )
  server.tool(
    'get_final_cut',
    '查某一集成片状态与下载链接。status=completed 时返回 download_url(我方 COS 直链,可直接下载)。免费。' +
      '★duration_sec = 成片文件实测时长(秒,保留两位小数,不取整)。duration_check = 分镜合计 declared_total_s / 实测 actual_duration_s / 差值 delta_s 与来源 causes(transition_overlap=转场重叠,other=片长与声明不符);差值超过 5% 带 warning 与 suggestion,原样讲给客户——按分镜时长做配乐 / 口播的客户最容易踩。' +
      '★resolution = 成片分辨率 / 镜头源分辨率,upscaled=true 表示成片是放大出来的,要讲给客户。' +
      '★bgm_stale=true 表示配乐在成片之后生成/改动、尚未进成片:重新 compose_episode(免费)即可,别用 re-render。' +
      '★status=failed 时返回 failure:stage(prepare 准备时间线 / probe 探测镜头素材 / render 渲染 / upload 上传 / execution 执行环境)+ stage_label、code(原因码,如 source_unreachable 读素材超时、source_missing 素材已不存在、render_graph_error 平台渲染流程出错、render_aborted 渲染被中止、interrupted 执行机重启)、reason(中文摘要,原样讲给客户)、retryable(true=直接再 compose_episode 即可,免费;false=重试大概率同样失败,按 action 处理,别反复重拼)、action、detail(脱敏的报错摘录,反馈平台时附上)、shots(报错指向的镜,有才给)。status=queued 且带 previous_attempt = 上一次尝试失败、已自动重新排队,等着就行,别重复 compose_episode。' +
      '★若设过当前交付版(register_external_delivery 登记的外部版,或 set_current_delivery 指定的平台版),另返回 delivery——那才是客户实际收到的一版;download_url 仍是平台最新一次拼的成片。' +
      '要看每一版成片用了什么、哈希是多少,用 list_deliveries。' +
      '★返回 hit_stop_shots = 剪辑层给哪些镜加了「命中定格」(画面在打击点停一下)、落在本镜/成片第几毫秒:客户说某镜中途「顿一下」「卡顿」先看这里,落点不对用 set_shot_post(hit_stop_at_ms) 校正或 hit_stop=false 关掉,再 compose_episode(都免费),别去重出视频。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/final-cut`)),
  )
  server.tool(
    'get_export',
    '查某一集导出/母版状态(成片终拼后的可下载母版)。免费。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/export`)),
  )
  server.tool(
    'review_final_cut',
    '**成片体检**:导出前把整集过一遍——没出图的镜、字幕一屏放不下、人物没有身份锚、'
      + '镜头连续性(跳轴)、以及一次错别字通读。'
      + '\n★同时给 duration_check(成片实测时长 vs 分镜合计、差值来源)与 resolution(成片 vs 镜头源分辨率、是否放大);'
      + '差值超过 5% 会多一条 final_cut_shorter_than_storyboard / final_cut_longer_than_storyboard 的 warn。'      + '\n★**建议式,不阻断**:can_export=false 只代表有 block 级问题值得先看,'
      + '平台不会拦着你 compose_episode / get_export。把 findings 逐条讲给客户'
      + '(code=问题类型、shots=命中的镜号、action=该调哪个工具去修),**由客户决定修还是照发**。'
      + '\n★费用:本身免费,但默认会跑一次 LLM 错别字通读——那一步**要花钱**。'
      + '不需要通读就传 proofread=false(更快也不扣费)。'
      + '\n★字幕与错别字那几项的**原文**在官网体检面板里看,这里只给结论与镜号。'
      + '\n★**成片音画客观检测**(默认开,免费):解码当前成片文件本身,查 code 以 qc.av_ 开头的几类——'
      + 'av_black_tail/av_black_head/av_black_segment(纯黑屏,黑底带字的字卡不算)、'
      + 'av_no_audio/av_all_silent/av_silent_tail/av_silent_segment(无音轨/无声段)、'
      + 'av_transient_pop(环境声底上突然一下的爆音)、av_audio_dropout(镜头切换处断音)、'
      + 'av_level_jump(切点音量跳变)、av_duration_mismatch(成片与分镜合计差 >10%,仅在没有 duration_check 时出)。'
      + '这几条额外带 detail(由时间点与 dB 拼成的中文说明)与 segments(start_s/end_s 秒,成片时间轴),'
      + '**把时间点原样讲给客户**;阈值刻意保守,报出来的基本都值得听 / 看一眼。'
      + '要解码整条成片,长片多等几秒到十几秒;不需要就传 av_check=false。'
      + 'qc.av_check_failed 只代表这次没测成(不代表成片有问题)。'
      + '\n★改完(重拼 compose_episode)要**再跑一次本工具复审**,确认 qc.av_* 那几条消失。',
    {
      episode_id: z.number().int().positive(),
      proofread: z.boolean().optional()
        .describe('是否跑 LLM 错别字通读(默认 true,**要花钱**);传 false 跳过这一步'),
      av_check: z.boolean().optional()
        .describe('是否解码成片做音画客观检测(黑屏/静音/爆音/断音/切点跳变,默认 true,免费但多等几秒);传 false 跳过'),
    },
    async ({ episode_id, proofread, av_check }) => {
      const q = [proofread === false ? 'proofread=0' : '', av_check === false ? 'av=0' : ''].filter(Boolean)
      return jsonResult(await client.produceGet(`/episodes/${episode_id}/qc${q.length ? `?${q.join('&')}` : ''}`))
    },
  )
  server.tool(
    'audit_silent_shot_audio',
    '查**无台词镜里的异常发声**:本该沉默的反应镜,音轨却比同场说话镜还响——'
      + '成片里的表现是「有人在画外乱说话」。免费。'
      + '\n★用在**原声剧**上(use_clip_audio=true,即直接用 AI 视频自带声音那种)。'
      + '走 TTS 配音的片子不会有这个问题。'
      + '\n★**很慢**:每镜要完整解码音轨,实测 6~10 秒/镜(后端限并发 4),整集几十镜要等几分钟。'
      + '别在产线中途反复调,放在成片前查一次。'
      + '\n★shots_probe_failed 是**没测成**的镜数,不代表那些镜有问题。'
      + '\n★★probe_speech:true 再对**台词栏为空**的镜跑人声检测(已标定判据):厂商在无台词镜里自己念出一句话时,'
      + '响度比测不出来,这个能——命中的镜列在 unexpected_speech,text 是念出的内容。更慢(每镜下载+转写),'
      + '一次最多 20 镜,skipped_by_limit 是剩下的、再调一次接着扫。只报不改:由客户决定 mute_only 静掉还是重生成。',
    {
      episode_id: z.number().int().positive(),
      probe_speech: z.boolean().optional().describe('true=对无台词镜额外跑人声检测(慢,一次≤20镜)'),
    },
    async ({ episode_id, probe_speech }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/silent-shot-audio-audit${probe_speech ? '?probe_speech=1' : ''}`)),
  )
  server.tool(
    'get_asset_recovery',
    '列本集可恢复的**历史视频产物**(免费·只读):以前生成过、后来被覆盖掉的整集成片与逐镜视频。'
      + '\n用途:客户说「上一版那个成片好」「这一镜前天那条视频比现在这条好」时,从这里找回来。'
      + '\n★★只管视频,**不含图片帧**:首尾帧不在这里,列表里也永远不会出现。'
      + '客户想换回某一帧 → 用 generate_shot_frame 重出(平台带身份锚),'
      + '或 upload_shot_frame 登记指定图片 URL(注意它会让该帧从此不被批量重生覆盖)。'
      + '\n★这一步只看不改。把候选逐条讲给客户,**客户逐条点头**之后再 apply。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/asset-recovery`)),
  )
  server.tool(
    'apply_recovered_final',
    '把某个**历史终拼**设为本集当前成片(免费,指针切换)。'
      + '\n★这会**覆盖**本集现在对外的那一版成片。先用 get_asset_recovery 列出来、'
      + '把是哪一版(时间/时长)讲清楚,**客户逐条确认**再调——不要凭「看起来更好」自己决定。'
      + '\n★之后重新 compose_episode(终拼)会再把它覆盖回去。',
    {
      episode_id: z.number().int().positive(),
      merge_id: z.number().int().positive().describe('取自 get_asset_recovery 的 finals[].id'),
    },
    async ({ episode_id, merge_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/asset-recovery/finals/${merge_id}/apply`, {})),
  )
  server.tool(
    'apply_recovered_candidate',
    '把某条**历史镜头视频**回填到指定镜头(免费,指针切换)。★它换的是那一镜的**视频**,不是首尾帧。'
      + '\n★**必须显式指定 target_storyboard_id**:这条视频要回到哪一镜只有客户知道,平台不替你猜——'
      + '猜错目标镜比不做更糟(会把另一镜正在用的视频换掉)。'
      + '\n★同样是**逐条确认**:一次只回填一条,先把「哪条视频(时长/提示词)、回到第几镜」讲给客户听。',
    {
      episode_id: z.number().int().positive(),
      generation_id: z.number().int().positive().describe('取自 get_asset_recovery 的 candidates[].source_generation_id(响应里没有 id 这个键)'),
      target_storyboard_id: z.number().int().positive().describe('回填到哪一镜(必填,不猜)'),
    },
    async ({ episode_id, generation_id, target_storyboard_id }) =>
      jsonResult(await client.producePost(
        `/episodes/${episode_id}/asset-recovery/candidates/${generation_id}/apply`,
        { target_storyboard_id },
      )),
  )
  server.tool(
    'rollback_asset_recovery',
    '把一次已应用的恢复**退回去**(免费)。apply 错了就用它撤销,恢复到应用之前的状态(同样只涉及视频)。',
    {
      episode_id: z.number().int().positive(),
      event_id: z.number().int().positive().describe('取自 get_asset_recovery 的恢复事件 id'),
    },
    async ({ episode_id, event_id }) =>
      jsonResult(await client.producePost(
        `/episodes/${episode_id}/asset-recovery/events/${event_id}/rollback`, {})),
  )
  server.tool(
    'list_wardrobe',
    '列本剧的**服装资产库**(免费)。每件服装是一个可被镜头引用的结构化资产,'
      + '不是分镜里的文字描述。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/wardrobe`)),
  )
  server.tool(
    'create_wardrobe',
    '新建一件服装资产(免费,纯文本写库)。建好之后要**绑到镜头上**才会影响出图——'
      + '用 apply_wardrobe_timeline / apply_wardrobe_appearances,或在官网逐镜挑。\n'
      + '★建好时**没有参考图**(除非你传了 reference_image_urls):出图只能照文字猜这身衣服,review_assets 会报 binding_wardrobe_no_image。'
      + '客户同意后接着调 regenerate_wardrobe_image 出服装图(**收费**,图片步按用量后付);客户自有服装图就用 update_wardrobe 填 reference_image_urls(免费)。'
      + '回执里没带参考图时会给 next_step,照它讲给客户。',
    {
      drama_id: z.number().int().positive(),
      name: z.string().describe('这件服装叫什么(角色在剧里的某一身)'),
      character_id: z.number().int().positive().optional().describe('属于哪个角色;通用服装可不填'),
      episode_id: z.number().int().positive().optional(),
      description: z.string().optional().describe('款式/材质/颜色等外观描述'),
      palette_hint: z.any().optional().describe('配色提示'),
      reference_image_urls: z.array(z.string()).optional().describe('参考图直链'),
      notes: z.string().optional(),
      product_id: z.number().int().positive().optional().describe('带货场景:关联商品'),
      sort_order: z.number().int().optional(),
      absent_prop_ids: z.array(z.number().int().positive()).optional().describe('穿这件时**不带**的招牌道具 id(本角色自己的,get_props 查 id)。剧情里道具被打掉/丢了之后那几镜绑这件服装,出图/出视频就不再注入该道具的参考图与文字锚;不用在首帧描述里手写「手上空空」去压。只对道具归属角色==本服装所属角色生效。update 时传 [] 清空'),
    },
    async (args) => jsonResult(await client.producePost('/wardrobe', args)),
  )
  server.tool(
    'get_wardrobe',
    '读一件服装资产的详情(免费)。',
    { wardrobe_id: z.number().int().positive() },
    async ({ wardrobe_id }) => jsonResult(await client.produceGet(`/wardrobe/${wardrobe_id}`)),
  )
  server.tool(
    'update_wardrobe',
    '改服装资产(免费)。改完**不会**自动重出已生成的图:要让画面跟上得再调 regenerate_wardrobe_image,'
      + '已出的镜头帧还要逐镜重出。',
    {
      wardrobe_id: z.number().int().positive(),
      name: z.string().optional(),
      character_id: z.number().int().positive().optional(),
      episode_id: z.number().int().positive().optional(),
      description: z.string().optional(),
      palette_hint: z.any().optional(),
      reference_image_urls: z.array(z.string()).optional(),
      notes: z.string().optional(),
      product_id: z.number().int().positive().optional(),
      sort_order: z.number().int().optional(),
      absent_prop_ids: z.array(z.number().int().positive()).optional().describe('穿这件时**不带**的招牌道具 id(本角色自己的,get_props 查 id)。剧情里道具被打掉/丢了之后那几镜绑这件服装,出图/出视频就不再注入该道具的参考图与文字锚;不用在首帧描述里手写「手上空空」去压。只对道具归属角色==本服装所属角色生效。update 时传 [] 清空'),
    },
    async ({ wardrobe_id, ...fields }) =>
      jsonResult(await client.producePut(`/wardrobe/${wardrobe_id}`, fields)),
  )
  server.tool(
    'regenerate_wardrobe_image',
    '重出这件服装的资产图(**收费**,图片步按用量后付)。改完 description/参考图之后用它让图跟上。',
    { wardrobe_id: z.number().int().positive() },
    async ({ wardrobe_id }) =>
      jsonResult(await client.producePost(`/wardrobe/${wardrobe_id}/regenerate`, {})),
  )
  server.tool(
    'delete_wardrobe',
    '软删一件服装资产(免费)。已绑定它的镜头不会被自动改,先确认没有镜头还在用。',
    { wardrobe_id: z.number().int().positive() },
    async ({ wardrobe_id }) => jsonResult(await client.produceDelete(`/wardrobe/${wardrobe_id}`)),
  )
  server.tool(
    'build_wardrobe_timeline',
    '算**服装时间线**:从剧本与分镜推出每个角色在各镜应该穿哪一身,并给出逐镜建议 diff。'
      + '**要花钱**(走 LLM)。这是第①步,**只算不改**。\n'
      + '★两段式:算完把 diff **逐条讲给客户**(哪一镜、从哪身换成哪身、为什么),'
      + '客户勾选后再用 apply_wardrobe_timeline 落库。别替客户全盘应用。\n'
      + '★**这一步解决的是「文字改了不生效」**:决定出图穿什么的是结构化绑定'
      + '(active_wardrobe_id / appearances[].wardrobeAssetId),不是 update_shot 里的文字描述。'
      + '只改文字、不改绑定,出图照旧穿原来那身。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/wardrobe-timeline`, {})),
  )
  server.tool(
    'apply_wardrobe_timeline',
    '把客户勾选的换装建议落库(第②步,免费)。改的是每镜的 **active_wardrobe_id 结构化绑定**,'
      + '不是文字描述——这正是「改了 update_shot 的文字却不生效」那个坑的正解。\n'
      + '★items 只要 {storyboard_id, wardrobe_id}:可以传 build 给的建议(只传客户点头的),'
      + '也可以**不跑 build、手工指定**(客户点名「这几镜换成这件」时直接传,免得为一次指定花 LLM 的钱)。一次最多 200 条。\n'
      + '★改单镜、或要**清空**绑定,用 update_shot 的 active_wardrobe_id(传 null 清空);本工具只能设、不能清。\n'
      + '★多角色同框的镜头单列装不下,那些走 update_shot 的 appearance_wardrobes(或本工具的多角色版 apply_wardrobe_appearances)。',
    {
      episode_id: z.number().int().positive(),
      items: z.array(z.object({
        storyboard_id: z.number().int().positive().describe('本集里的镜头 id'),
        wardrobe_id: z.number().int().positive().describe('服装资产 id(list_wardrobe 查;必须是本剧的)'),
      })).min(1).max(200).describe('[{storyboard_id, wardrobe_id}]。build 的建议或手工指定都行'),
    },
    async ({ episode_id, items }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/wardrobe-timeline/apply`, { items })),
  )
  server.tool(
    'apply_wardrobe_appearances',
    '逐角色回填 appearances 的服装绑定(第②步的多角色版,免费)。'
      + '用于**多角色同框**的镜头:单个 active_wardrobe_id 装不下几个人各穿各的,'
      + '这条按角色逐个绑。items 可以是 build 的建议,也可以手工指定;一次最多 200 条。\n'
      + '★它是**补空位**:该角色在这一镜已有服装选择的会被跳过(绝不覆盖);角色在这一镜必须已有出场条目,'
      + '同一角色在一镜出现两次(同源分身)也跳过。要**覆盖改错的、清空、或给还没有出场条目的已绑定角色设服装**,'
      + '用 update_shot 的 appearance_wardrobes(逐镜,显式覆盖,wardrobe_id:null 清空)。回执的 skipped/errors 要看。',
    {
      episode_id: z.number().int().positive(),
      items: z.array(z.object({
        storyboard_id: z.number().int().positive().describe('本集里的镜头 id'),
        character_id: z.number().int().positive().describe('该镜里的角色 id'),
        wardrobe_id: z.number().int().positive().describe('该角色自己的服装资产 id(list_wardrobe 查)'),
      })).min(1).max(200).describe('[{storyboard_id, character_id, wardrobe_id}]。build 的建议或手工指定都行'),
    },
    async ({ episode_id, items }) =>
      jsonResult(await client.producePost(
        `/episodes/${episode_id}/wardrobe-timeline/apply-appearances`, { items })),
  )
  server.tool(
    'get_world_state',
    '读本集的**世界状态账本**：被追踪的实体(道具/服装/伤痕一类)在各镜之间的状态，'
      + '以及对不上的地方(conflicts，带命中的两个镜号)。免费。'
      + '\n★stale=true = 分镜改过但账本没重建，先 rebuild_world_state 再看，否则看的是旧账。'
      + '\n★账本目前只是**报表**：不拦生成、也不自动注入出图。看到 conflicts 要自己决定'
      + '改分镜(update_shot)还是加一条手工事件说明(add_world_state_event)。'
      + '\n逐条事件的文字详情在官网面板看，这里给结构化概览。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/world-state`)),
  )
  server.tool(
    'rebuild_world_state',
    '重建世界状态账本(**要花钱**：走 LLM 从分镜里抽取实体与状态变化)。'
      + '\n改完分镜、或 get_world_state 回 stale=true 时才需要重建;没改过就别重复跑。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/world-state/rebuild`, {})),
  )
  server.tool(
    'add_world_state_event',
    '往账本里加一条**手工事件**(免费)。用途：AI 没抽到、或抽错了的状态变化，由你补一条说明。'
      + '\n典型场景：conflicts 报「同一件道具在两镜之间变了」，但剧情里确实发生过交接/损坏——'
      + '补一条手工事件，冲突即被解释掉，不必去改分镜。',
    {
      episode_id: z.number().int().positive(),
      entity_key: z.string().describe('实体标识(与账本里的 entity_key 对齐)'),
      shot_number: z.number().int().positive().describe('这条事件从第几镜起生效(必填)'),
      entity_type: z.enum(['scene_anchor', 'prop', 'environment', 'character']).optional()
        .describe('实体类型,缺省 prop。场景结构受损(墙/门/建筑)用 scene_anchor——关联受损场景变体靠它;角色/生物的身体受损(断肢/伤口)用 character'),
      state_phrase_en: z.string().max(60).optional()
        .describe('这一镜之后实体的状态,英文短语(会进后续镜的出图/视频提示词),如 "left foreleg severed"。缺省用 description'),
      state_phrase_zh: z.string().max(40).optional().describe('同一状态的中文短语(给人看)'),
      scope: z.enum(['shot', 'scene', 'until_changed', 'episode']).optional()
        .describe('状态持续多久,缺省 until_changed(直到被改变)'),
      description: z.string().optional().describe('发生了什么(没给 state_phrase_en 时拿它当状态短语)'),
    },
    async ({ episode_id, ...body }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/world-state/manual`, body)),
  )
  server.tool(
    'delete_world_state_event',
    '删掉一条手工事件(免费)。只能删手工加的,AI 抽取出来的要靠 rebuild_world_state 重算。',
    {
      episode_id: z.number().int().positive(),
      event_id: z.number().int().positive(),
    },
    async ({ episode_id, event_id }) =>
      jsonResult(await client.produceDelete(`/episodes/${episode_id}/world-state/manual/${event_id}`)),
  )
  server.tool(
    'link_world_state_scene_variant',
    '把账本里的某条事件关联到一个**场景变体**(免费)。'
      + '用途：同一场景在事件前后长得不一样(灯亮/灯灭、完好/破损),关联之后出图会取对应那版场景图。'
      + '\n★variant_id 从 get_scene_variants 拿;被关联的变体必须已经有图(has_image=true),'
      + '没图先 quote_scene_variant_image → generate_scene_variant_image 出一张,否则本工具回 400。',
    {
      episode_id: z.number().int().positive(),
      event_id: z.number().int().positive(),
      variant_id: z.number().int().positive().nullable().describe('传 null 解除关联'),
    },
    async ({ episode_id, event_id, variant_id }) =>
      jsonResult(await client.producePut(
        `/episodes/${episode_id}/world-state/events/${event_id}/scene-variant`,
        { variant_id },
      )),
  )
  server.tool(
    'derive_pose_chain',
    '派生**姿态链**(Action Graph)：从相邻镜的动作推出每镜的起止姿态，让镜间衔接不跳。'
      + '**要花钱**(走 LLM)。'
      + '\n★只填**空着**的那些镜，已经写了姿态的不动;黑场镜自动跳过。'
      + '\n出图前做，能减少「上一镜站着下一镜突然坐着」这类接不上的情况。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/derive-pose-chain`, {})),
  )
  server.tool(
    'plan_shot_keyframes',
    '规划**单镜中间关键帧**(按剧开放,目前全量):给动作复杂的镜头在首帧与尾帧之间加 1~3 个「第 t 秒该是什么画面」的目标'
      + '(蓄力、命中、落地等节点),让视频动作按节点走、不跳过过程。**要花钱**(走 LLM,文本按 token 后付)。'
      + '\n★什么时候推荐:只靠首尾帧时中段由模型自由发挥,常见「动作跳过过程」「人物原地不动、最后瞬移到尾帧」。'
      + 'tail_frame_plan / review_frames 返回的 keyframe_advisory.candidates 就是平台判出的候选镜——看到就讲给客户、问要不要加,别替客户决定。'
      + '不必加:动作只是一段平滑弧线、对白 / 细微动作镜;几拍之间换机位(该 split_shot,否则镜内硬切);剧本动作本身写了瞬移(该改动作描述,中间帧压不住)。'
      + '\n★只规划视频引擎为 seedance-2.5(按秒对齐,误差约 ±1 秒)或 kling-4.0(只保证顺序、不守秒数)、时长 ≥5 秒、标为状态变化或关键镜的镜。'
      + '\n★结构上送不到视频的镜不规划,逐镜原因在 skippedUndeliverable:场景组组员、续拍镜、seedance-2.5 上首帧是上一镜尾帧原样拷贝的严格接缝镜'
      + '(关键帧模式会把首帧降成软约束、接缝会断;确实要就把这一镜换成 kling-4.0,首帧仍是硬约束)。'
      + '\n★只填**空着**的镜:已经有中间关键帧的(含客户自己写的)一律不动。dry_run:true 只返回规划不写库,先给客户看;'
      + '客户确认后逐镜 set_shot_keyframes 写入预览里的 keyframes(免费、结果与客户看过的一致)——别再不带 dry_run 重跑(要再付一次费,LLM 结果也会变)。不写入就报价会 400。'
      + '\n★首帧要先定稿:首帧重出后旧中间帧作废(stale,出视频不送,要重出)。结果用 get_storyboards 每镜的 keyframes 字段读;要改用 set_shot_keyframes。'
      + '\n★规划完用 quote_shot_keyframes → generate_shot_keyframes 出中间帧图(每张按尾帧档计价;出视频点数不变)。'
      + '回 400「本剧未开启」= 本剧没开放这项能力,不是调用错误,别重试。',
    {
      episode_id: z.number().int().positive(),
      dry_run: z.boolean().optional().describe('true = 只返回规划结果、不写库'),
    },
    async ({ episode_id, dry_run }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/keyframes/plan`, { dry_run: dry_run === true })),
  )
  server.tool(
    'get_shot_keyframes',
    '读**某一镜**的中间关键帧与可放范围。免费。'
      + '回 keyframes(每项 t_sec / prompt / source=planner|author / status)、window(min_t、max_t、相邻最小间隔 gap、本镜最多几张 cap)'
      + '与 enabled(本剧是否开放这项能力)。写之前先读这里,按 window 排秒数,再调 set_shot_keyframes。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/keyframes`)),
  )
  server.tool(
    'set_shot_keyframes',
    '写**某一镜**的中间关键帧(整体覆盖;[] = 清空;已出的中间帧图随之作废)。免费(纯文本写库)。'
      + '\n每项 { t_sec, prompt }:t_sec 是镜内第几秒,必须落在 [2, 时长-1] 之内(开头会定格在首帧、结尾留给尾帧),'
      + '相邻至少间隔 2 秒,每镜最多 3 张;prompt 写那一刻**看得见的**画面(人在哪、什么姿态、物件什么状态、景别机位与首帧一致)。'
      + '\n★不收「正要 / 刚开始 / about to」这类起点措辞(单帧画不出「正在开始」),也不收「没有 X / no X」否定句'
      + '(会把 X 画出来);违规会 400 并说明哪一张哪里不对,照着改写再提交。'
      + '\n★手写不受结构过滤:场景组组员 / 续拍镜 / seedance-2.5 严格接缝镜写了也不会送进视频(quote_shot_keyframes 会回 delivery_warning),先 plan_shot_keyframes(dry_run:true) 或 tail_frame_plan 的 keyframe_advisory 看哪些镜送得到。'
      + '\n★先 get_storyboards 读现值再改。回 400「本剧未开启」= 本剧没开放这项能力。',
    {
      storyboard_id: z.number().int().positive(),
      keyframes: z.array(z.object({
        t_sec: z.number().describe('镜内秒数'),
        prompt: z.string().min(2).max(600).describe('这一刻看得见的画面'),
      })).max(3),
    },
    async ({ storyboard_id, keyframes }) =>
      jsonResult(await client.producePut(`/storyboards/${storyboard_id}/keyframes`, { keyframes })),
  )
  server.tool(
    'quote_shot_keyframes',
    '中间关键帧出图**报价**(免费·无副作用)。默认报本镜所有还没就绪的中间帧(planned / failed / framing_mismatch / no_progress),'
      + 'keyframe_ids 可点名重出。回 estimated_points / typical_points、要出的 keyframes 与 quote_id。'
      + '\n★前提:本镜视频引擎是 seedance-2.5 或 kling-4.0、首帧已就绪(首帧要先定稿,重出首帧后中间帧作废)、已用 plan_shot_keyframes / set_shot_keyframes 写好中间帧。'
      + '把 estimated_points 与 typical_points 都告诉客户,同意后再调 generate_shot_keyframes。'
      + '\n★回 delivery_warning = 按现在的镜头结构(场景组 / 续拍 / 2.5 严格接缝)这些中间帧出了也不送进视频、点数照扣:把 message 原样告诉客户,客户要改结构(拆组 / 换引擎)再出,否则别出。'
      + '回 400「本剧未开启」= 本剧没开放这项能力,别重试。',
    {
      storyboard_id: z.number().int().positive(),
      keyframe_ids: z.array(z.number().int().positive()).max(3).optional().describe('只重出这几张(默认:所有未就绪的)'),
      image_model: z.string().optional().describe('临时换图片模型(报价与出图要传同一个)'),
    },
    async ({ storyboard_id, keyframe_ids, image_model }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/keyframes/quote`, { keyframe_ids, image_model })),
  )
  server.tool(
    'generate_shot_keyframes',
    '按报价出本镜中间关键帧图(**真扣费**)。每张以本镜首帧为机位锚(有独立尾帧时一并作动作终点参考)、保持同一机位取景,人物按 prompt 推进到描述的那一刻;'
      + '不改本镜首尾帧、不把已有视频标陈旧。异步:立即返回 dispatched,用 get_shot_keyframes 轮询每张 status——'
      + 'ready 才会在重出本镜视频时送进视频(seedance-2.5 按秒对齐、kling-4.0 只按顺序;quote_regenerate_shot_video 的 shot_keyframes.mode=keyframes 即确认会送);framing_mismatch = 取景与首帧对不上、no_progress = 与首帧几乎一样(动作没推进),这两种都不送,改 prompt 写清这一刻人物到了哪、做到哪一步后报价重出;failed = 出图失败。'
      + '\n★报价后改过关键帧会 409,重新报价(免费)即可。' + REVIEW_GATE_HINT('review_storyboards', '分镜') + ASSET_GATE_HINT + CONFIRM_HINT,
    {
      storyboard_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_shot_keyframes'),
      keyframe_ids: z.array(z.number().int().positive()).max(3).optional().describe('与报价时一致'),
      image_model: z.string().optional().describe('与报价时一致'),
      ...REVIEW_ARGS,
      ...ASSET_REVIEW_ARG,
    },
    async ({ storyboard_id, quote_id, keyframe_ids, image_model, review_token, asset_review_token, acknowledge_review, auto_acknowledge }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/keyframes/generate`, { quote_id, keyframe_ids, image_model, review_token, asset_review_token, acknowledge_review, auto_acknowledge })),
  )
  server.tool(
    'get_shot_storyboard_grid',
    '★**内测**·读**某一镜**挂的宫格分镜参考(故事板)。免费。回 grid(image_url / cells / advisories,null = 没挂)、'
      + 'enabled(本剧是否在内测名单)、video_engine 与 engine_supported(只有 Seedance 2.5 支持宫格参考)、tips(宫格怎么画、提示词怎么写)。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/storyboard-grid`)),
  )
  server.tool(
    'set_shot_storyboard_grid',
    '★**内测**·给**某一镜**挂一张**宫格分镜图**(故事板,Seedance 2.5 官方多模态能力):客户手画的线稿 / 火柴人多宫格,'
      + '一张图里按从左到右、从上到下排好这一段的镜头顺序、动作、机位与站位,出视频时**一次出成一段多镜头视频**。免费(只挂载,出视频照常报价扣费)。'
      + '\n★宫格作参考图「图片1」送(不是首帧),**不严格对齐**画面细节——它只管剧情、动作、镜头顺序、机位与站位;'
      + '**要逐格严格对齐画面,改用关键帧**(set_shot_keyframes 单镜中间关键帧,或场景组关键帧),不是本工具。'
      + '\n★出视频时平台自动:不送首尾帧(厂商规定与宫格互斥)、把本镜角色定妆图与场景图接在宫格之后、在提示词最前面写好素材指代'
      + '(宫格图@图片1、角色图@图片N、场景图@图片M);宫格图不当身份参考,人物长相以定妆图为准,也不会沿用宫格的线稿画风。'
      + '\n★本镜视频提示词(update_shot 的 video_prompt)请写:故事梗概 + 按格逐镜补齐宫格里画不出的信息(景别、运镜、动作、材质、风格);写实片可再写一句「宫格只作脚本参考」。'
      + '\n★建议 ≤15 格(超过易画面静止、顺序错乱,会回 advisories 提示但不拦截);推荐线稿 / 火柴人,不要过度锐化的 AI 直出图,图上少写字;'
      + '格数多于本镜秒数也会提示(动作会被挤压)。'
      + '\n★前提:本镜或本剧视频引擎是 seedance-2.5,否则 400;挂了宫格的镜不并场景组。挂 / 换宫格会把本镜已有视频标为待重生。'
      + '之后照常 quote_regenerate_shot_video(回 storyboard_grid 字段即确认本次按宫格出)→ regenerate_shot_video。'
      + '回 400「本剧未开启」= 不在内测名单,别重试。传 file_path(本地图,自动上传)或 image_url 二选一。',
    {
      storyboard_id: z.number().int().positive(),
      cells: z.number().int().min(2).max(36).describe('宫格的格数,例如 3×3 填 9'),
      file_path: z.string().optional().describe('本地宫格图路径(自动上传)'),
      image_url: z.string().optional().describe('已上传的宫格图地址(与 file_path 二选一)'),
    },
    async ({ storyboard_id, cells, file_path, image_url }) => {
      const url = file_path ? await client.uploadLocalFile(file_path, 'image') : image_url
      return jsonResult(await client.producePut(`/storyboards/${storyboard_id}/storyboard-grid`, { image_url: url, cells }))
    },
  )
  server.tool(
    'clear_shot_storyboard_grid',
    '★**内测**·清除**某一镜**的宫格分镜参考,本镜回到普通首帧出视频模式。免费。本镜已有视频会被标为待重生。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceDelete(`/storyboards/${storyboard_id}/storyboard-grid`)),
  )
  server.tool(
    'quote_extend_final',
    '★成片续写**报价**(免费·无副作用):在已有成片后面再接几轮 AI 生成的片段,把片子拉长。'
      + '回 rounds(轮数)/duration_per_round(每轮秒数)/max_rounds(上限)/estimated_points(预估点数)。'
      + '\n★**必须先 quote_extend_final 报价,再调 extend_final**' + MODE_DECIDES('报价确认') + '(派发前平台按同参整单报价过预算预检,超出硬上限回 402 BUDGET_WOULD_EXCEED、未扣费,那就停下问客户)' + '——每轮都真扣厂商的钱。'
      + '\n★回 403 = 本剧没开这个能力(要求剧集视频引擎是 2.5 系)。这不是调用错误,别重试;'
      + '告诉客户换引擎或走别的加长方式。',
    {
      episode_id: z.number().int().positive(),
      rounds: z.number().int().positive().describe('续写几轮'),
      duration: z.number().positive().describe('每轮秒数'),
      model: z.string().optional().describe('临时覆盖视频模型;不传用剧集设置'),
    },
    async ({ episode_id, rounds, duration, model }) => {
      const qs = new URLSearchParams({ rounds: String(rounds), duration: String(duration) })
      if (model) qs.set('model', model)
      return jsonResult(await client.produceGet(`/episodes/${episode_id}/extend-final/quote?${qs.toString()}`))
    },
  )
  server.tool(
    'extend_final',
    '发起成片续写(**收费**,每轮走视频生成扣费链)。后台串行跑,立即返回会话 id,用 get_extend_final 轮询。'
      + '\n★调之前**必须**先 quote_extend_final 报价' + MODE_DECIDES('报价确认') + '(派发前平台按同参整单报价过预算预检,超出硬上限回 402 BUDGET_WOULD_EXCEED、未扣费,那就停下问客户)' + '。'
      + '\n★续写只是「在成片后面接片段」,不改前面已有的内容;接出来的片段也**不会**自动成为本集成片,'
      + '满意之后要显式调 apply_extend_final 才生效。'
      + '\n★403 = 本剧没开(引擎需 2.5 系),别重试。',
    {
      episode_id: z.number().int().positive(),
      rounds: z.number().int().positive(),
      duration: z.number().positive(),
      model: z.string().optional(),
    },
    async ({ episode_id, ...body }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/extend-final`, body)),
  )
  server.tool(
    'get_extend_final',
    '查本集所有续写会话的进度与产物。免费。'
      + '每条会话回 status(pending/processing/completed/partial/failed)、rounds_completed、'
      + 'final_url(产物直链)、applied(该产物**当前是不是**本集成片)、error_msg。'
      + '\n★status=processing 时耐心轮询,别重复发起 extend_final(那会再扣一次钱)。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/extend-final`)),
  )
  server.tool(
    'apply_extend_final',
    '把某个续写产物**设为本集成片**(免费,纯指针切换)。'
      + '\n★这一步会**覆盖**本集当前的成片链接:之前的成片不再是对外那一版。'
      + '先用 get_extend_final 看 final_url、确认客户满意再调。'
      + '\n★之后若重新 compose_episode(终拼),成片会被终拼结果覆盖回去,applied 自动变 false。',
    {
      episode_id: z.number().int().positive(),
      session_id: z.number().int().positive().describe('取自 get_extend_final 返回的 sessions[].id'),
    },
    async ({ episode_id, session_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/extend-final/${session_id}/apply`, {})),
  )
  server.tool(
    'concat_episodes',
    '把几集已经终拼好的成片,按你给的顺序首尾相接拼成一条(免费:不调厂商、不扣点、不重建时间轴)。'
      + '默认只拼**同一部剧**里的集;带 cross_drama=true 可以把客户**本人名下不同剧**的集拼在一起(见下方「跨剧」)。'
      + '后台跑,立即返回 concat_id,用 get_episode_concat 轮询到 completed 取 download_url。'
      + '\n★什么时候用:一条片子为了分段制作拆成了几集(每集各自 compose_episode),最后要一条完整成片时——'
      + '别让客户下载到本地自己拼,那会绕开平台的规格统一与响度对齐。'
      + '\n★前置条件(不满足回 400,blocked 里逐集写明原因):每一集都必须属于这部剧(跨剧见下);每一集都已 compose_episode 且成片就绪'
      + '(get_final_cut 的 status=completed);成片不能是过期的(该集的镜头或配乐在成片之后改过 → 先对那一集重新 compose_episode)。'
      + '合集总时长上限 30 分钟(超了回 400,分批拼)。先带 dry_run=true 调一次可只做校验、不发起。'
      + '\n★拼出来是什么样:分辨率与帧率统一到 episode_ids 里**第一集**的成片;画幅不同的集等比缩放后补黑边(不裁切),'
      + '回执 pieces[].padded / warnings 会标出;接缝是硬切;各集整体响度向第一集对齐,接缝处音量不会突然变大变小。'
      + '每一集成片里**已经烧进去**的字幕、角标、片头片尾卡、配乐原样保留——不想让中间几集的片尾卡出现在合集里,'
      + '先在那几集关掉片尾卡并重新 compose_episode,再来拼;配乐在接缝处是硬切。'
      + '\n★产物挂在剧上,**不覆盖**任何一集自己的成片;同一部剧同一时间只能有一条在跑(再发回 409,带回在跑那条的 concat_id)。'
      + '\n★跨剧(cross_drama=true)——什么时候用:一条片子已经拆成两部(或几部)剧各自做完(例如一部片两种画风、各建了一部剧),要在平台上接成一条。'
      + 'drama_id 填「宿主剧」(产物挂在它上面,之后只在它的 get_episode_concat 里查得到),episode_ids 里可以有别的剧的集。'
      + '前置条件:宿主剧和清单里每一集所在的剧都必须是客户**本人名下**(本人是剧主)、未删除的剧——'
      + '只是协作者的剧不行(哪怕有编辑权限),别人的剧不行;不满足的集回 400、code=episode_not_owned(不区分「不存在」与「不是你的」)。'
      + '宿主剧上你只是协作者 → 403 cross_owner_only。跨剧同样免费,拼法与同剧完全一样(规格取 episode_ids 里第一条成片,所以想要哪部剧的分辨率/画幅就把它的集排第一)。'
      + '不带 cross_drama 时清单里混进别的剧的集一律被拒(episode_not_in_drama)——跨剧必须显式声明,防止手滑填错集号。'
      + '一条在跑的跨剧顺拼会占住它涉及的每一部剧:这期间这些剧上再发顺拼回 409(host_drama_id = 在跑那条挂在哪部剧上)。'
      + '\n★403 = 尚未开通(不是调用姿势错了),别重试,告诉客户联系平台开通:gate_off = 这部剧没开顺拼;'
      + 'cross_gate_off = 跨剧顺拼没开(宿主剧和清单里每一部剧都要开通,message 里会点名哪部剧没开)。',
    {
      drama_id: z.number().int().positive(),
      episode_ids: z.array(z.number().int().positive()).min(2).max(12)
        .describe('要拼的集 ID,**按拼接顺序**排列(2~12 集,不能重复;顺序不必等于集号)。cross_drama=true 时可以含别的剧的集'),
      cross_drama: z.boolean().optional()
        .describe('true = 跨剧:允许 episode_ids 里有客户本人名下别的剧的集,drama_id 作为宿主剧。不传/false = 只拼 drama_id 这部剧的集'),
      dry_run: z.boolean().optional().describe('true = 只校验每集成片是否可用并返回将用哪条成片,不发起拼接'),
    },
    async ({ drama_id, ...body }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/episode-concat`, body)),
  )
  server.tool(
    'get_episode_concat',
    '查这部剧的多集成片顺拼(concat_episodes)进度与产物。免费。'
      + 'concats 按发起时间倒序,每条回 status(pending/processing/completed/failed)、episode_ids、'
      + 'download_url(completed 才有,可直接下载)、duration_sec、spec(成片分辨率与帧率)、'
      + 'pieces(每一集在合集里的起点 start_sec = 接缝位置、时长、是否被缩放 rescaled / 补黑边 padded / 换帧率 fps_converted、响度增益 gain_db)、'
      + 'warnings、error_msg。'
      + '\n★source_changed=true:其中某一集在这次拼接之后又重新终拼过,这条合集是旧的——需要新版就重新 concat_episodes。'
      + '\n★status=failed 且 error_msg 提到「重启打断」:平台维护打断了拼接,直接重新发起即可(免费)。'
      + 'enabled=false 表示这部剧尚未开通本能力。'
      + '\n★跨剧顺拼(cross_drama=true 的条目,带 host_drama_id / drama_ids / pieces[].drama_id):只挂在发起时的宿主剧上——'
      + '要查它就用宿主剧的 drama_id 调本工具,在清单里别的剧上查不到;且只有剧主本人看得到(协作者的列表里没有)。'
      + 'cross_drama_enabled=false 表示这部剧尚未开通跨剧顺拼。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/episode-concat`)),
  )
  server.tool(
    'get_episode_style',
    '查某一集的**集级画风**现状(免费、只读):本集的画风覆盖 style_override、集级视频风格词 video_style_prompt_override、'
      + '集级美术圣经 art_bible_override、集级视觉锁 visual_lock_override,以及解析后的生效值——'
      + 'drama_style(剧级画风)、effective_style(本集实际按哪个画风出)、style_overridden(本集覆盖是否生效)、'
      + 'effective_style_resolution(kind=known 标准档 / free-text 自由文本;anchored=false 表示平台不替这个画风下任何画风锚)、'
      + 'effective_video_style_prompt(本集视频实际带的风格词)。'
      + '\n★missing_episode_sheets:本集设了画风覆盖后,出镜却还没有**本集设定图**的角色——有一个就出不了镜头帧(见 set_episode_style)。'
      + '\n★本集画风**改过**(新设、换成另一种、清空)之后,按旧画风出的素材会被点名:'
      + 'stale_style_frames(旧画风下的首帧 / 尾帧:storyboard_id、shot_number、frame_type、source、'
      + 'produced_under_style_override=当时的集级画风(null=当时没有覆盖)、can_confirm_keep)——**要送到厂商的旧画风帧会让这一镜出不了视频**(首帧一律;尾帧只在这一镜这次真会送尾帧时,见报价的 frame_delivery)'
      + '(quote_videos / generate_videos / quote_regenerate_shot_video / regenerate_shot_video 回 400 episode_style.frame_stale,不扣费);'
      + 'stale_style_sheets(本集设定图是旧画风下出的角色,已按缺处理、同时列在 missing_episode_sheets 里);'
      + 'stale_style_videos(旧画风下出的视频,只点名不拦)。处置见 set_episode_style。'
      + '\n★notes 是给客户看的中文提示,逐条原样转告。enabled=false 表示这部剧尚未开通集级画风覆盖(画风档 / 视频风格词现在设不了);'
      + '集级美术圣经 / 视觉锁不受此限。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/style-override`)),
  )
  server.tool(
    'set_episode_style',
    '给**某一集**设置与剧级不同的画风(免费,只改设置、不出图)。设了之后**这一集**的镜头帧、视频、角色设定图按集级画风出,'
      + '别的集与剧级设置完全不变。只传要改的字段;传空串 = 清空该项(回退继承剧级)。返回与 get_episode_style 相同的现状。'
      + '\n★什么时候用:一部片里有两段不同画风(例如一段写实、一段动画 / 绘画风)。做法是把两段分成同一部剧的两集,'
      + '其中一集用本工具覆盖画风,各自出完、各自 compose_episode,最后用 concat_episodes 拼成一条——**不要**为此拆成两部剧。'
      + '同一集之内不能切画风(帧链、参考图、场景组会跨画风互相污染)。'
      + '\n★四个字段:'
      + '\n· style_override:本集画风档。优先填标准档 key:realistic(写实)/ cinematic(电影感)/ film(复古胶片)/ noir(黑白光影)/ '
      + 'anime(日系动画)/ ghibli(吉卜力风)/ comic(漫画)/ watercolor(水彩)/ ink(水墨)/ guoman(国漫)/ c3d(3D 动画)/ cg(CG 动画)/ clay(黏土定格)/ oil(油画 / 厚涂);'
      + '标准档里没有的画风(版画、水粉、剪纸…)可以写一句画风描述,但平台**不会**替它下画风锚(回执 anchored=false),'
      + '这时画面风格必须由下面三个字段写明,否则出来的仍接近写实;要的是油画就直接填 oil,别写描述。'
      + '\n· art_bible_override / visual_lock_override:本集的美术圣经 / 视觉锁,非空时在本集取代剧级那段(出图、设定图、出视频都认)。'
      + '只写画风与美术规则;角色外观的唯一真相源仍是人物档案(update_character),别写进这里。'
      + '★出图(镜头帧)时美术圣经超过 600 字符:已开放全文送达的剧,提示词预算装得下就送全文、装不下按句截短(最少前 600 字符);其余剧只取**前 600 字符**(出视频取全文)。'
      + '最要紧的规则写在最前面,或写进 visual_lock_override(出图出视频都取全文);超过 600 时回执 notes 会说明本剧按哪种口径。'
      + '\n· video_style_prompt_override:本集出视频时的风格词。本集设了 style_override 而这一项为空时,'
      + '**剧级视频风格词不会带进本集**(它是为剧级画风写的),需要就为本集单独写一段。'
      + '★提示词过长时这段会被截短甚至整段不送:视频也必须守住的画风规则同时写进 visual_lock_override。'
      + '\n★设完之后必须做的事(顺序别跳):① get_episode_style 看 missing_episode_sheets——剧级定妆图是按剧级画风出的,'
      + '直接当参考会把本集画面拉回剧级画风,所以平台要求本集出镜角色先有**本集设定图**:对本集调 generate_character_sheets'
      + '(收费;只给本集出镜、还缺本集设定图的角色出;★先 quote_character_sheets 看几张、给谁、上界多少点,讲给客户);② 设定图齐了再 quote_frames / generate_frames。缺设定图时出帧回 400 episode_style.sheet_required 并点名角色,'
      + '不扣费——补设定图,别重试。'
      + '\n★改画风之前已经出好的素材(顺序别跳,平台**不会**自动重出,重出都收费、先报价给客户):回执里的 stale_style_frames 是旧画风下的首帧 / 尾帧,'
      + '它们不清掉这几镜就出不了视频(400 episode_style.frame_stale,点名镜号,不扣费,别重试)——'
      + '平台出的帧(can_confirm_keep=false)按现在的画风重出:generate_shot_frame / generate_frames;'
      + '客户上传的帧(can_confirm_keep=true)三选一,**问客户**:重新上传一张新画风的(upload_shot_frame)/ 清掉(clear_shot_frame)/ '
      + '客户明确说就要用这张时用 confirm_keep_frames 放行。stale_style_sheets 里的角色要按现在的画风重出本集设定图(generate_character_sheets);'
      + 'stale_style_videos 是旧画风下出的视频,帧重出后再重出。把画风改回原来那种,当初在那种画风下出的素材自动不再算旧。'
      + '\n★镜头正文是按剧级画风拆的:用 get_shot_prompts 看本集各镜的 image_prompt / video_prompt,'
      + '里面带剧级画风词(如 Realistic、写实)的用 update_shot 改掉,否则它会和本集画风打架。'
      + '\n★本期范围:道具图、场景图、定妆图仍按剧级画风出。场景图若与本集画风差得远,在镜头正文与 art_bible_override 里把画风写明。'
      + '\n★403 episode_style.gate_off = 这部剧尚未开通集级画风覆盖(不是调用姿势错了),别重试,告诉客户联系平台开通;'
      + '此时 art_bible_override / visual_lock_override 仍可单独设置。400 提到「提示词预算」= 本集画风与这部剧的图片模型不兼容,'
      + '按提示换模型或换画风档。',
    {
      episode_id: z.number().int().positive(),
      style_override: z.string().max(200).nullable().optional()
        .describe('本集画风档(标准档 key 优先;空串 / null = 清空,回退剧级)'),
      video_style_prompt_override: z.string().max(2000).nullable().optional()
        .describe('本集视频风格词(空串 / null = 清空)'),
      art_bible_override: z.string().nullable().optional().describe('本集美术圣经(空串 / null = 清空,回退剧级)'),
      visual_lock_override: z.string().nullable().optional().describe('本集视觉锁(空串 / null = 清空,回退剧级)'),
      confirm_keep_frames: z.array(z.object({
        storyboard_id: z.number().int().positive(),
        frame_type: z.enum(['first_frame', 'last_frame']),
      })).min(1).max(200).optional()
        .describe('画风改过后,确认这几张**客户上传的**旧画风帧在现在的画风下照用(免费;只认 stale_style_frames 里 can_confirm_keep=true 的帧,'
          + '平台出的帧回 400 episode_style.confirm_keep_invalid)。必须是客户明确同意——确认后这张帧不再拦,出的视频可能在片中换画风。可单独传,不必带别的字段'),
    },
    async ({ episode_id, ...body }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/style-override`, body)),
  )
  server.tool(
    'export_sheet_compare',
    '导出**设定图对照版**(角色设定图与成片画面的对照拼版,营销/交付用)。触发后台合成,用 get_sheet_compare 轮询。'
      + '\n★这个能力**默认关**:它是剧集级开关(不是所有片子都允许这样对外输出),'
      + '关着时回 **403**。看到 403 别重试、也别当成失败——告诉客户去官网的**剧集设置**里打开它。'
      + '\n不传 character_id 就导出整集;传了只导这一个角色。',
    {
      episode_id: z.number().int().positive(),
      character_id: z.number().int().positive().optional().describe('只导这一个角色;不传=整集'),
    },
    async ({ episode_id, character_id }) =>
      jsonResult(await client.producePost(
        `/episodes/${episode_id}/export/sheet-compare`,
        character_id ? { character_id } : {},
      )),
  )
  server.tool(
    'get_sheet_compare',
    '轮询设定图对照版的导出状态。免费。回 enabled(剧集开关是否打开)/processing/result/error。'
      + '\n★enabled=false 就是那个剧集开关没开——不是出错,去官网剧集设置里打开再导。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/export/sheet-compare`)),
  )

  // ========== 项目设定(建后可改)==========
  server.tool(
    'update_project_settings',
    '建剧后修改项目设定。除画幅/分辨率/世界观Brief/族裔/题材/导演风格外,现覆盖★整剧视觉一致性锚' +
      '(摄影DNA cinematography_prompt/美术圣经 art_bible/视觉锁定 visual_lock/视频风格正负向词/视觉母题 motifs)、' +
      '音频(bgm_source 自有vs原生/bgm_volume_preset 音量/use_clip_audio 用视频原声)、' +
      '字幕(show_subtitles/双语 subtitle_secondary_lang/位置/边距/动效)、转场——即项目设定页全部通用设定。免费。' +
      '⚠️ 世界观 Brief/族裔/画幅/一致性锚等改后,已生成的内容不会自动更新,需重生对应内容。' +
      '★aspect_ratio 除固定档外可设自由宽高比(数值如 2.35,只支持 Seedance 2.5 + Seedream + 非 4k、按剧灰度,未开通回 400),详见该参数说明。' +
      '★frame_chain_mode 管整剧跨镜帧链:off=整剧不做(出帧落定后的自动衔接、出视频时上一镜尾帧接下一镜首帧的逐缝接力、chain_frames、首尾呼应都不派图不改帧,报价里也不再计入);' +
      '⚠️off 的画面代价:每镜首帧各自独立出图,人物站位与朝向、光线、背景布局、道具位置各镜各画,标了连续的接缝在成片里会跳——设 off 前先把这一点讲给客户、客户同意再设,别为了省点数默认关;回执的 frame_chain_off_notice 原样转告。' +
      'reframe=默认;strict=相邻缝只裸拷贝上镜尾帧不重生(已设的首尾呼应仍按 reframe 重生、照常计入报价;要全不派图用 off)。关掉后想用 chain_frames 要先改回 reframe/strict;改模式不会自动重出已有帧。' +
      '★auto_derive_assets 是整剧「自动补齐辅助资产」总开关(默认 true):' + AUTO_DERIVE_ASSETS_EFFECT +
      '★color_lut 是整片调色(终拼时对全片施加,字幕不受影响):' + COLOR_LUT_DESC,
    {
      drama_id: z.number().int().positive(),
      auto_derive_assets: z.boolean().optional().describe(
        '整剧自动补齐辅助资产开关(默认 true)。' + AUTO_DERIVE_ASSETS_EFFECT + '当前值见 get_drama 的 auto_derive_assets。'),
      frame_chain_mode: z.enum(['off', 'strict', 'reframe']).optional().describe(
        '整剧跨镜帧链模式:off=整剧不做(含出帧落定后的自动衔接、出视频逐缝接力与 chain_frames;镜与镜之间人物站位 / 光线 / 背景不再承接,连续接缝会跳,先问客户)/strict=相邻缝只裸拷贝上镜尾帧(首尾呼应仍会重生计费)/reframe=默认。' +
        '关掉后想用 chain_frames 先改回 reframe 或 strict;改了不会自动重出已有帧。当前值见 get_drama 的 frame_chain_mode。'),
      genre: z.string().optional(),
      style: z.string().optional(),
      description: z.string().optional(),
      tags: z.array(z.string()).optional(),
      aspect_ratio: ASPECT_RATIO_ARG.optional().describe('画幅比例(固定档 ' + ASPECT_RATIOS.join(' / ') + ')。已有分镜/生成内容后改画幅要带 confirm_aspect_change:true。' + FREE_ASPECT_NOTE),
      // v0.1.39 — 画幅锁定闸:本剧已有分镜/生成资产后改画幅会被 400 拦(已生成内容会漂移),
      // 确认要改必须显式带 true。通常正解是建剧时定好画幅、之后不改。
      confirm_aspect_change: z.boolean().optional(),
      video_resolution: z.enum(VIDEO_RESOLUTIONS).optional(),
      setting_brief: z.string().optional().describe('世界观 Brief(ERA LOCK)。' +
        '★别把具体的生物、天体、物件写进来:这里的文字会被注入**每一张**空景基板(场景图、场景变体图),' +
        '包括回忆场景与不同时段的场景——写进一个具体元素,所有场景基板都会画出它。只写世界观层面的约束' +
        '(时代、地域、文化、技术水平、整体基调),具体元素写进出现它的那几镜的分镜。'),
      ethnicity: z.enum(ETHNICITY_CODES).optional().describe('角色族裔锁'),
      ethnicity_note: z.string().optional(),
      rewrite_mode: z.enum(['standard', 'director']).optional(),
      rewrite_pipeline: z.enum(['auto', 'two_pass', 'single_forced']).optional().describe('改写流水线:auto 默认智能路由/two_pass 强制两步保真/single_forced 强制单步创作'),
      fidelity_enforce: z.number().int().min(0).max(1).optional().describe('1=改写保真硬闸(丢台词即拒)'),
      director_style: z.string().optional(),
      theme_statement: z.string().optional().describe('一句话主题'),
      subtitle_preset: z.string().optional(),
      scene_group_mode: z.boolean().optional().describe('长镜模式(连续动作/电影级长镜·★所有类型建剧默认开):false=改回逐镜独立生成再拼接'),
      // 广告专属
      cta_text: z.string().optional(),
      target_duration_s: z.number().optional(),
      brand_voice: z.string().optional(),
      // 品牌微电影专属
      narrative_tone: z.string().optional(),
      story_structure: z.string().optional(),
      end_card_variant: z.string().optional(),
      // MV 专属
      mv_lyrics: z.string().optional(),
      mv_audio_url: z.string().optional(),
      color_lut: z.string().nullable().optional().describe(COLOR_LUT_DESC),
      ...PROJECT_SETTINGS_FIELDS,
    },
    async (args) => {
      const { drama_id, ethnicity, ethnicity_note, ...rest } = args
      const body: Record<string, unknown> = { ...rest }
      const lock = buildEthnicityLock(ethnicity, ethnicity_note)
      if (lock) body.ethnicity_lock = lock
      return jsonResult(await client.producePut(`/dramas/${drama_id}`, body))
    },
  )

  // ========== 项目设定页子资源(可选增强,提升一致性/风格锁)==========
  server.tool(
    'generate_world_concept',
    '(★默认必做·很多第三方平台漏做这步·仍走报价确认)生成世界观概念图(固定4格:全景/时代/主场景/色彩),提升整剧视觉一致性。' +
      '★分镜后默认调这个,别跳过;但仍要告知客户预估点数' + MODE_DECIDES('跑不跑') + '(派发前平台按缺槽数 × 单张上界过预算预检,超出硬上限回 402、未扣费)。需 setting_brief ≥30字。图片步,按固定成本后付、不欠费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/world-concept`)),
  )
  server.tool(
    'generate_art_bible',
    '生成美术圣经(色调/材质/气质,读角色+元数据)。文本步后付不欠费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/art-bible`)),
  )
  server.tool(
    'extract_visual_lock',
    '从世界观 Brief + 角色抽取「视觉锁定」规则(写 visual_lock,统一出图风格/族裔)。文本步后付不欠费。',
    {
      drama_id: z.number().int().positive(),
      setting_brief: z.string().optional().describe('可选:临时覆盖世界观原文'),
    },
    async ({ drama_id, setting_brief }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/visual-lock`, setting_brief ? { setting_brief } : {})),
  )
  server.tool(
    'extract_setting_brief',
    '从一段世界观原文提炼简洁的 setting_brief(并存回项目)。文本步后付不欠费。',
    {
      drama_id: z.number().int().positive(),
      raw_text: z.string().min(1).describe('世界观原文'),
    },
    async ({ drama_id, raw_text }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/extract-setting-brief`, { raw_text })),
  )
  server.tool(
    'generate_video_style',
    '生成视频风格锁 prompt(读 brief/artBible/visualLock,统一视频生成方向)。文本步后付不欠费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/video-style`)),
  )

  // ========== 剧目级共享资产(色彩脚本属主干，动作模板仅可选实验)==========
  server.tool(
    'generate_color_script',
    '生成剧目色彩脚本(统一全片配色情绪)。★产线主干步:分镜后、出帧(generate_frames)前做。' +
    '出图/出视频时按它给每镜注入调色指令;跳过不报错、不拦你,代价是静默不注入、各镜色调各自发挥。' +
    '需该剧/集已有剧本文本。后台异步,完成后 get_color_scripts 可读、get_pipeline_status 的 generate_color_script 变 done。' +
    '★重新生成默认替换:同一作用域(同剧 + 同 episode_id;不传 episode_id = 全剧通用)上一次 AI 生成、且没被 update_color_script 改过的那套自动退役,不再注入出图;' +
    '手工建的、预设导入的、别的集的不动。旧版平台生成的配色(get_color_scripts 里 source 为空)认不出是 AI 生成的,不会自动退役——' +
    '客户要清掉就 set_active_color_scripts 指定保留哪几条,或 delete_color_scripts 删。要保留旧套再追加一套才传 replace:false。' +
    '文本步、无 quote_*,按用量后付不欠费——告知客户即可。',
    {
      drama_id: z.number().int().positive(),
      episode_id: z.number().int().positive().optional().describe('可选:按某一集生成(生成的配色只绑该集)'),
      replace: z.boolean().optional().describe('默认 true:退役同作用域上一次 AI 生成的套;false = 保留旧套、追加新的(两套会一起参与注入)'),
    },
    async ({ drama_id, episode_id, replace }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/color-script`, {
        ...(episode_id ? { episode_id } : {}),
        ...(typeof replace === 'boolean' ? { replace } : {}),
      })),
  )
  server.tool(
    'generate_motion_templates',
    '可选实验：从已有分镜提取动作模板，仅客户明确要求时调用，不是产线必做步。' +
    '首尾帧默认不注入动作模板，无需在 generate_frames 前补做；视频模板可能被裁剪，不保证送达或增益。' +
    '同步返回 created_count；保留 get_motion_templates 读取和管理能力。文本步无 quote_*，按用量后付。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/motion-templates`)),
  )
  server.tool(
    'quote_scene_images',
    '报价:给缺图场景批量出**空景基板**要多少点。返回 images_to_generate、estimated_points、quote_id。零扣费。' +
      '★这是出镜头图(frames)**之前**的一步,不是可选增强:场景图是背景锚,同一场的每个镜头帧都锚在它上面。' +
      '★只给「还没有图」的场景报价,已有图的不重复算钱;整剧一次报完(按 drama_id 不是 episode_id)。' +
      '★想先看缺多少,用 get_pipeline_status 的 generate_scene_images 步(completed/total,免费)。' +
      QUOTE_RANGE_HINT,
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/scene-images/quote`)),
  )
  server.tool(
    'generate_scene_images',
    '确认后批量出**空景基板**(每场一张无人物的场景底图):后台异步,只补「还没有图」的场景。' +
      '★**出镜头图前做这一步**。跳过不会报错、不会被拦,但代价是实打实的:' +
      '平台的兜底是「出帧时发现该场景缺图 → 后台补一张」,补的那张只惠及同场景的**后续**镜,' +
      '触发它的那一镜等不到,于是**每个场景的第一镜没有背景锚**——而首镜往往正是定调的那一镜;' +
      '后续镜之间背景也会一路漂。它与定妆图是一对:定妆图锚人、场景图锚景。' +
      '★出得不对不要重调本工具(它只补缺图的场景、已有图的一律跳过):' +
      '`get_scene_prompt` 读正文 → `update_scene` 改 image_prompt → `regenerate_scene_image` 单场重出。' +
      '★非当代或超现实题材先设 `set_era_contract`,否则基板会画成别的时代,下游整场的镜头帧跟着错。' +
      '★进度看 `get_pipeline_status` 的 generate_scene_images 步。' + CONFIRM_HINT + ASSET_QC_HINT,
    { drama_id: z.number().int().positive(), quote_id: z.string().describe('来自 quote_scene_images') },
    async ({ drama_id, quote_id }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/scene-images/generate`, { quote_id })),
  )

  // ========== A · 客户上传自己的图片 ==========
  server.tool(
    'upload_image',
    '把本地图片上传到我方 COS,返回 image_url(字节直传 COS、不过业务服务器)。' +
      '用于给视频编辑当参考图,或先拿 URL 再登记(台标 set_drama_logo 只收这里返回的地址)。' +
      'kind=lut 上传 .cube 调色查找表,返回地址填进 update_project_settings 的 color_lut。免费。',
    {
      file_path: z.string().describe('本地图片绝对路径(jpg/png/webp)'),
      kind: z.enum(['image', 'video', 'audio', 'music', 'lut']).optional().describe('默认 image;视频编辑的参考视频/音频可选 video/audio(参考音频 ≤15MB);客户整首配乐(给 set_own_bgm 的 audio_url)选 music(≤200MB、≤10 分钟);剧级调色查找表(.cube,给 update_project_settings 的 color_lut)选 lut'),
    },
    async ({ file_path, kind }) => {
      const url = await client.uploadLocalFile(file_path, kind ?? 'image')
      return jsonResult({ image_url: url })
    },
  )
  server.tool(
    'set_character_portrait',
    '用客户自有图片作为角色定妆图(身份锚,优先级高于 AI 生成;之后 AI 重生默认不覆盖)。' +
      '★★图片规范(登记前平台会自动检查,不合规返回 422 且不登记):**只有该角色一人**(不能有其他人/合影/背景路人);' +
      '**单张单一角度**(不是拼图/九宫格/多视角设定图——设定图由平台据定妆图生成);正面或 3/4 侧、面部清晰无遮挡、干净背景;' +
      '**图上无任何文字**(水印/字幕/名字标签/logo/衣服印字都不行,字样会被复刻进每一镜)。' +
      '上传前先看一眼客户给的图,不合规就先请客户换图,别直接传。被拒时把 message 里的问题原样告诉客户;' +
      '只有客户看过问题后明确坚持用这张图,才带 allow_issues:true 重传(自动检查可能误判)。' +
      '★换图会失效原有派生资产(设定图/多角度头像/发型·身材参考)并重建人脸锁,但**设定图不会自动重出**——' +
      '换完必须 generate_character_sheet(character_id) 据新定妆图重出设定图(响应里的 next_step 会提示),否则该角色只剩定妆图一个锚。' +
      '★换图后响应含 stale_frames=[{storyboard_id,storyboard_number,frames}]——这些镜的首帧还是旧定妆图生成的、已被污染。' +
      '要让新定妆图生效:对每个 stale_frame 用 quote_shot_frame+generate_shot_frame 重生该镜(平台会自动以新定妆图/设定图/人脸锁作锚,保全片一致)。' +
      '不必逐镜自己指定模型/首尾帧。★千万别自制首尾帧再 upload_shot_frame——外部图没有角色身份锚/画风锚,人物·服装·画风必漂,那才是废片根源(不是"杜绝废片")。' +
      '★换图只是**解除引用**,旧定妆图/设定图的文件不会被删除。响应里的 old_assets 逐项列出被解除的旧资产:' +
      'unlinked=[{kind,url,in_history}](in_history=false 表示平台没留记录——典型是客户上传的旧定妆图,要留就把 url 存下来),' +
      'physically_deleted 恒为空。客户说「删掉旧图」时,如实告诉他只是不再使用、文件仍在,别说成已删除。' +
      '传本地文件(file_path,自动上传 COS)或已托管的图片 URL(image_url),二选一。登记免费;内容检查是一次小额视觉审核,按用量后付。' + ASSET_QC_HINT,
    {
      character_id: z.number().int().positive(),
      file_path: z.string().optional().describe('本地定妆图路径(与 image_url 二选一;自动上传 COS)'),
      image_url: z.string().optional().describe('已上传的定妆图 URL(与 file_path 二选一)'),
      allow_issues: z.boolean().optional().describe('内容检查报了问题、客户看过后仍明确坚持用这张图时才传 true(默认拦截)'),
    },
    async ({ character_id, file_path, image_url, allow_issues }) => {
      const url = image_url && image_url.trim()
        ? image_url.trim()
        : (file_path ? await client.uploadLocalFile(file_path, 'image') : '')
      if (!url) throw new Error('file_path 或 image_url 至少提供一个')
      return jsonResult(await client.producePost(`/characters/${character_id}/portrait`, { image_url: url, ...(allow_issues ? { allow_issues: true } : {}) }))
    },
  )
  server.tool(
    'quote_derive_character_portrait',
    '定妆图派生的报价(免费,不出图)。以一个角色的定妆图为参考做图生图:保留五官比例、脸型、眼型与面部标记(痣/疤)的位置,' +
      '只把年龄推演到 age_stage。★典型用途:**同一人物的不同年龄建成了几个独立角色**——批量出定妆图时它们彼此没有身份锚,' +
      '脸会画成不同的人、痣会换边;这时选其中定妆图合格的那个当参考(reference_character_id),给其余年龄的角色逐个派生。' +
      '跨角色派生时穿着与发型按**目标角色档案**的外貌(appearance)与服装锁出,不沿用参考图的衣服——派生前先 get_characters 核对目标角色的 appearance 写对了年龄相应的穿着,' +
      '不对先 update_character 改;不传 reference_character_id = 以目标角色自己的定妆图为参考、只改年龄、不注入服装。' +
      '计价:每张候选 = 本剧图片模型带 1 张参考图的单价(如 gpt-image-2.5-flare 为 11+18=29 点)× count。' +
      '拿到 quote_id 后传给 derive_character_portrait。' + CONFIRM_HINT,
    {
      character_id: z.number().int().positive().describe('目标角色(要出新定妆图的那个)'),
      reference_character_id: z.number().int().positive().optional()
        .describe('参考角色(同剧、已有合格定妆图;通常是同一人物另一年龄的角色)。不传 = 目标角色自己'),
      age_stage: z.string().describe('目标年龄,如「65」「65岁」「中年」'),
      count: z.number().int().min(1).max(6).optional().describe('候选张数 1~6,默认 2;每张单独计费'),
    },
    async ({ character_id, reference_character_id, age_stage, count }) =>
      jsonResult(await client.producePost(`/characters/${character_id}/derive-portrait/quote`, {
        age_stage, ...(reference_character_id ? { reference_character_id } : {}), ...(count ? { count } : {}),
      })),
  )
  server.tool(
    'derive_character_portrait',
    '按报价派生定妆图候选(后台出图,按用量扣点)。只出候选,**不替换**目标角色现有定妆图;' +
      '返回 image_generation_ids,用 get_derived_portrait_candidates 轮询到 completed 后把候选图给客户看,' +
      '客户挑中一张再 adopt_derived_portrait 登记。参数一律以报价时为准(只传 quote_id 即可;另传不同参数会 409)。' +
      '报价后参考角色换了定妆图或剧的图片模型被改 ⇒ 409,重新报价。',
    {
      character_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_derive_character_portrait'),
    },
    async ({ character_id, quote_id }) =>
      jsonResult(await client.producePost(`/characters/${character_id}/derive-portrait`, { quote_id })),
  )
  server.tool(
    'get_derived_portrait_candidates',
    '查定妆图派生候选的进度与图片(免费)。返回每张 {id,status,image_url,error_msg};pending/processing 是还在出,别重复派生(重复扣费)。' +
      '全部 completed 后**亲自逐张看图**:是不是参考角色同一个人(五官、面部标记位置)、年龄对不对、穿着是否符合目标角色档案,把候选给客户挑。',
    {
      character_id: z.number().int().positive(),
      image_generation_ids: z.array(z.number().int().positive()).min(1).describe('derive_character_portrait 返回的 image_generation_ids'),
    },
    async ({ character_id, image_generation_ids }) =>
      jsonResult(await client.produceGet(`/characters/${character_id}/derive-portrait/candidates?ids=${image_generation_ids.join(',')}`)),
  )
  server.tool(
    'adopt_derived_portrait',
    '把客户选中的派生候选登记为目标角色的定妆图(免费登记;内容检查是一次小额视觉审核,按用量后付)。' +
      '效果同 set_character_portrait:之后 AI 重生默认不覆盖;原设定图/多角度头像/全身参考失效且**不会自动重出**——' +
      '登记后按响应里的 next_step 先 generate_character_sheet(character_id) 重出设定图;响应里的 stale_frames 是首帧还用着旧定妆图的镜,' +
      '要用 quote_shot_frame + generate_shot_frame 逐镜重生。内容检查不合规返回 422 不登记,把问题原样告诉客户,客户坚持才带 allow_issues:true。' + ASSET_QC_HINT,
    {
      character_id: z.number().int().positive(),
      image_generation_id: z.number().int().positive().describe('get_derived_portrait_candidates 里客户选中的那张 id'),
      allow_issues: z.boolean().optional().describe('内容检查报了问题、客户看过后仍明确坚持用这张图时才传 true'),
    },
    async ({ character_id, image_generation_id, allow_issues }) =>
      jsonResult(await client.producePost(`/characters/${character_id}/derive-portrait/adopt`, {
        image_generation_id, ...(allow_issues ? { allow_issues: true } : {}),
      })),
  )
  // ── 角色形态变体（受伤 / 损毁 / 断肢等「同一身份、不同身体状态」）──
  const FORM_VARIANT_FLOW = '流程:create_character_form_variant(写状态)→ quote_character_form_variant → 客户同意 → derive_character_form_variant →' +
    ' get_character_form_variants 看图 → bind_character_form_variant 按分镜号范围绑定 → 命中区间的镜重出首帧/视频。'
  server.tool(
    'get_character_form_variants',
    '列出某角色的形态变体(免费):每条 {variant_id,name,description,image_url,has_image,shot_ranges}。enabled=false 表示本剧未开放此能力(写操作会 403)。' +
      '形态变体解决的是**同一个角色的身体状态随剧情改变**(受伤、损毁、肢体缺失、铠甲碎裂等):平台默认每镜都把定妆图当身份锚,已发生的变化会被画回完好状态;' +
      '绑定了形态变体的镜,出图/出视频改用变体图替代定妆图作该角色的身份参考。年龄变化请用 derive_character_portrait,换衣服请用服装(create_wardrobe)。' + FORM_VARIANT_FLOW,
    { character_id: z.number().int().positive() },
    async ({ character_id }) => jsonResult(await client.produceGet(`/characters/${character_id}/form-variants`)),
  )
  server.tool(
    'create_character_form_variant',
    '给角色新建一个形态变体(免费,只建记录不出图)。description 写**与定妆图相比哪里不同**:缺了什么、损伤在哪、程度如何(写可见的状态,不写剧情经过)。' +
      '状态逐步变化(一次比一次严重)就建多个变体,各自绑定不同的镜号区间。' + FORM_VARIANT_FLOW,
    {
      character_id: z.number().int().positive(),
      name: z.string().describe('形态名,≤32 字,如「受伤」「残破」'),
      description: z.string().describe('状态描述(≤300 字):与定妆图相比的可见差异'),
    },
    async ({ character_id, name, description }) =>
      jsonResult(await client.producePost(`/characters/${character_id}/form-variants`, { name, description })),
  )
  server.tool(
    'quote_character_form_variant',
    '形态变体出图的报价(免费,不出图)。以该角色当前定妆图(有基准锚点用锚点)为参考做图生图 1 张:保持同一身份(面部/体型/材质/配色/标志特征),只改成变体描述的状态,' +
      '状态与人物档案的外貌冲突处以状态为准。拿到 quote_id 后传给 derive_character_form_variant。' + CONFIRM_HINT,
    { variant_id: z.number().int().positive().describe('get_character_form_variants / create_character_form_variant 返回的 variant_id') },
    async ({ variant_id }) => jsonResult(await client.producePost(`/character-form-variants/${variant_id}/derive/quote`, {})),
  )
  server.tool(
    'derive_character_form_variant',
    '按报价给形态变体出图(后台出图,按用量扣点)。出好的图直接成为该变体的图(覆盖旧图,不动定妆图)。' +
      '用 get_character_form_variants 轮询 has_image,出好后**亲自看图**:是不是同一个角色、状态是否与描述一致(该缺的确实没画),再给客户确认。' +
      '报价后定妆图、状态描述或剧的图片模型被改 ⇒ 409,重新报价。',
    { variant_id: z.number().int().positive(), quote_id: z.string().describe('来自 quote_character_form_variant') },
    async ({ variant_id, quote_id }) => jsonResult(await client.producePost(`/character-form-variants/${variant_id}/derive`, { quote_id })),
  )
  server.tool(
    'bind_character_form_variant',
    '按分镜号范围绑定形态变体(免费,覆盖式:传全量区间,[] = 解除全部绑定)。区间是 storyboard_number 闭区间,省略 to_shot = 到本集末尾,如「第 5 镜之后都用这个状态」= {episode_id, from_shot:5}。' +
      '命中的镜之后出图/出视频时,该角色的身份参考改用变体图(定妆图/设定图不再送)。同一镜命中多个变体时,起始镜号最大的生效——逐步加重的状态按顺序各绑一段即可。' +
      '变体还没出图时绑定不生效。★只影响之后的出图/出视频:命中区间里已出的首帧/视频要用 quote_shot_frame + generate_shot_frame、regenerate_shot_video 逐镜重出才会换成新状态。',
    {
      variant_id: z.number().int().positive(),
      shot_ranges: z.array(z.object({
        episode_id: z.number().int().positive(),
        from_shot: z.number().int().min(0).describe('起始分镜号(storyboard_number)'),
        to_shot: z.number().int().min(0).optional().describe('结束分镜号(含);省略 = 到本集末尾'),
      })).describe('全量区间列表;[] = 解除绑定'),
    },
    async ({ variant_id, shot_ranges }) =>
      jsonResult(await client.producePut(`/character-form-variants/${variant_id}/shots`, { shot_ranges })),
  )
  server.tool(
    'delete_character_form_variant',
    '删除一个形态变体(软删,免费)。删除后它绑定的镜回到用定妆图;已出的首帧/视频不会自动重出。',
    { variant_id: z.number().int().positive() },
    async ({ variant_id }) => jsonResult(await client.produceDelete(`/character-form-variants/${variant_id}`)),
  )
  server.tool(
    'upload_shot_frame',
    '用**客户自有图片**作为某镜的首帧(first_frame)或尾帧(last_frame)。尾帧可选——仅在想固定某镜结尾画面(大运镜/揭示镜)时传;常规只需首帧。会把该镜已有视频标为过期待重生。自动上传+登记。免费。' +
      '⚠️ 只用于客户自己提供的素材，或**本镜平台候选的局部修补**（recovery_options 的 upload_fixed：在 get_frame_candidates 给的原图上裁切/调色/修小瑕疵，客户确认后上传）。' +
      '想「重画某一镜」请用 generate_shot_frame 让平台重生——外部工具从头生成的图不带本片的身份锚与画风锚,贴进来人物/服装/画风会漂。',
    {
      storyboard_id: z.number().int().positive(),
      file_path: z.string().describe('本地帧图路径'),
      frame_type: z.enum(['first_frame', 'last_frame']).optional().describe('默认 first_frame'),
    },
    async ({ storyboard_id, file_path, frame_type }) => {
      const image_url = await client.uploadLocalFile(file_path, 'image')
      return jsonResult(await client.producePost(`/storyboards/${storyboard_id}/frame`, { image_url, frame_type: frame_type ?? 'first_frame' }))
    },
  )
  server.tool(
    'register_external_delivery',
    '登记外部后期成片，服务端核验 sha256、大小和时长。免费。有原始导出时传导出时的 handoff_pack_id 与 handoff_manifest_sha256；平台使用原始冻结清单，不按登记时最新素材猜来源。没有原始导出时来源标未知。登记不代表客户接受；启用追溯后还需 set_current_delivery 选择当前版本，confirm_delivery_acceptance 记录客户明确确认。file_path 或 file_url 二选一。',
    {
      episode_id: z.number().int().positive(),
      file_path: z.string().optional().describe('本地成片路径(mp4/mov/webm/m4v,≤300MB)'),
      file_url: z.string().optional().describe('已上传到本平台的 public_url(与 file_path 二选一)'),
      handoff_pack_id:z.string().optional(),
      handoff_manifest_sha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),
      note: z.string().max(500).optional(),
      manifest: z.record(z.string(), z.unknown()).optional().describe('外部后期做了什么(≤64KB),原样存进交付清单的 client 段'),
    },
    async ({ episode_id, file_path, file_url, note, manifest, handoff_pack_id, handoff_manifest_sha256 }) => {
      const url = file_path ? await client.uploadLocalFile(file_path, 'footage') : file_url
      if (!url) throw new Error('file_path 与 file_url 必须给一个')
      return jsonResult(await client.producePost(`/episodes/${episode_id}/deliveries`, { file_url: url, note, manifest, handoff_pack_id, handoff_manifest_sha256 }))
    },
  )
  server.tool(
    'list_deliveries',
    '列本集**所有成片版本**(新→旧,平台成片与外部交付共用一条版本号),每条含 sha256、时长、is_current 与完整清单。免费。' +
      '\n★source=platform:平台每出一版成片(compose_episode / rerender_episode / 多画幅)都会**自动登记**,清单记的是**渲染用的那份时间线**——' +
      '每镜用的是原片/合成片/换轨产物/口型产物(source_kind)、对白/配乐/音效各用了哪些文件、字幕条数与文本哈希、文件 sha256,' +
      '以及登记时刻的台词审计分族计数。写交付说明、核对「交出去的是哪一版」以它为准,别凭记忆。' +
      '平台版本**不会自动成为当前交付版**;客户选定哪一版,用 set_current_delivery 指过去。' +
      '\n★source=external:register_external_delivery 登记的外部后期成片。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/deliveries`)),
  )
  server.tool(
    'confirm_delivery_acceptance',
    '只有客户明确确认后才记录接受或撤销接受；不得把下载成功、模型判断或生成完成当客户验收。delivery_id=null 表示只有客户口头确认、文件未核验；否则绑定指定交付版本。选择当前与客户接受是独立事实，使用 set_current_delivery 选定后平台才显示该文件已交付完成。免费，不生成、不改素材。',
    {episode_id:z.number().int().positive(),delivery_id:z.number().int().positive().nullable(),client_accepted:z.boolean(),confirm_client_statement:z.literal(true),note:z.string().min(1).max(1000)},
    async({episode_id,...body})=>jsonResult(await client.producePost(`/episodes/${episode_id}/delivery-confirmation`,body)),
  )
  server.tool(
    'set_current_delivery',
    '把本集的某个成片版本设为当前交付版(例如客户最终选了较早的一版)。免费。平台版本(source=platform)与外部版本都可以设。' +
      '只影响 get_final_cut 的 delivery,不改平台成片。',
    { episode_id: z.number().int().positive(), delivery_id: z.number().int().positive() },
    async ({ episode_id, delivery_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/deliveries/${delivery_id}/current`)),
  )
  server.tool(
    'upload_shot_footage',
    '用**客户自有的整段视频**（录屏 / 产品实拍 / 第三方成片）直接当某镜的视频——实拍素材镜。' +
      '登记后该镜不再 AI 出图/出视频（generate_videos 会跳过它,单镜重生会被拒),终拼原样使用,镜头时长按素材真实长度回写,' +
      '首/尾帧从素材抽帧供帧链与预览用。免费。适用:宣传片里的到账界面录屏、后台大屏实录、产品实拍、客户已有的成片片段。' +
      '⚠️ 别用它把外部 AI 生成的视频贴进来"改画面"——那不带本片身份锚/画风锚,人物·画风必漂;要改画面走 regenerate_shot_video。' +
      '⚠️★**会覆盖这一镜已有的 AI 成片**(video_url 被替换成你传的素材;旧成片仍在但不再是本镜的在用视频,终拼将拼进素材)。' +
      '⚠️★**要拿一段视频当「动作/运镜参考」让 AI 照着重绘,用的不是本工具**——那是 edit_video_shot 的 reference_video_urls' +
      '(或 generate_videos 的参考视频通道)。本工具的语义是「这段视频**就是**成片本身,不再生成」。' +
      '两者传的是同一个文件,结果天差地别:走本工具会让该镜从此被出视频守卫拒(含 edit_video_shot),' +
      '得先 clear_shot_footage 或显式 replace_user_footage 才能继续。' +
      '要换回 AI 生成请先 clear_shot_footage。' +
      '⚠️★**旁白卡镜(黑底字卡镜,导入 [字卡 Ns] 建出的、出视频显示 not_required 的那种)不收素材**:终拼只渲染字卡、不用视频,上传会被 400(narration_card_no_footage)拒。' +
      '片尾 logo / 品牌画面用 set_episode_poster_card;要在一段画面上叠字,把视频传到普通镜再用 set_shot_verse_cards。' + VIDEO_QC_HINT,
    {
      storyboard_id: z.number().int().positive(),
      file_path: z.string().describe('本地视频路径(mp4/mov/webm/m4v,≤300MB)'),
    },
    async ({ storyboard_id, file_path }) => {
      const video_url = await client.uploadLocalFile(file_path, 'footage')
      return jsonResult(await client.producePost(`/storyboards/${storyboard_id}/footage`, { video_url }))
    },
  )
  const GREYBOX_KIND_DESC = 'footage=真人实拍 / 成片当动作参考(默认);greybox_coarse=简单几何体拼的粗粒度白模(官方推荐,效果最好);' +
    'greybox_fine=建模完整的细粒度白模(视频里别带轨迹线 / 坐标轴 / 相机锥,会漏进成片)'
  server.tool(
    'create_motion_reference',
    '把一段**动作 / 运镜参考视频**登记进本人运动参考库(登记免费;白模 kind=greybox_* 登记时平台会顺带做一次输入预检,是一次小额视觉审核,按用量后付),之后用 attach_motion_reference 挂到某镜,AI 出视频时照它的动作、运镜、站位重新生成。' +
      '★**白模(3D 预演)走这里**:kind 选 greybox_coarse / greybox_fine,平台会告诉模型「白模只作运镜 / 节奏 / 景别 / 运动轨迹 / 站位参考,不参考几何体外形和灰模材质」。' +
      '白模建议:粗粒度最好,只用简单几何体拼人物 / 物体;身体只建躯干即可,建了四肢 / 翅膀就把动作补全,否则成片四肢僵硬;单段 ≤30 秒(Seedance 2.5),主体 1~5 个效果最好。' +
      '⚠️ 与 upload_shot_footage 的区别:那个是「这段视频**就是**成片」,本工具是「照这段视频**重新生成**」。' +
      '★白模登记后回执可能带 greybox_precheck(平台预检,只提示不拦截):advisories 每条有 message(问题)与 fix(改法),' +
      '如 too_long(超 30 秒)/ helper_overlays(轨迹线·坐标轴等辅助显示会漏进成片)/ limbs_static(建了四肢却不动)——原样转告客户,改好重新登记再挂镜。',
    {
      file_path: z.string().describe('本地视频路径(mp4/mov/webm/m4v)'),
      name: z.string().min(1).max(80).describe('素材名,方便以后在 list_motion_references 里认出来'),
      kind: z.enum(['footage', 'greybox_coarse', 'greybox_fine']).optional().describe(GREYBOX_KIND_DESC),
      description: z.string().max(240).optional(),
    },
    async ({ file_path, name, kind, description }) => {
      const video_url = await client.uploadLocalFile(file_path, 'video')
      return jsonResult(await client.producePost('/motion-references', { video_url, name, kind, description }))
    },
  )
  server.tool(
    'list_motion_references',
    '列出本人运动参考库里的素材(含白模),免费。返回 id / name / kind / video_url;id 给 attach_motion_reference 用。',
    {},
    async () => jsonResult(await client.produceGet('/motion-references')),
  )
  server.tool(
    'get_shot_motion_reference',
    '看某镜当前挂的运动参考 / 白模与「色块 → 角色」绑定(免费)。greybox_gray_on=false 表示本剧还没开放白模渲染,白模按普通运动参考处理。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/motion-reference`)),
  )
  server.tool(
    'attach_motion_reference',
    '把运动参考 / 白模挂到某镜(免费),asset_id=null 解除挂载(绑定一并清掉)。挂好后照常 quote_videos / generate_videos:该镜改走参考视频路径——' +
      '动作、运镜、站位、景别跟参考视频走,首尾帧不送(厂商规定两者互斥),身份靠角色参考图,出视频前仍要过 review_frames。' +
      '★**白模有多个模型时务必传 greybox_bindings**,写明白模里「哪个色块是哪个角色」(如 [{proxy:"红色模型",character_id:12},{proxy:"蓝色模型",character_id:15}]);' +
      '平台会把对应角色的参考图编号写进提示词,不绑定的话多人镜容易串身份。proxy 按客户白模里的真实颜色 / 编号写,character_id 必须是本剧角色(get_characters)。' +
      '绑定了但不在本镜出镜名单里的角色,参考图也会自动带上。不传 greybox_bindings = 同一素材保留原绑定、换了素材就清空。',
    {
      storyboard_id: z.number().int().positive(),
      asset_id: z.number().int().positive().nullable().describe('list_motion_references / create_motion_reference 返回的 id;null = 解除挂载'),
      greybox_bindings: z.array(z.object({
        proxy: z.string().min(1).max(24).describe('白模里那个模型的称呼,如「红色模型」「1号模型」'),
        character_id: z.number().int().positive(),
      })).max(10).nullable().optional().describe('白模色块 → 本剧角色;null / [] 清空'),
    },
    async ({ storyboard_id, asset_id, greybox_bindings }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/motion-reference`, {
        asset_id, ...(greybox_bindings !== undefined ? { greybox_bindings } : {}),
      })),
  )
  server.tool(
    'generate_greybox_previs',
    '按分镜已有字段**自动生成粗粒度白模**并挂到镜上(免费):景别 / 机位高度与方位 / 运镜(推拉摇移跟升降环绕) / 站位 / 朝向 / 时长 / 动作(走近、后退、转身、坐下等)→ 平台本机渲成几何体白模视频(每个角色一种颜色、只建躯干),登记成 greybox_coarse 并**自动写好 greybox_bindings**,不用客户自己建白模。目的是把景别 / 运镜 / 站位从文字约束变成像素约束,治「镜头调度不听话」。★挂上后该镜改走参考视频路径:**首尾帧不再送达**(身份靠角色参考图),**视频报价会上涨约两成**(参考视频按秒计费)——生成前把这两点讲给客户。★内部对照(15 个镜位):推 / 拉 / 摇 / 环绕比照常出视频明显听话,起幅贴首帧;**没有人物走动的移镜效果弱**,这类镜不建议用白模。★先 dry_run=true 看平台按哪些字段、做了哪些假设(assumptions:缺失字段的兜底),字段不对先 update_shot 改再生成。不适用的镜会返回原因:插入镜、没有出镜角色、超过 15 秒、状态变化镜(依赖尾帧终态,确需生成传 include_state_change=true)。镜上已挂客户自己的运动参考时不覆盖(409),确要替换传 replace_existing=true。传 episode_id 不传 storyboard_id = 整集批量(一次 ≤40 镜,可用 storyboard_ids 选镜)。本剧未开放时回 409(灰度中)。生成后照常 review_frames → quote_videos → generate_videos。',
    {
      storyboard_id: z.number().int().positive().optional().describe('单镜;与 episode_id 二选一'),
      episode_id: z.number().int().positive().optional().describe('整集批量;不传 storyboard_ids = 本集全部镜(≤40)'),
      storyboard_ids: z.array(z.number().int().positive()).max(40).optional().describe('整集模式下只做这几镜'),
      dry_run: z.boolean().optional().describe('true = 只回规格与假设,不渲染不挂载'),
      replace_existing: z.boolean().optional().describe('true = 替换客户自己挂的运动参考'),
      include_state_change: z.boolean().optional().describe('true = 状态变化镜也生成(会失去尾帧终态约束)'),
    },
    async ({ storyboard_id, episode_id, storyboard_ids, dry_run, replace_existing, include_state_change }) => {
      const body = { dry_run, replace_existing, include_state_change }
      if (storyboard_id) return jsonResult(await client.producePost(`/storyboards/${storyboard_id}/greybox-previs`, body))
      if (episode_id) return jsonResult(await client.producePost(`/episodes/${episode_id}/greybox-previs`, { ...body, ...(storyboard_ids ? { storyboard_ids } : {}) }))
      return jsonResult({ error: 'storyboard_id 或 episode_id 必须给一个' })
    },
  )
  server.tool(
    'get_greybox_previs',
    '看某镜的自动白模(免费):attached=当前挂的是不是平台自动生成的白模;stale=true 表示镜头字段改过、白模已过时,需要重新 generate_greybox_previs;current 是按当前字段会生成的规格与假设;skip 是不适用的原因。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/greybox-previs`)),
  )
  server.tool(
    'list_unlinked_assets',
    '列出本剧「已解除引用」的旧资产(免费):清尾帧、换定妆图时被摘下来的旧尾帧/旧定妆图/旧设定图/发型·身体参考/视频锚,每个 URL 一条。' +
      '这些文件仍然存在于存储里。清单会尽量排除已被重新用上的图,但不保证完全排除——某张图是否还在别处被引用,' +
      '以平台的全库检查为准。客户问「旧图还在不在」时用它。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/unlinked-assets`)),
  )
  server.tool(
    'preview_delete_asset',
    '预览「真删除」某个旧资产文件(免费、只读)。真删除会从存储里**永久删除**这张图的全部版本,不可撤销。' +
      '返回 deletable(能不能删)、reasons(不能删的原因,如 still-referenced 仍被引用 / no-trusted-provenance 无法证明归属 / not-drama-owner 不是剧主)、' +
      'blocking(还在引用它的位置)、history(会失效的历史记录条数)、copies(各存储桶里的版本数),能删时附 confirm_token(10 分钟内有效、只能用一次)。' +
      '★必须把预览结果原样告诉客户,客户明确说「确认删除」后才能调 delete_asset' + ALWAYS_ASK('删除资产') + '。' +
      '只有剧主能删;只能删能证明归属的文件——平台为本剧生成的图,或客户通过平台上传(上传时有签发记录)的图;更早上传、没有签发记录的图删不了,只能解除引用。',
    { drama_id: z.number().int().positive(), url: z.string().describe('要删除的图片地址(通常来自 list_unlinked_assets 或解除引用回执)') },
    async ({ drama_id, url }) => jsonResult(await client.producePost(`/dramas/${drama_id}/asset-delete/preview`, { url })),
  )
  server.tool(
    'delete_asset',
    '★不可撤销:永久删除某个旧资产文件的全部版本(两个存储桶)。必须先 preview_delete_asset,把结果给客户看,客户明确确认后,' +
      '带上同一个 url 与预览返回的 confirm_token 调用。执行前平台会重跑全部检查,影响范围和预览时不一致会拒绝(409),需要重新预览。' +
      '部分副本删除失败会返回 502 与回执,文件可能还在,可重新预览后重试。不要自动重试、不要批量删除客户没逐个确认过的文件。',
    {
      drama_id: z.number().int().positive(),
      url: z.string(),
      confirm_token: z.string().describe('preview_delete_asset 返回的一次性确认凭证'),
    },
    // 失败响应自带结构化回执（哪个桶删了几个版本、哪些失败）——用不抛错的调用原样交给 agent（#684 review）
    async ({ drama_id, url, confirm_token }) => {
      const r = await client.producePostRaw(`/dramas/${drama_id}/asset-delete`, { url, confirm_token })
      return jsonResult(r.ok ? (r.body?.data ?? r.body) : { http_status: r.http_status, ...r.body })
    },
  )
  server.tool(
    'clear_shot_frame',
    '清除某镜的尾帧(解除引用,免费)。用于换了定妆图/改了剧情后,旧尾帧会把旧人物/旧画面带进重生的视频时,先清掉它再 regenerate_shot_video。' +
      '只能清尾帧:首帧是出视频的起点,要换首帧用 generate_shot_frame 重生或 upload_shot_frame 替换。' +
      '★这是解除引用,不是删除:文件不会被删,响应里 unlinked[].in_history=true 的可在 get_asset_versions 找回,physically_deleted 恒为空——如实告诉客户。' +
      '本镜已有视频会被标为过期(video_stale)。尾帧已定稿(pinned)会返回 409,客户确认后带 release_pin:true(会一并解除定稿);尾帧正在生成也会 409,等它结束再清。' +
      '响应的 still_referenced_by 列出同剧仍在用这张图的其它镜(典型:下一镜首帧是它的裸拷贝)——这些不会被连带清掉,需要的话逐镜重生。',
    {
      storyboard_id: z.number().int().positive(),
      release_pin: z.boolean().optional().describe('尾帧已定稿时,客户确认后传 true:清除并解除定稿'),
    },
    async ({ storyboard_id, release_pin }) => jsonResult(await client.producePost(
      `/storyboards/${storyboard_id}/frame/clear`,
      { frame_type: 'last_frame', ...(release_pin ? { release_pin: true } : {}) },
    )),
  )
  server.tool(
    'clear_shot_footage',
    '清除某镜的实拍素材(video_url 置空、来源标记清掉),让这一镜恢复可 AI 生成视频。免费。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceDelete(`/storyboards/${storyboard_id}/footage`)),
  )
  server.tool(
    'upload_scene_image',
    '用客户自有图片作为某场景的场景图(空景基板·背景锚:同场景每一镜都锚在它上面)。自动上传+登记。' +
      '★★图片规范(登记前平台会自动检查,不合规返回 422 且不登记):**空景,画面里不能有任何人物**' +
      '(含远处路人、海报/屏幕里的人——图里的人会被复刻成多余路人或重影角色,和分镜里真正的角色抢位置);' +
      '单一完整画面(不是拼图/多格);无叠加文字/水印/logo(画面里本来就有的招牌门牌可以)。' +
      '客户的实拍图里有人:请客户换无人版本,或改用 regenerate_scene_image 让平台出空景。' +
      '被拒时把 message 里的问题原样告诉客户;只有客户看过问题后明确坚持,才带 allow_issues:true 重传(自动检查可能误判)。' +
      '登记免费;内容检查是一次小额视觉审核,按用量后付。' +
      '★换了场景图后旧的打光参考图作废,平台**不会**自动补(那要另扣一张图的点数):' +
      '回执 lighting_ref.needed=true 时把 estimated_points 告诉客户' + MODE_DECIDES('跑不跑') + ',再调 quote_scene_lighting_ref → generate_scene_lighting_ref。' +
      '上传时该场景还没有分镜(needed=false 且分镜还没建)的,等分镜建好后再调 quote_scene_lighting_ref 看要不要补——平台不会自动补上传图的打光参考图。' + ASSET_QC_HINT,
    {
      scene_id: z.number().int().positive(),
      file_path: z.string().describe('本地场景图路径'),
      allow_issues: z.boolean().optional().describe('内容检查报了问题、客户看过后仍明确坚持用这张图时才传 true(默认拦截)'),
    },
    async ({ scene_id, file_path, allow_issues }) => {
      const image_url = await client.uploadLocalFile(file_path, 'image')
      return jsonResult(await client.producePost(`/scenes/${scene_id}/image`, { image_url, ...(allow_issues ? { allow_issues: true } : {}) }))
    },
  )
  server.tool(
    'upload_prop_sheet',
    '用客户自有图片作为某道具的设定图。自动上传+登记。上传本身免费。' + PROP_IMAGE_AUTO_CHECKS_HINT + ASSET_QC_HINT,
    { prop_id: z.number().int().positive(), file_path: z.string().describe('本地道具图路径') },
    async ({ prop_id, file_path }) => {
      const image_url = await client.uploadLocalFile(file_path, 'image')
      return jsonResult(await client.producePost(`/props/${prop_id}/sheet`, { image_url }))
    },
  )

  // ========== B · 视频就地编辑 / 剪辑 ==========
  server.tool(
    'get_edit_capabilities',
    '查视频编辑能力开关(就地编辑 / 区间替换是否可用)。免费。',
    {},
    async () => jsonResult(await client.produceGet('/videos/edit-capabilities')),
  )
  server.tool(
    'quote_edit_video_shot',
    '报价:对某镜做就地编辑/区间替换要多少点。返回 quote_id。零扣费。' +
      '本镜须已有视频。★要为本次编辑单独选引擎,model 在报价和 edit_video_shot 里都要传同一个,报价才按实际派发的引擎计价;' +
      'kling-4.0 编辑按可灵「有输入视频」档计价(输入≤输出时按输出秒×2),比普通出视频约贵两成。' +
      '★本镜由平台本地渲染静帧(描述被判为黑场 / 字卡类画面,或首尾帧是锁定的同一张图)⇒ 400 不报价:编辑指令对这类镜不生效,把 message 原样讲给客户并按它说的先改镜。',
    {
      storyboard_id: z.number().int().positive(),
      model: z.enum(VIDEO_ENGINES).optional().describe('本次编辑的引擎(缺省=跟随剧 video_engine),须与 edit_video_shot 传的一致'),
    },
    async ({ storyboard_id, model }) => jsonResult(await client.producePost(`/storyboards/${storyboard_id}/edit/quote`, model ? { model } : {})),
  )
  server.tool(
    'edit_video_shot',
    '确认后就地编辑某镜视频:按 instruction 改,可带参考图/视频/音频,或用 start_sec/end_sec 做区间替换。' +
      '可用 model 为本次编辑单独选引擎(与剧引擎可不同):hailuo-3=MiniMax H3 强保真编辑约1/3成本;wan3.0/wan3.0-prime=WAN 3.0 强语义编辑约4折(环境可能跟随指令扩写);' +
      'H3/WAN 均不支持 start_sec/end_sec 区间(传了会 400),编辑/续写的输入视频在 H3/WAN 上另按秒计费。' +
      '\n★参考素材条数按本次实际派发的引擎(model 优先、否则剧引擎)核:Seedance 2.5 = 参考图 30 / 额外参考视频 9(源视频另占 1 段,视频合计 ≤30 秒)/ 参考音频 10;' +
      '其余引擎 = 9 / 2 / 3(2.0 视频合计 ≤15 秒)。超出直接 400、不扣费,**平台不会替你截断**——指令里的「图片N / 视频N / 音频N」按上传顺序编号,删减后编号要跟着改。' +
      '官方经验:视频编辑参考图 1~5 张效果最好,6~8 张可试,更多未必更好。' +
      '\n★回执里出现 `edit_instruction_negation_advisory` = 你的指令里有**否定式约束**(「不能采用X」「不要出现X」)。' +
      '视频模型把名词当正向线索,写「不要 X」往往反而把 X 演出来——被否定的那个动作/物件恰恰是模型先验里最显眼的。' +
      '这不是拦截,任务已照常提交;但**下一轮改指令时务必删掉否定句,改成正向描述**(把该做什么写具体:起手动作、手的位置、每一拍的时值),' +
      '否则同一个毛病会一直复现。已实测:客户写「不能采用参考图举手单脚的静态舞姿」,成片开头的抬臂手势就被参考图那个举手带跑了。' +
      '\n★收到 **409「本镜是用户上传的实拍素材」** = 这一镜被 upload_shot_footage 登记成了实拍素材镜,不是模型或引擎的问题,换引擎重试无用。' +
      '两条出路:要以该素材为源做 AI 重绘 → 带 replace_user_footage=true 重发;要恢复成普通 AI 镜 → 先 clear_shot_footage。' +
      '\n★收到 **409 + `in_flight_generation_id`** = 这一镜还有一条生成没跑完(上一次编辑 / 重生 / 批量出视频),' +
      '这次编辑没提交、没扣费,quote 已作废。编辑的源是本镜当前视频,在途那条一完成就会换掉它——所以先等它完成、看过结果,' +
      '再重新 quote 并编辑;**别连发**多条编辑想让它们叠加,每一条都只基于当时的源。' +
      '若在途那条正是你刚提交的同一次编辑(例如调用超时后重发),直接等它的结果,不必再发。' +
      '同一次编辑原样重发(指令、参考素材、区间、引擎都一样)不会 409,会挂到在途那条上、不重复扣费。' +
      SHOT_REGEN_HINT('重出视频最多 3 次(与 regenerate_shot_video 合计)') + CONFIRM_HINT + VIDEO_QC_HINT + VERBOSE_HINT,
    {
      storyboard_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_edit_video_shot'),
      instruction: z.string().describe('编辑指令(如"把背景换成夜晚")'),
      model: z.enum(VIDEO_ENGINES).optional().describe('本次编辑的引擎(缺省=跟随剧 video_engine),须与 quote_edit_video_shot 传的一致;hailuo-3/wan3.0/wan3.0-prime/kling-4.0 不支持区间编辑;kling-4.0 编辑内测中(未开放的剧 400),只支持附参考图、不支持参考视频/音频'),
      reference_image_urls: z.array(z.string()).max(30).optional().describe('参考图 URL(先 upload_image 拿);Seedance 2.5 最多 30 张,其余引擎最多 9 张'),
      reference_video_urls: z.array(z.string()).max(9).optional().describe('额外参考视频 URL;源视频另占 1 段。Seedance 2.5 最多 9 段(含源视频总长 ≤30 秒),其余引擎最多 2 段'),
      reference_audio_urls: z.array(z.string()).max(10).optional().describe('参考音频 URL;Seedance 2.5 最多 10 段,其余引擎最多 3 段'),
      start_sec: z.number().optional().describe('区间替换起点秒'),
      end_sec: z.number().optional().describe('区间替换终点秒'),
      replace_user_footage: z.boolean().optional().describe(
        '本镜是实拍素材镜(upload_shot_footage 传过)时,显式允许以它为源做编辑并用 AI 产物覆盖它。' +
        '不传则被守卫拒(409,带中文出路)。想保留素材就别传,改用 clear_shot_footage 换回 AI 生成。'),
      ...SHOT_REGEN_ARG,
      ...VERBOSE_ARG,
    },
    async ({ storyboard_id, verbose, ...rest }) =>
      jobResult(await client.producePost(`/storyboards/${storyboard_id}/edit/generate`, rest), verbose),
  )
  // ========== B2 · VACE 视频重绘 / 换装重绘(保留原片动作,重画人物与服装) ==========
  const VACE_COMMON =
    '\n★与 edit_video_shot 的分工:edit 是按指令改画面(换背景/调色/局部改动);重绘/换装重绘是**以本镜现有视频为动作骨架,把人物与服装整体重画**,' +
    '动作、口型时机、镜头运动跟原片走,音轨贴回原片。' +
    '\n★**客户自己的视频也能转绘**:先 upload_shot_footage 把它登记成某镜的实拍素材(会抽出首尾帧、回写时长),再对该镜报价/发起即可;' +
    '转绘结果写回后该镜不再是实拍素材镜。' +
    '\n★时长:≤5 秒一单(按 5 秒计费);本剧开了长镜头接力(get_repaint_capabilities 的 relayMaxSegments>0)时 5~约14 秒自动切 ≤3 段接力,' +
    '每段一单、报价是合计;再长先 split_shot。' +
    '\n★异步:发起返回一条生成记录(接力时是段 1),用 get_repaint_status(storyboard_id, generation_id) 查到 completed/failed;' +
    '接力进行中会带 relay.segments_done/segments。完成后本镜视频即换成转绘结果;不满意用 restore_repaint_original 切回原片(免费)。'
  server.tool(
    'get_repaint_capabilities',
    '查本剧能用哪些视频转绘:repaint(视频重绘)/ reskin(换装重绘)是否开放、单段源片上限 maxSourceSec、' +
      '长镜头接力最多段数 relayMaxSegments(0=没开,>5 秒的镜不能转绘)。免费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/vace-capabilities`)),
  )
  server.tool(
    'quote_repaint_shot_video',
    '报价:对某镜做**视频重绘**(按描述 + 参考图重画人物与服装,保留原片动作)要多少点。返回 quote_id。零扣费。本镜须已有视频。' +
      '报价只认本镜当前这段视频——之后视频被换(重生/上传/编辑完成),发起会 409,重新报价即可。' + VACE_COMMON,
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.producePost(`/storyboards/${storyboard_id}/repaint/quote`)),
  )
  server.tool(
    'repaint_shot_video',
    '确认后对某镜做视频重绘。扣费上限 = 报价的 estimated_points(接力时为整条合计)。' +
      '\n★参考图:不传 reference_image_url 时自动取本镜角色的(换装)定妆图——**不带参考图人也会被换掉**;' +
      'auto_reference=false 表示明确不要参考图(只按描述画)。' +
      '\n★keep_scene 缺省 true:把本镜场景/道具/动作补进描述,只换人与衣服;传 false = 连场景一起重画。' +
      '\n★control:posebodyface(缺省,保口型,说话镜用它)/ posebody(不带脸,嘴不动)/ depth(按景深,纯色背景易出竖条纹)/ scribble(线稿)。' +
      'strength 只收 0 或 1。' +
      '\n★本镜绑了产品文字(需保留商品原文)时会被拒(重绘会重画画面里的字)。' + VACE_COMMON + CONFIRM_HINT + VERBOSE_HINT,
    {
      storyboard_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_repaint_shot_video'),
      prompt: z.string().describe('要画成什么样(人物外貌、服装、风格)。正向描述,别写「不要 X」'),
      control: z.enum(['posebodyface', 'posebody', 'depth', 'scribble']).optional().describe('动作控制方式,缺省 posebodyface'),
      strength: z.union([z.literal(0), z.literal(1)]).optional().describe('0 或 1,缺省 1'),
      reference_image_url: z.string().optional().describe('主体参考图 URL(先 upload_image 拿);缺省自动取本镜角色定妆图'),
      auto_reference: z.boolean().optional().describe('false = 明确不带参考图(人会按描述重画)'),
      keep_scene: z.boolean().optional().describe('缺省 true:保留原片场景与道具,只换人和衣服'),
      ...VERBOSE_ARG,
    },
    async ({ storyboard_id, verbose, ...rest }) =>
      jobResult(await client.producePost(`/storyboards/${storyboard_id}/repaint/generate`, rest), verbose),
  )
  server.tool(
    'quote_reskin_shot_video',
    '报价:对某镜做**换装重绘**(给一张已换好装的首帧,按原片动作把整段视频续成这身打扮)要多少点。返回 quote_id。零扣费。' +
      '本镜须已有视频;该功能按剧开放,先看 get_repaint_capabilities 的 reskin。' + VACE_COMMON,
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.producePost(`/storyboards/${storyboard_id}/reskin/quote`)),
  )
  server.tool(
    'reskin_shot_video',
    '确认后对某镜做换装重绘。扣费上限 = 报价的 estimated_points。' +
      '\n★first_frame_url 是**换好装的首帧**:必须与原片首帧**构图、人物姿势、道具位置逐一对齐**(只换衣服),' +
      '否则整段会跑偏——实测失败都出在首帧。完成后它会成为本镜正式首帧。只收公网 https 图片(先 upload_image 拿)。' +
      '\n★prompt 可留空(系统看首帧自动写);写的话别用「制服/军装」这类服装类别词,模型会自行加肩章条纹,直接描述颜色款式。' +
      '\n★control:posebodyface(缺省,保口型)/ depth。本镜绑了产品文字时会被拒。' + VACE_COMMON + CONFIRM_HINT + VERBOSE_HINT,
    {
      storyboard_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_reskin_shot_video'),
      first_frame_url: z.string().describe('换好装的首帧 https URL,须与原片首帧构图对齐'),
      prompt: z.string().optional().describe('可留空:系统看首帧自动写'),
      control: z.enum(['posebodyface', 'depth']).optional().describe('缺省 posebodyface'),
      ...VERBOSE_ARG,
    },
    async ({ storyboard_id, verbose, ...rest }) =>
      jobResult(await client.producePost(`/storyboards/${storyboard_id}/reskin/generate`, rest), verbose),
  )
  server.tool(
    'get_repaint_status',
    '查一次视频重绘/换装重绘的进度。generation_id 用发起时返回的 id(接力时就是段 1 的 id,返回的是整条链的状态)。免费。' +
      '\n· status=processing:进行中;接力时带 relay.segments_done/segments。' +
      '\n· status=completed:本镜视频已换成转绘结果(video_url / local_path);接力完成时带 relay.final_generation_id——' +
      '**切回原片要用这个 final_generation_id**,不是段 1 的 id。' +
      '\n· status=completed 但 errorMsg 含「未写回」:任务期间本镜视频被换掉,结果存档在这条记录里、没覆盖本镜。' +
      '\n· status=failed:errorMsg 是中文原因(接力会说明第几段失败),镜头未改动,已扣的按规则退。' + VERBOSE_HINT,
    {
      storyboard_id: z.number().int().positive(),
      generation_id: z.number().int().positive().describe('repaint_shot_video / reskin_shot_video 返回的 id'),
      ...VERBOSE_ARG,
    },
    async ({ storyboard_id, generation_id, verbose }) =>
      jobResult(await client.produceGet(`/storyboards/${storyboard_id}/vace/${generation_id}`), verbose),
  )
  server.tool(
    'restore_repaint_original',
    '把某镜从转绘结果切回转绘前的原片(换装重绘连首帧一起恢复)。免费。' +
      'generation_id = 本镜当前视频对应的那次转绘(接力取 get_repaint_status 的 relay.final_generation_id)。' +
      '\n★409 = 之后本镜又出过别的视频,不覆盖(保护后来的结果);有视频任务在跑时也别切回,在跑那单会因源片不符被存档(白花钱)。',
    {
      storyboard_id: z.number().int().positive(),
      generation_id: z.number().int().positive(),
    },
    async ({ storyboard_id, generation_id }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/vace-restore`, { generation_id })),
  )
  server.tool(
    'quote_regenerate_shot_video',
    '报价:重生某镜视频要多少点。返回 quote_id。零扣费。旁白卡镜不出视频(成片时渲染黑底文字卡)⇒ 400 不报价。' +
      '\n★**按镜指定视频引擎**:传 model 即只为这一镜这一次重生换引擎(不改剧级 video_engine,其它镜照旧);' +
      '报价按该引擎计价,quote_id 把引擎钉死,regenerate_shot_video 派发的就是它——要换引擎必须重新报价,生成时再传引擎无效。' +
      '回执 video_engine = 实际派发的引擎,engine_overridden=true 表示盖过了剧引擎。' +
      '\n★回执带 **local_static**(estimate_source=local-static、estimated_points=0)= 本镜由平台本地渲染成静帧、不调视频厂商、不扣视频点数:' +
      'origin=black_shot 是描述被判为黑场 / 字卡类画面,origin=locked_freeze 是首帧和尾帧为客户锁定的同一张图。把 local_static.message 原样讲给客户;' +
      'black_shot 的镜如果本该有动作,先 update_shot 改掉描述里的黑场 / 黑屏 / 字卡字样再重新报价,直接重出仍是一张不动的图。这时传 model 不生效。' +
      '\n★**内测·单镜中间关键帧**:回执带 shot_keyframes(只在内测剧)时,mode=keyframes 表示本次会把首帧 + ready 的中间帧(+尾帧)按秒数一起送给 Seedance 2.5' +
      '(首帧变软约束、秒数误差约 ±1 秒、点数不变);mode=first_frame 时 reason 说明为什么没走(如 strict-continuity = 首帧是上一镜尾帧拷贝,接缝优先)。' +
      '★所选引擎必须支持本剧分辨率(seedance-2.5 只有 480p/720p;hailuo-3 只有 720p/1080p;wan3.0/wan3.0-prime 480p~1080p),不支持则 400 并列出可选引擎——不会悄悄换成别的引擎出片;' +
      '本镜时长也不能超过该引擎单镜上限(seedance-2.5/wan3.0 30s,hailuo-3 15s),超了 400(厂商会截断)。' +
      '适用:某镜在本剧引擎上反复失败/被厂商审核拒/镜内自剪,单独换一个引擎试。' +
      '★同剧混用引擎有画风/身份漂移风险,换完先看这一镜再决定要不要推广;写实真人镜别换 wan3.0/wan3.0-prime(真人脸 720p+ 常被厂商拒)。' +
      ENGINE_COMPARE_HINT('带上该引擎作为 model 重新 quote_regenerate_shot_video') + 'cheapest = 能报出价的引擎里最省的那个。' +
      ENGINE_UNAVAILABLE_HINT('带上该引擎作为 model '),
    {
      storyboard_id: z.number().int().positive(),
      model: z.enum(VIDEO_ENGINES).optional().describe(
        '本镜本次重生的视频引擎(缺省=跟随剧 video_engine)。seedance-2.5 / hailuo-3 / wan3.0 / wan3.0-prime,能力与单价见 update_project_settings 的 video_engine'),
      ...COMPARE_ENGINES_ARG,
    },
    async ({ storyboard_id, model, compare_engines }) =>
      jsonResult(await videoQuote(() => client.producePost(`/storyboards/${storyboard_id}/regen/quote`, { ...(model ? { model } : {}), ...(compare_engines === false ? {} : { compare_engines: true }) }))),
  )
  server.tool(
    'regenerate_shot_video',
    '确认后重生某镜视频(可选新 prompt)。' +
      '\n★收到 **409 SLICE_WRITEBACK_IN_PROGRESS** = 本镜所在场景组视频刚出完(已扣费)、正在切段写回(get_storyboards 里 video_status=slice_writeback),本次未执行未扣费;等 1~3 分钟写回完再看,别重试重出。' +
      '\n★收到 **409「本镜是用户上传的实拍素材」** = 该镜被 upload_shot_footage 登记成实拍素材镜,不是模型问题,换引擎无用;' +
      '要用 AI 视频覆盖它就带 replace_user_footage=true,要保留素材就别重生。' +
      '\n★收到 **409 + `in_flight_generation_id`** = 这一镜还有一条生成没跑完,而且它不是按这次的内容发起的' +
      '(你带了新 prompt / 之后用 update_shot 改过该镜 / 之后换过该镜的首帧或尾帧——重出、上传、补出尾帧都算 / ' +
      '这次带的帧、参考素材或引擎等参数与那次不同 / 在途的是一次编辑)。prompt 没变也可能是这个 409。' +
      '这次重生没提交、没扣费,quote 已作废。' +
      '先等在途那条完成、看过结果,再重新 quote 并重生——否则拿到的视频是旧内容(旧提示词或旧首尾帧)出的,会误以为改动没效果。' +
      '\n★成功但返回里带 **`reused_in_flight: true`** = 同样的内容已经在生成(重发/双击/批量出视频已派发),' +
      '这次没有新建、没有新扣费,返回的就是在途那一条,看它的进度即可,不必再发。' +
      '\n★返回里带 **`local_static`** 且 charged_points=0 = 本镜已由平台本地渲染成静帧(status=completed,video_url 即这镜的视频),' +
      '没调厂商、没扣视频点数(报价时已是 0 点);想让它动起来,先 update_shot 改掉描述里的黑场 / 黑屏 / 字卡字样,再重新报价重出。' +
      SHOT_REGEN_HINT('重出视频最多 3 次(与 edit_video_shot 合计)') + REVIEW_GATE_HINT('review_frames', '镜头图片') + CONFIRM_HINT + VIDEO_QC_HINT + VERBOSE_HINT,
    {
      storyboard_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_regenerate_shot_video'),
      ...REVIEW_ARGS,
      prompt: z.string().optional().describe('可选:覆盖该镜视频 prompt'),
      replace_user_footage: z.boolean().optional().describe(
        '本镜是实拍素材镜时,显式允许用 AI 重生的视频覆盖它(不传则被守卫拒 409)。'),
      ...SHOT_REGEN_ARG,
      ...VERBOSE_ARG,
    },
    async ({ storyboard_id, quote_id, review_token, acknowledge_review, auto_acknowledge, prompt, replace_user_footage, customer_approved_more_regens, verbose }) =>
      jobResult(await client.producePost(`/storyboards/${storyboard_id}/regen/generate`, {
        quote_id,
        review_token,
        acknowledge_review,
        auto_acknowledge,
        customer_approved_more_regens,
        ...(prompt ? { prompt } : {}),
        ...(replace_user_footage !== undefined ? { replace_user_footage } : {}),
      }), verbose),
  )
  server.tool(
    'split_shot',
    '把某镜按首尾帧拆成两镜(结构操作)。免费。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.producePost(`/storyboards/${storyboard_id}/split`)),
  )
  server.tool(
    'trim_shot',
    '裁剪某镜时长(in_ms/out_ms)。免费;返回后需 rerender_episode 重拼成片。',
    {
      storyboard_id: z.number().int().positive(),
      in_ms: z.number().int().min(0).optional(),
      out_ms: z.number().int().min(0).optional(),
    },
    async ({ storyboard_id, in_ms, out_ms }) =>
      jsonResult(await client.producePut(`/storyboards/${storyboard_id}/trim`, { in_ms, out_ms })),
  )
  server.tool(
    'set_shot_post',
    "终拼后期(镜级,免费,不重生、不扣费):① mirror_h 单镜水平镜像——画面左右翻转并同时对调左右声道,补救过轴镜(人物站位/伸手方向与前后镜左右相反);画面里有字(招牌、烧录字幕)的镜不要镜像,字会反过来。② grade_group 调色分组名——同名的镜一起自动拉平曝光与白平衡(默认按场景分组;单场景剧里清晨/黄昏/夜这类不同时段要各起一个组名,否则会被拉成一锅);grade_ref=true 把本镜设为该组的参考镜,组内其它镜向它看齐(不设则向组内中位数看齐)。③ audio_lead_in_ms J-cut——本镜的声音比画面早这么多毫秒进来(压在上一镜尾部,上一镜声音随之淡出),0~800,常用 300~500;原声镜的提前声音取自本镜源片入点之前那一段,所以**本镜必须先用 trim_shot 设入点(in_ms)≥提前量**,不够会按入点余量自动缩短,入点为 0 则不生效;有叠化转场或变速的接缝不做。④ hit_stop / hit_stop_at_ms 命中定格——剪辑层会在动作镜的打击点让画面停约 0.15 秒再轻微震动(get_final_cut 的 hit_stop_shots 列出哪些镜被加了、落在哪一毫秒);客户觉得某镜中途「顿一下」像卡顿,hit_stop=false 关掉本镜,或 hit_stop_at_ms=<本镜内毫秒,从入点算> 把落点挪到真正打中的那一下;hit_stop_at_ms=null 回到自动估算。这一项不受 gray_on 限制,回包 hit_stop_gray_on=false 表示本剧本来就没开定格。只传要改的键,空调用=查看当前值;grade_group 传 null 取消分组。回包 gray_on=false 表示本剧尚未开放①~③这组后期(值已保存,开放后生效)。改完要 compose_episode 重新合成才生效(rerender_episode 沿用旧时间线,不会带上)。",
    {
      storyboard_id: z.number().int().positive(),
      mirror_h: z.boolean().optional(),
      grade_group: z.string().max(40).nullable().optional(),
      grade_ref: z.boolean().optional(),
      audio_lead_in_ms: z.number().int().min(0).max(800).optional(),
      hit_stop: z.boolean().optional().describe('false=本镜不做命中定格;true=照剧级规则(默认)'),
      hit_stop_at_ms: z.number().int().min(1).max(60000).nullable().optional().describe('指定定格落点(本镜内毫秒,从入点算);null=回到自动估算'),
    },
    async ({ storyboard_id, ...rest }) =>
      jsonResult(await client.producePut(`/storyboards/${storyboard_id}/compose-post`, rest)),
  )
  server.tool(
    'set_ambient_bed',
    "整场环境声床(免费,不重生、不扣费):给一组镜挂同一条环境底噪素材(风声、鸟鸣、室内底噪等),终拼时相邻且同一条素材的镜合成**一条连续轨**——跨镜不断、整段两端各淡 0.4 秒、有人说话时自动压低约 5dB。用来解决「每镜环境声各不相同、一切镜底噪就跳」。beds 每项 = {storyboard_ids, audio_url, gain_db?}:audio_url 必须是公网 http(s) 音频(素材短于整段会无缝循环),gain_db 取 -40~0、缺省 -18;audio_url=null 取消这些镜的声床。同一场戏里不同时段要换素材就分成两项;中间想静一下的镜不放进任何一项,声床会在那里断开。回包 runs 是按镜序合成的段;gray_on=false 表示本剧尚未开放(值已保存,开放后生效)。改完要 compose_episode 重新合成才生效(rerender_episode 沿用旧时间线)。MV 不铺声床。",
    {
      episode_id: z.number().int().positive(),
      beds: z.array(z.object({
        storyboard_ids: z.array(z.number().int().positive()).min(1).max(300),
        audio_url: z.string().url().nullable(),
        gain_db: z.number().min(-40).max(0).optional(),
      })).min(1).max(50),
    },
    async ({ episode_id, beds }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/ambient-bed`, { beds })),
  )
  server.tool(
    'recommend_trim_window',
    '裁剪窗口动作QC:对「声明时长<真实视频时长」的独立生成镜,按片内活动检测推荐 in/out 裁剪窗口——'
      + '供应商产片动作常在后半段,默认从 0 秒裁会截在半动作态(如抬手没打下去)。免费零扣费。'
      + '组模式镜不适用(组切分已内容感知,返回 applicable=false)。拿到推荐后用 trim_shot 应用。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) =>
      jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/trim/recommend`)),
  )
  server.tool(
    'scan_intra_shot_cuts',
    '★客户报「镜头切太快 / 一个镜头里画面跳来跳去」时先跑这个。免费零扣费。'
      + '一个分镜本应是**一个连续镜头**,但厂商可能在片内自行换机位硬切(望远镜特写→高空全景→人物中景),'
      + '这类切点在分镜表和 timeline 里都看不到——只能扫画面。'
      + '返回 shots_with_cuts(有镜内跳切的镜号)/total_cuts/engine_suspect/message；shots_with_terminal_cuts 单列疑似短促片尾切镜，detail.terminal_cut 给出位置和状态。'
      + '★判读:成片观感切点 = 镜与镜的接缝 + 这里报的镜内跳切;若本项占了大头,那不是剪辑节奏问题,'
      + '重新拆镜或改转场都没用。engine_suspect=true 表示本剧引擎是已知高发源(WAN),'
      + '实测 WAN 11/12 镜有镜内跳切、Seedance 1/6、H3 0/5,且提示词层拦不住(负向约束已在其中)——'
      + '先复核实际切点与叙事意图，再决定调整切分还是重新生成；不要因扫描告警直接重试收费生成。'
      + '★组视频切出来的段也扫(每段仍应是一个连续镜头):detail.mode=group_segment,切口两侧 0.35 秒内的切点是切分对位误差,单列 edge_cut_times_s、不计入 cuts;group_segments_scanned 列出哪几镜是组段。显式蒙太奇镜仍跳过。'
      + '★probe_failed 的镜看 probe_errors[{shot, code, detail}]:download_failed=取不到视频(链接失效/过期/网络)、scene_probe_failed=解码失败、duration_probe_failed=读不到视频流时长;'
      + '探测失败≠没有跳切,先按 detail 处理(多为瞬时,稍后重扫,免费),别据此判定画面没问题。'
      + 'Seedance 首尾帧模式也可能在单镜内自行硬切,一样会被扫出来。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/intra-shot-cuts`)),
  )
  server.tool(
    'scan_burned_subtitles',
    '★原声剧（视频自带人声）终拼前建议跑一次；客户报「成片里有两层字幕 / 画面里多出一行字」时先跑这个。'
      + '视频厂商有时会无视「不要字幕」的约束，把台词烧进画面——字小、通常只在说出那句台词的一两秒内出现，'
      + '而平台成片还会再叠一层字幕，于是变成双字幕。重新拼接去不掉它，只能 regenerate_shot_video 重出该镜。'
      + '每镜抽 12 帧、一次视觉审计，**按用量计费**（每镜一次小额 vision 调用）。'
      + '返回 flagged[{shot, texts, matches_dialogue, frames}] / clean / errors。'
      + 'matches_dialogue=true 表示读出来的字就是本镜台词，基本可确认是厂商字幕；招牌、书页、屏幕等画面里本来就有的字不算。'
      + 'dry_run=true 只报告不写回；否则结果写回，compose_episode 的终拼预检会以 vendor_burned_text 列出这些镜。',
    { episode_id: z.number().int().positive(), dry_run: z.boolean().optional() },
    async ({ episode_id, dry_run }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/video-text-scan`, { dry_run: dry_run === true })),
  )
  server.tool(
    'scan_wardrobe_consistency',
    '★客户报「同一个角色前后换了衣服 / 衣服颜色款式不对」时跑这个；终拼前也建议跑一次。' +
      '逐镜把采用的首帧和视频中段一帧，与本镜每个角色的设定图（没有则用定妆图）比对衣服的款式与颜色。' +
      '常见成因是远景小人物被出图模型画成了别的衣服——即使参考图和提示词都对。夜景/暖光的整体偏色不算不一致。' +
      '每镜一次视觉审计，**按用量计费**。返回 flagged[{shot, characters:[{name, differences}]}] / clean / errors。' +
      'dry_run=true 只报告不写回；否则写回，compose_episode 的终拼预检会以 wardrobe_mismatch 列出这些镜。' +
      '处置：重出该镜首帧（generate_shot_frame）再 regenerate_shot_video；重新拼接去不掉。',
    { episode_id: z.number().int().positive(), dry_run: z.boolean().optional() },
    async ({ episode_id, dry_run }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/wardrobe-scan`, { dry_run: dry_run === true })),
  )
  server.tool(
    'scan_voice_consistency',
    '★原声剧（视频自带人声）客户报「同一个角色前后嗓音不一样 / 声线漂了」时跑这个。免费（本地推理，不调厂商）。' +
      '对每个有台词的镜，听厂商生成的人声：台词念没念全，以及声音像不像该角色绑定的声线锚。' +
      '**异步**：立即返回，后台整集约 10 分钟；同一集同时只跑一条（重复调用返回 started=false）。' +
      '默认跳过已对当前视频扫过的镜，rescan=true 全部重扫。用 get_voice_consistency 查进度和逐镜结果。',
    { episode_id: z.number().int().positive(), rescan: z.boolean().optional() },
    async ({ episode_id, rescan }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/voice-identity-scan`, { rescan: rescan === true })),
  )
  server.tool(
    'get_voice_consistency',
    '查声线一致性扫描的进度与逐镜结果（scan_voice_consistency 启动的）。免费。' +
      'summary.voice_mismatch=声音不像该角色声线锚的镜号（重点看）；dialogue_issues=台词没念完/念错/多出说话声的镜；' +
      'not_scanned_or_stale=还没扫或视频换过需重扫。speaker_verdict=uncertain 表示人声太短判不了，不是问题。' +
      '声线不一致的镜：先用 get_pipeline_status 的 native_voice_anchor 确认角色已绑声线，再 regenerate_shot_video 重出；' +
      '要保住首尾帧（重出会丢构图）就走 quote_voice_unify → unify_voices，事后把人声转成声线锚的嗓音、不重生视频。' +
      '做过声线统一的镜带 voice_unify：similarity / coverage / loudness_db 都是 before→after；summary.voice_unified=已进成片的镜号。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/voice-identity-scan`)),
  )
  server.tool(
    'quote_voice_unify',
    '★原声剧（视频自带人声）「同一个角色前后嗓音不一样」、又不想为声线重出视频丢掉首尾帧构图时用。免费报价、只读。' +
      '列出本集每个有台词的镜要不要做「事后声线统一」及原因：to_process=出片时没送声线锚 / 送的是旧锚，一定处理；' +
      'conditional=出片时已送进当前锚，执行时先测声纹，对得上就跳过、不收费；skipped=不动（锁定镜、实拍、已有换轨产物、角色没有声线锚等，见 reason_text）。' +
      '多人镜按说话人分别判，只改需要处理的那个人的句子。按转换的人声秒数计费：estimated_points 是上界、typical_points 是通常花费，两个都告诉客户，客户同意后带 quote_id 调 unify_voices。' +
      '目标嗓音优先用 set_voice_unify_target 指定（挑一镜嗓音最对的当基准；不影响出片路线），没指定就用角色的 IP 声线锚。逐剧灰度，未开通回 403。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/voice-unify/quote`)),
  )
  server.tool(
    'set_voice_unify_target',
    '给角色指定「统一目标嗓音」：取自嗓音最对的那一镜，只给事后声线统一（quote_voice_unify → unify_voices）用。免费。' +
      '★与 set_character_voice / set_voice_anchor_from_shot 的区别：那两个设的是 IP 声线锚，原声剧出片时会送参考音频，首尾帧可能锁不住；' +
      '这个字段出片路由不读，设了它仍按「首尾帧锁画面、出完再统一声线」走。指定后，该角色每一镜都先测声纹，对得上就跳过、不收费；目标镜自己跳过。' +
      '这一镜必须已有视频、且只有该角色在说话（多人镜会把别人的嗓音一起当成目标，回 400）。清除用 clear_voice_unify_target。逐剧灰度，未开通回 403。',
    {
      character_id: z.number().int().positive(),
      storyboard_id: z.number().int().positive().describe('嗓音最对、且只有该角色说话的那一镜（同一部剧、已有视频）'),
    },
    async ({ character_id, storyboard_id }) =>
      jsonResult(await client.producePut(`/characters/${character_id}/voice-unify-target`, { storyboard_id })),
  )
  server.tool(
    'clear_voice_unify_target',
    '清除角色的「统一目标嗓音」（set_voice_unify_target 设的）。免费。清除后声线统一改用角色的 IP 声线锚；两者都没有就跳过该角色。',
    { character_id: z.number().int().positive() },
    async ({ character_id }) =>
      jsonResult(await client.produceDelete(`/characters/${character_id}/voice-unify-target`)),
  )
  server.tool(
    'unify_voices',
    '执行事后声线统一（必须先 quote_voice_unify，客户同意后带 quote_id）。只跑报价里的镜，后台串行（每镜约 1~2 分钟）。' +
      '每镜：分离人声 → 按台词与声纹定位该角色的句子 → 逐句转成声线锚的嗓音（每句时长只变 ≤0.05s，口型与画面不动、不重生视频）→ 回填，环境声与音效原样保留。' +
      '质检任一不过（转写覆盖率下降 / 时长差 >0.1s / 与锚的相似度没提升 / 响度差 >1dB）就保留原音轨并退回该镜费用。' +
      '用 get_voice_unify_status 看进度与每镜前后对比；status=applied 的镜用 compose_episode 重拼成片后生效（会按换轨后的音频重新对齐字幕）；别用 rerender_episode——换轨后它可能沿用旧时间轴仍播旧音频，即使换上了字幕也只能按字数估算、与新声音错位。',
    { episode_id: z.number().int().positive(), quote_id: z.string().min(1) },
    async ({ episode_id, quote_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/voice-unify`, { quote_id })),
  )
  server.tool(
    'get_voice_unify_status',
    '查声线统一的进度与逐镜结果（免费）。summary：applied=已统一（重拼成片后生效）/ kept_original=质检没过、保留原音轨、费用已退（reason 写了哪项没过）/ ' +
      'skipped=测下来声纹本来就对得上或找不到该角色的人声 / errors=失败（费用已退）/ superseded=处理期间镜头被重出、换版本或锁定，结果作废未写回（费用已退）。每镜带 similarity（before→after，与声线锚的相似度）、coverage、loudness_db、points；stale=视频或产物换过、结论过期。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/voice-unify/status`)),
  )
  server.tool(
    'preview_voice_unify',
    '对单镜试听声线统一效果（免费、不写回、不扣费）。异步：start=true 启动（约 1~2 分钟），之后不带 start 再调一次取结果；' +
      '结果里 productUrl 是处理后的视频（可直接听），checks 是四项质检结论。' +
      '默认用该角色的声线锚当目标嗓音；reference_storyboard_id=同一集里嗓音最对的那一镜时，改用那一镜的人声当目标（适合角色还没绑锚、先挑基准的情况，speaker 指定转哪个角色）。',
    {
      storyboard_id: z.number().int().positive(),
      start: z.boolean().optional().describe('true=启动试听；不传=查结果'),
      speaker: z.string().optional().describe('多人镜里要转哪个角色（配合 reference_storyboard_id）'),
      reference_storyboard_id: z.number().int().positive().optional().describe('拿这一镜的人声当目标嗓音（同一集、单人台词镜）'),
    },
    async ({ storyboard_id, start, speaker, reference_storyboard_id }) => jsonResult(start
      ? await client.producePost(`/storyboards/${storyboard_id}/voice-unify/preview`, {
        ...(speaker ? { speaker } : {}), ...(reference_storyboard_id ? { reference_storyboard_id } : {}),
      })
      : await client.produceGet(`/storyboards/${storyboard_id}/voice-unify/preview`)),
  )
  server.tool(
    'scan_dialogue_coverage',
    '★客户报「话没说完就切 / 台词只念了一半」时先跑这个。默认**免费零扣费**(只读已落库的转录审计结果)。'
      + '把该集每个原声镜的视频音轨与台词做词级比对,按族给出结论:'
      + 'truncated(念到一半就停) / off_script(念的大半不是台词:自说自话、重复上一镜、只有环境音) / '
      + 'extra_speech(台词念全了但还多念) / minor_gap(零星缺词,属转写误差,不必管) / ok。'
      + '★判读:三个可上报的族**处置方向不同**,别一律加长镜头——实测镜长够的镜里仍有 21% 没念全,'
      + '「太短」很少是真因(平台保存分镜时已按台词自动抬时长)。truncated/off_script 的正解都是'
      + ' regenerate_shot_video(厂商每次说多少是随机的,重掷常能拿到整句);同一剧反复 off_script 则换引擎。'
      + '★never_audited 是本报告最重要的一栏:那些镜从没被检测过,「没测过」不等于「没问题」。'
      + 'rescan=true 会对它们补跑 ASR 比对(耗算力、非瞬时,limit 控制单次上限),默认不跑。'
      + '★**按成片里实际播的那一段判**:每镜带 timeline_window_s(成片播源片哪一段,秒)与 speech_span_s(话从哪说到哪);'
      + '原片念全了、但入出点 / MV 锁时长把话切掉的镜也报 truncated,带 window_truncated=true 与 suggestions'
      + '(extend_out=用 trim_shot 把出点挪到 out_ms / move_in=提前入点 / extend_duration=镜长加到 durationSec / regenerate_or_split=源片本身不够长,按 needSec 重出或拆镜)——'
      + '这类**不用重出**,按建议调就行。说话区间要 rescan 时才测得到(裁剪过的镜会自动纳入补测)。'
      + '★minor_gap 里缺的若是**句尾一整段**(不是零星听岔),判 truncated,不再当转写误差。'
      + '★narration_overflow:旁白比视频长、句尾被截掉的镜(出视频时量出来的,不靠转写);处置看每条 hint。'
      + 'TTS 配音镜不在台词覆盖率范围内(TTS 必然念全,低覆盖率只会是转写误差),但旁白超片长照样列在 narration_overflow。'
      + '同一集若还伴随「切太快」,那是另一回事,跑 scan_intra_shot_cuts。',
    {
      episode_id: z.number().int().positive(),
      rescan: z.boolean().optional()
        .describe('对从未检测过的镜补跑转写比对(耗算力,非瞬时)。默认 false = 只读已有结果'),
      limit: z.number().int().positive().max(60).optional()
        .describe('rescan 单次补测镜数上限,默认 20、最大 60;被上限截掉的镜数在响应 rescan_skipped_by_limit 里明说'),
    },
    async ({ episode_id, rescan, limit }) => {
      const qs = new URLSearchParams()
      if (rescan) qs.set('rescan', '1')
      if (limit != null) qs.set('limit', String(limit))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return jsonResult(await client.produceGet(`/episodes/${episode_id}/dialogue-coverage${suffix}`))
    },
  )
  server.tool(
    'update_shot',
    '逐镜编辑:改单个分镜的文本内容(景别/动作/台词/画面描述/运镜等)、面部表情(expression_hint)、时长(duration)、成片变速(speed_factor)、镜间转场(transition_type / transition_duration_ms)、角色绑定(character_ids)、场景绑定(scene_id)、道具绑定(prop_ids)、画外音标记(character_presence)与服装绑定(active_wardrobe_id / appearance_wardrobes)。只传要改的字段、其余不动。★改镜(成功或被拒)都会作废覆盖本镜的未消费报价,生成时回 409 QUOTE_INVALIDATED——先改成功、回读核对,再报价。' +
      '★台词装不下时平台按语速律自动抬时长;**已出视频的镜不会被抬过视频真长**(否则成片结尾定格),超出部分在返回的说明里提示按需要的时长 regenerate_shot_video 或 split_shot。显式传的 duration 照给。' +
      '**免费**(纯文本写库)。★改 dialogue 会自动失效本镜已生成的 TTS 配音与字幕(需重出 tts);' +
      '改文本不会自动重出图/视频,如需让画面跟上文本改动,改完再 regen 对应镜。用 get_storyboards 查改后结果(每镜带 character_ids / character_bindings / scene_id / prop_ids / active_wardrobe_id / appearance_wardrobes);景别/机位/运镜/剪辑意图与提示词正文用 get_shot_prompts 逐镜回读。' +
      '★★【换衣服改这里,不是改文字】出图穿什么由**服装绑定**决定:单人镜用 active_wardrobe_id(整镜一件),' +
      '多人同框各穿各的用 appearance_wardrobes(逐角色)。把「穿某某衣服」写进 description/action 不会换衣服。' +
      '服装 id 用 list_wardrobe 查;改完不会自动重出图,要让画面跟上需重生本镜首帧再重生视频。' +
      '★★原声镜(厂商原生音频)改 dialogue 后,本镜视频会被标记「待重生」——因为台词是**烤进视频人声**的,' +
      '不重生就终拼,成片里念的仍是改动前的台词(典型现象:台词像是跑到了别的镜头上)。' +
      'compose_episode 会以 advisory `stale_video_after_edit` 列出这些镜;正确处置是先 regenerate_shot_video 再终拼。' +
      '★也可直接改本镜的四条提示词正文(image_prompt/video_prompt/first_frame_prompt/last_frame_prompt):' +
      '改前先用 get_shot_prompts 读现值,' +
      '别凭空覆盖——正文里的 @char:N / @scene:M 是出图时的补充参考标记,照原样保留即可。' +
      '★注入谁的定妆图由 character_ids 决定、背景由 scene_id 决定:删标记不会让已绑定的人从画面消失,' +
      '要让某人不出现就改 character_ids,他只有声音(画外音)就用 character_presence 标 voice_only;' +
      '反过来别给未绑定的角色写 @char 标记——会把他的图注入进来。' +
      '★★【出尾帧被拦下就是来改这里】出尾帧若报「此镜标为状态改变,但没有任何地方说明结束时是什么样子」' +
      '(TERMINAL_DESC_GATE),修法是把**结束时画面是什么样**写进本镜 last_frame_prompt,然后重新出尾帧。' +
      '别去重试出图——这类镜(action_motion_class=state_change 却没写终态)的尾帧历史成功率 9.4%,' +
      '有终态描述的是 40.2%;不补描述就重生,送厂商的提示词里根本没有终态段,画出来仍和首帧一样、' +
      '还是会被拒,而每次重生都照常扣费。get_shot_prompts 的 terminal_desc_missing=true 就是这个信号。' +
      '★★【构图契约不会跟着改】改 shot_type / character_ids / character_presence / description / action 后,或 image_prompt / first_frame_prompt 里的人数、景别、局部(手/脸)、空镜/道具这类构图词变了时(只改服装、质感、光线措辞不算),' +
      '本镜的构图契约(画面里可见几人、主体是人物还是手部等局部/道具、景别)不会自动重推,出图组织画面与帧审计判人数仍按旧契约来' +
      '(典型:改成局部特写、解绑全部角色,出图照样画人像)。回执带 frame_contract_advisory 就是这种情况:讲给客户,' +
      '客户同意后调 rederive_shot_contract(按 token 后付)重推,得出 updated 再报价出图;客户确认画面人数与主体都没变可以不推。' +
      '★改 action 前先用 get_shot_prompts 读现值(action),别凭空整段覆盖。',
    {
      storyboard_id: z.number().int().positive(),
      product_text_contract: z.object({version:z.literal(1),strategy:z.enum(['generate_with_review','original_media','postproduction']),targets:z.array(z.object({asset_kind:z.enum(['prop','product']),asset_id:z.number().int().positive(),reference_url:z.string().url(),region:z.object({x:z.number(),y:z.number(),width:z.number(),height:z.number()}),exact_text:z.string().min(1).max(256)})).min(1).max(4)}).nullable().optional().describe('明确保留的实物原字：资产 ID、原图、归一化区域、原文及处理方式；生成不保证逐字正确，必须人工核对。null 清除声明，不回填历史。'),
      continuity_intent: z.enum(['continuous_action','shot_change','insert_detail','jump_cut']).optional().describe('本镜相对上镜的剪辑意图,决定跨镜帧链与续拍怎么接:' +
        'continuous_action=同一动作往下走——帧链接续(本镜首帧接上镜尾帧);同场景、同景别、同一组角色且不是正反打时,平台开了续拍的剧会改走续拍' +
        '(拿上一镜视频当参考往下延长,不送本镜首尾帧);' +
        'shot_change=换景别/换机位(含正反打、过肩反打)——帧链按上镜尾帧重取景出本镜首帧,★不走续拍,本镜照常按自己的首尾帧出视频;' +
        'insert_detail=插入细节镜——断开帧链、不续拍,本镜独立出;' +
        'jump_cut=有意跳切——断开帧链、不续拍,本镜独立出。' +
        '★正反打/过肩反打(越过A肩头拍B → 越过B肩头拍A)标 shot_change,别标 continuous_action。剧级 frame_chain_mode=off 时帧链一律不接,续拍规则不变。' +
        '改变后旧双边审核失效;不自动生成或补审,已出的帧/视频不会自动重出。'),
      character_ids: z.array(z.number().int().positive()).optional()
        .describe('本镜出场角色 ID 列表(★全量覆盖式,非增量,漏传的角色会被解绑)。决定出图时注入哪些角色的定妆图/设定图——非人角色(动物/生物)也必须绑定,否则形象会漂移。id 必须来自当前集已关联角色'),
      scene_id: z.number().int().positive().nullable().optional()
        .describe('本镜场景绑定(场景 id,get_scenes 查);null = 清空。决定出图时注入哪张场景图当背景锚——没绑场景的镜没有背景锚,同一场各镜背景会漂。' +
          'review_assets 报 binding_scene_missing / binding_scene_dangling 时就在这里补:先 get_asset_binding_repair_plan 拿提案,客户确认后把 proposed_scene_id 传进来。' +
          '必须是本剧未删除的场景,否则 400 且本请求一个字段都不写。提示词里的 @scene:旧id 标记会随改绑自动改成新 id。' +
          '★改完不会自动重出:已有首帧/尾帧/视频的背景仍是旧的,回执带 scene_id_note 时按它走(先 review_storyboards 复审,再重出本镜首帧与视频,都先报价)'),
      prop_ids: z.array(z.number().int().positive()).max(8).optional()
        .describe('本镜绑定的道具 ID 列表(★全量覆盖式,非增量,漏传的道具会被解绑;[] = 清空)。决定出图时注入哪些道具的道具图——' +
          '导入后发现某镜漏绑道具就用这里补,不用整集重导。先用 get_storyboards 读本镜现值 prop_ids、在它基础上增删再整体传回;道具 ID 用 get_props 查。' +
          '每个 id 必须是本剧未删除的道具,每镜最多 8 个,否则 400 且本请求一个字段都不写。' +
          '★改完不会自动重出:已有首帧/尾帧/视频里没有新道具,回执带 prop_ids_note 时按它走(先 review_storyboards 复审,再重出本镜首帧,首帧换了视频会标过期再重生视频,都先报价)'),
      character_presence: z.array(z.object({
        character_id: z.number().int().positive(),
        presence: z.enum(['on_screen', 'voice_only']),
      })).optional()
        .describe('画外音标记:[{character_id, presence}]。voice_only = 这一镜他只有声音、人不在画面(画外音/门外说话/电话那头)——' +
          '出图时他的定妆图、人脸锁、站位、主体脸锚全部跳过,台词与配音不受影响;on_screen = 恢复在画面。' +
          '角色必须在本镜绑定里(可与 character_ids 同一请求,先改绑再标)。只列要改的角色,没列的不动(空数组 = 不改任何标记)。' +
          '★完全没出现在画面、台词也不是他说的 → 直接从 character_ids 去掉,不用标 voice_only'),
      active_wardrobe_id: z.number().int().positive().nullable().optional()
        .describe('整镜服装绑定(服装资产 id,list_wardrobe 查,必须是本剧的);null = 清空(回到按角色自动匹配)。' +
          '单人镜换衣服用它;直接覆盖现值。多人同框它只装得下一件(会被当成那件服装所属角色的),各穿各的用 appearance_wardrobes'),
      appearance_wardrobes: z.array(z.object({
        character_id: z.number().int().positive(),
        wardrobe_id: z.number().int().positive().nullable(),
      })).min(1).optional()
        .describe('逐角色服装绑定:[{character_id, wardrobe_id}],wardrobe_id=null 清空该角色的服装锚。' +
          '**显式覆盖**已有选择(apply_wardrobe_appearances 只补空位、改不回改错的,改错了用这里)。只列要改的角色,没列的不动。' +
          '角色必须在本镜绑定里(可与 character_ids 同一请求);服装必须是本剧里**该角色自己的**(别集专属的不行),否则 400 且本请求一个字段都不写。' +
          '同一角色在本镜出现两次(同源分身)不猜,400。★本镜的整镜绑定 active_wardrobe_id 若是你点名角色的另一件,出图时它优先、会遮住逐角色服装 ⇒ 409 WARDROBE_SHADOWED_BY_ACTIVE,同一请求加 active_wardrobe_id:null 即可。' +
          '出场数据是旧格式时 409 APPEARANCES_NONCANONICAL(一字不写),单人镜改用 active_wardrobe_id。回执带 appearance_wardrobes(现值)与 appearance_wardrobes_effective:' +
          'false = 已落库但本剧尚未开启逐角色服装读取(灰度),出图暂不按它选——单人镜请改用 active_wardrobe_id'),
      title: z.string().optional().describe('镜头标题'),
      description: z.string().optional().describe('画面描述(现值用 get_shot_prompts 读)。★用光不要写进这里——写 lighting'),
      lighting: z.string().optional().describe('本镜用光(如「逆光」「左侧窗光、脸一半在暗处」)。★用光写这里,不要写进画面描述(description)或提示词:' +
        '那几个字段写光影词会被 review_storyboards 判 forbidden_term 拦下,这一条不在禁区词扫描范围。出视频时作为 [Lighting] 段送达,出图按它匹配场景光照变体。' +
        '全量覆盖现值,现值用 get_shot_prompts 读;改完不会自动重出图/视频'),
      sound_effect: z.string().nullable().optional().describe('本镜音效(如「木门吱呀」「远处犬吠」;全量覆盖现值,null 清空)。出视频时作为 [Audio] 段送给视频引擎,' +
        'review_storyboards 的禁区词也扫这一条(hits 里 field=sound_effect 时就在这里改)。现值用 get_shot_prompts 读;改完不会自动重出视频,要让声音跟上需重生本镜视频(先报价)'),
      shot_type: z.string().optional().describe('景别(如 特写/中景/全景/远景)'),
      angle: z.string().optional().describe('机位角度'),
      camera_movement: z.string().optional().describe('运镜(推/拉/摇/移/跟/固定)'),
      action: z.string().optional().describe('动作描述(全量覆盖现值;★先用 get_shot_prompts 读现值 action 再改,别整段盲覆盖——里面残留已解绑角色的名字会让审查报 binding_character_mentioned_unbound、重推构图契约时也会被读进去)'),
      dialogue: z.string().optional().describe('台词(★改后自动失效本镜 TTS/字幕,需重出配音)'),
      location: z.string().optional().describe('地点'),
      time: z.string().optional().describe('时间/时段'),
      atmosphere: z.string().optional().describe('氛围'),
      director_note: z.string().optional().describe('导演注释'),
      shot_intent: z.string().optional().describe('这镜为什么存在(叙事意图)'),
      duration: z.number().positive().optional().describe('本镜时长(秒,可带小数如 2.5)。上限=本剧视频引擎的单镜上限,超出直接拒并告知上限(更长内容用 split_shot 拆镜)。有台词时平台按语速律只抬不降,抬了会在回执 speech_duration_note 里说。★改时长不会自动重出视频:已有视频仍是旧长度,要厂商按新时长出就 regenerate_shot_video(报价按新时长算)。★别拿加长治「动作太慢」——同样的动作摊到更长时间里只会更慢,见 qa_tools「动作太慢」。★改短后若本镜动作起止姿态里的秒数时间轴超出新时长,回执带 pose_timeline_advisory:那段时间轴出视频时已自动不送,把新分秒动作写进 video_prompt'),
      speed_factor: z.number().positive().nullable().optional().describe('成片变速:<1 慢镜、>1 快放、null 清除(0.5–2.0,越界被钳到范围内)。只在终拼/剪映导出时变速播放(画面 setpts + 声音 atempo,音高不变),**不重出视频、不扣费**,但会改变本镜在成片里占的时长。适合做慢镜/升格氛围;治不了「动作没演出来」——那是视频内容本身,要改 video_prompt 重出;也治不了一镜塞太多动作(action_overload)——那要拆镜重出。有台词的镜慎用(人声也跟着变快变慢)'),
      transition_type: z.enum(['cut', 'fade', 'wipe_left', 'flash_white', 'flash_black', 'zoom_punch', 'whip_pan', 'glass_shatter', 'invert_flash']).nullable().optional().describe('进入本镜的镜间转场(与上一镜的接缝):cut 硬切 / fade 交叉溶解 / flash_white 闪白 / flash_black 闪黑 / wipe_left 擦切 / zoom_punch / whip_pan 甩镜 等;null = 回到剧级默认(同场景默认硬切)。只在终拼生效,**不重出视频、不扣费**;改完调 compose_episode 重新终拼才生效(rerender_episode 沿用已存时间轴,带不上新转场)。叠化会吃掉前镜尾巴同等时长,有对白的接缝用短时长'),
      transition_duration_ms: z.number().int().min(0).max(2000).nullable().optional().describe('转场时长(毫秒,0–2000)。经验:换场叠化 500、同场 300;闪白/闪黑 130 左右;null = 用剧级默认时长'),
      video_engine: z.enum(VIDEO_ENGINES).nullable().optional().describe('本镜视频引擎(**存为镜头设置**,之后这一镜的单镜出视频 / 整集批量 / 重生都按它;null 清除=跟随剧 video_engine)。' +
        '与整剧的区别:只改这一镜。设了引擎的镜**不进场景组**(组的规划按剧引擎做),会单独出,失去与相邻镜一次成片的连贯性——别为个别镜随手设。' +
        '须支持本剧分辨率(seedance-2.5 只有 480p/720p;hailuo-3 只有 720p/1080p)且容得下本镜时长(seedance-2.5/wan3.0 30s,hailuo-3 15s),否则 400。' +
        '只想这一次换引擎、不留设置:用 quote_regenerate_shot_video 的 model 或 quote_videos 的 shot_engines(显式参数优先于镜头设置)。get_storyboards 回读 video_engine。'),
      image_prompt: z.string().optional().describe('首帧画面提示词**正文**(全量覆盖本镜现值)。★先 get_shot_prompts 读现值再改;★原样保留其中的 @char:N / @scene:M 补充参考标记(注入谁由 character_ids / scene_id 决定,删标记不会让已绑定的人消失)。出图时平台会在正文之上再拼身份锚与一致性约束,不必你写。★写法坑:别写「no X / without X / 不要 X / 没有 X」这类否定式约束——图像模型把名词当正向线索,反而把 X 画出来;要正向写出那块画面该有什么(材质/形状/颜色/远近)。保存响应带 image_prompt_negation_advisory 即命中,按其 note 改写'),
      video_prompt: z.string().optional().describe('视频(动态/运镜/表演)提示词**正文**(全量覆盖本镜现值)。★同 image_prompt:先读现值、保留 @char/@scene 标记'),
      first_frame_prompt: z.string().optional().describe('本镜**开始时**画面是什么样(首帧目标状态正文,全量覆盖现值)。送达提示词里作为 [START FRAME] 段排在最前,优先级高于 image_prompt——所以 image_prompt 改了不生效时,往往是这条在压着它。★同 image_prompt:先 get_shot_prompts 读现值、原样保留 @char/@scene 标记'),
      last_frame_prompt: z.string().optional().describe('本镜**结束时**画面是什么样(尾帧目标状态正文,全量覆盖现值)。送达提示词里作为 [END FRAME] 段。★★出尾帧被 TERMINAL_DESC_GATE 拦下时就是补这一条:写清结束时的状态(什么变了/变成什么样),再重新出尾帧。不补而直接重试必然重复被拒且照常扣费。get_shot_prompts 的 terminal_desc_missing=true 即本镜需要它'),
      shot_constraints: z.array(z.string().max(200)).max(12).nullable().optional().describe('本镜**拍摄约束**(每条一句,≤12 条,每条 ≤200 字;**全量覆盖**现值,null 或 [] 清空)。' +
        '来源通常是剧本 [VFX:] 标注,拆镜时落进本镜。出图时作为 [SHOT CONSTRAINTS](必须做到)/ [DO NOT GENERATE](含「后期合成 / 不交生成 / 不入画」等措辞的那几条,不要画)段送达,且位于不可裁剪段。' +
        '★写「X 不在画面内 / 不入画」的条目,接缝审核也读(按剧灰度):接上一镜尾帧时 X 在本镜首帧消失不再判不连续——没写进来的东西消失照样会被拒。' +
        '★改了画面正文而这里还留着旧要求,送达提示词会和新正文打架:先 get_shot_prompts 读 shot_constraints 现值再改。改完不会自动重出图。'),
      negative_action: z.string().max(240).nullable().optional().describe('本镜**禁止项**(≤240 字,分号或换行分隔多条,如「不要看向镜头；不要出现某道具」;**全量覆盖**现值,null 或空串清空)。' +
        '出图出视频作为 [DO NOT IN THIS SHOT] 段送达。其中「不要出现 X」这类缺席声明接缝审核也读(同 shot_constraints)。' +
        '★改 action 时平台可能按灰度自动清空它(回执 derived_fields_reset 会说),同一请求一起写就不会被清。现值用 get_shot_prompts 读。改完不会自动重出图/视频'),
      era_crossover: z.union([z.string().max(200), z.boolean()]).nullable().optional().describe('**有意跨时代镜登记**(≤200 字说明,或 true;null / false / 空串 = 取消登记)。' +
        '剧情有意让另一时代的角色出现在这镜(穿越 / 传承 / 回忆同框),而剧级时代设定是一档时,这镜每次出图都会被 era_identity_ref_blocked 拦、allow_era_ref_conflict 只管那一次。' +
        '登记一次,这镜**之后所有出图**都按已同意处理:角色定妆参考保留不剔、不再拦;成图后帧审计的时代维照审照记但不因时代冲突拒(别的缺陷照拒)。没登记的镜照旧拦。' +
        '★这等于长期放行该镜的时代冲突' + ALWAYS_ASK('登记 era_crossover ') + ':先把哪几镜、为什么跨时代说给客户,客户同意后才写。造型真不对就改定妆图,整剧时代设定错了就 set_era_contract。现值用 get_shot_prompts 读(era_crossover:{reason, at} 或 null)'),
      injection_opt_out: z.array(z.enum(['scene_state', 'color_script'])).nullable().optional().describe('逐镜**关掉平台自动注入块**(全量覆盖;[] 或 null 恢复)。' +
        'scene_state = 世界状态账本的 [SCENE-STATE](实体在本镜时点的状态,如道具挂在谁身上),color_script = 色彩脚本的调色文字。' +
        '这两块是平台在出图/出视频时自动拼进去的,改分镜正文改不到;get_shot_prompts 的 platform_injections 能看到本镜正在送哪些内容、来自哪条事件/哪条脚本。' +
        '★什么时候用:注入的内容和本镜画面打架(空景被注入人物状态、别的场景的配色进了本镜),反复出图都画出正文里没有的东西。' +
        '状态本身错了优先改账本(delete_world_state_event / add_world_state_event),只是本镜不想要才用这个开关。改完不会自动重出图,要让画面跟上需重生本镜'),
      expression_hint: z.string().max(120).nullable().optional().describe('本镜角色的**面部表情/神态**(≤120 字,一句具体的面部描述,如「眼眶泛红、强忍泪水、嘴角紧抿」)。' +
        '填了就**压过**平台按台词/氛围的反推——反推只有 7 种预设情绪、且台词里没有情绪词时什么都不加,剧本神态写在动作或旁白里的镜常常因此画成平静脸。' +
        '它总会压过平台反推并送进**出图**提示词;但「作为独立表情块送达、不被身份锁当成五官描述作废」与「送进视频提示词、整段保持首帧表情」两项**目前按剧灰度开放**' +
        '(未开放的剧,视频提示词里不会出现它,视频只能沿用首帧上的表情),' +
        '未开放的剧里写了也可能画不出来——花钱重生前先出一张首帧看效果,别向客户承诺一定生效。' +
        '★写正向的面部状态,别写「不要笑/不要哭」这类否定式(模型会把名词当正向线索)。★改完不会自动重出,要让画面跟上需重生本镜首帧再重生视频。' +
        '★超 120 字直接拒(不悄悄截断);null 或空串 = 清空,回到平台反推。现值用 get_shot_prompts 读'),
      same_setup_as_shot: z.number().int().positive().nullable().optional().describe('**同机位登记**:本镜与同集镜号 N 是**同一台机位、同一构图**(主机位反复回到 / 首尾呼应 / 同一角度的穿越转场),只是时刻、光线、人物或服装按本镜描述变。' +
        '登记后:单镜重出本镜首帧时以镜 N 的首帧(或其场景空景图)作构图锚,照搬机位 / 取景 / 建筑与固定景物的位置大小;chain_frames 会把它列为一道首尾呼应 reframe(按一张图计价,dry_run 里看得到);' +
        'review_frames 会核对本镜首帧与镜 N 首帧构图是否一致(same_setup_advisory),也不再把这两镜报成「景别不同却画面雷同」。' +
        '★只登记构图 / 机位,不锁人脸与服装:同一人换装的穿越镜,人脸仍靠角色定妆图(同一人不同造型用 derive_character_portrait 从同一张脸派生)。' +
        '★只在作者明确要求「同一机位 / 构图一致」时登记,改完不会自动重出,要让画面跟上需重生本镜首帧(先报价)。null = 取消登记。现值用 get_shot_prompts 读(same_setup_as_shot)'),
    },
    async ({ storyboard_id, ...fields }) => {
      const payload = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
      return jsonResult(await client.producePut(`/storyboards/${storyboard_id}`, payload))
    },
  )
  server.tool(
    'rederive_shot_contract',
    '按本镜**当前**的正文与角色绑定,让平台重新推导构图契约(画面里可见几人、主体是人物还是局部/道具、景别)。' +
      '契约本体不对外、改不了(get_shot_prompts 的 frame_contract 只给人数 / 主体类型 / 是否可能过期这几个结论);本工具只回结论 outcome:updated(已改并生效)/ unchanged(推出来和原来一样)/ ' +
      'rejected(推出来自相矛盾,未采用,原契约保留)/ no_candidate(没拿到可用结果,原契约保留)/ ' +
      'stale(推导期间本镜又被改过,结果未写入,改完再调一次),附 note 说下一步。点数不足回 402。' +
      '★什么时候用:出图/预检/审核反复说人数不对、局部镜(手部/道具特写)被当成完整人物出图或审核,' +
      '而你已经改过正文或绑定——补全器只填空、不覆盖已有契约,不调本工具改动不会进契约。' +
      'update_shot 回执带 frame_contract_advisory、get_shot_prompts 的 frame_contract.stale=true、review_storyboards 报 frame_contract_stale / frame_contract_binding_conflict、' +
      '出帧报价带 frame_contract_advisory,都是该调本工具的信号;得出 updated 或 unchanged 后「可能过期」标记清除(rejected / stale / no_candidate 保留)。' +
      '★正确顺序:先 update_shot 把画面写对(谁在画面里、谁只出声音用 character_presence 标 voice_only、' +
      '不该出现的人从 character_ids 解绑),再调本工具;不改正文直接调多半回 unchanged。' +
      '★一次文本 AI 调用,按 token 后付(与 autofill_storyboards 同链路),调用前告知客户。' +
      '★只改契约这一个字段,不碰台词/提示词/其它专业字段;已出的首尾帧不会自动重出,要让画面跟上需对本镜重新出帧(先报价)。' +
      '★updated 时本镜在用首尾帧的帧审计会按新契约在后台免费重审(回执 frame_reaudit 列出重审了哪几张,不出图不扣点),之后 review_frames 的人数判断按新契约。' +
      '★updated 会作废本镜及同集未消费的出帧/出视频报价,之后要重新报价。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/rederive-contract`, {})),
  )
  server.tool(
    'get_shot_prompts',
    '读某一镜的四条提示词**正文**(image_prompt=首帧画面 / video_prompt=动态表演 / ' +
      'first_frame_prompt=开始时什么样 / last_frame_prompt=结束时什么样),供直接微调后用 update_shot 写回。免费。' +
      '★回执里的 terminal_desc_missing=true 表示本镜标为「状态改变」却三处都没说终态——' +
      '出尾帧会被前置闸拦下,修法是把结束状态写进 last_frame_prompt(别重试出图,重试必然重复被拒且照常扣费)。' +
      '★pose_timeline_stale 非 null = 本镜动作起止姿态里的秒数时间轴超出了当前时长(多见于改短 duration 后),出视频时那一端已自动不送;新时间轴写进 video_prompt。' +
      '★同时回 description(画面描述)、lighting(本镜用光)与 sound_effect(本镜音效)现值——review_storyboards 的禁区词命中常在 description / sound_effect,改前先在这里读;用光写 lighting。' +
      '★同时回 shot_type(景别)/ angle(机位)/ camera_movement(运镜)/ continuity_intent(剪辑意图)现值——update_shot 改完这几项就在这里回读核对(整集 get_storyboards 不含它们);null=未设。' +
      '★同时回 action(动作,update_shot 可改,改前先在这里读)与 action_in / action_out(动作起止姿态,只读)现值。' +
      '★同时回 shot_constraints(拍摄约束,逐条原文数组,null=无)与 negative_action(禁止项,null=无)现值——出图送 [SHOT CONSTRAINTS] / [DO NOT GENERATE] / [DO NOT IN THIS SHOT] 就来自这两条;改了正文后它们仍是旧要求时用 update_shot 改或清空。' +
      '★同时回 platform_injections{scene_state, color_script}:出图时平台自动拼进 prompt、改正文改不到的两块的**现值与来源**——' +
      'scene_state.items 每条给实体、状态、来自第几镜的哪条账本事件(event_id),suppressed 是因本镜无人 / 状态来自别的场景而没注入的;' +
      'color_script 给脚本 id / 名称 / 怎么匹配上的(matched_by:shot-range 镜号范围 / tag 标签 / scene-dominant 同场景兜底 / episode-dominant 本集兜底)与实际送出的文字。' +
      '画面里反复出现正文没写的人或物、色调不对时先看这里;不想要用 update_shot 的 injection_opt_out 逐镜关掉(现值在 injection_opt_out)。' +
      '★同时回 frame_contract{on_screen_count, subject_kind, stale, stale_fields?, binding_conflict?, note?}:本镜构图契约的**结论**——' +
      '出图组织画面、帧审计判人数都按它(契约本体不对外)。stale=true = 契约生成后改过景别 / 绑定 / 画面描述等、可能已过期;' +
      'binding_conflict=true = 绑定的角色全部只出声音而契约仍要画人;两种都按 note 建议客户调 rederive_shot_contract(按 token 后付)。' +
      '★同时回 expression_hint(本镜作者指定的面部表情,null=未指定、由平台按台词反推),改它用 update_shot。' +
      'expression_inferred 是拆镜 AI 在剧本没写神态时按本镜内容推断的表情(只读;null=没推断,或本镜台词/动作/氛围/描述/强度改过、推断已过期不再使用);它优先级低于 expression_hint——' +
      '推断不合意就用 update_shot 写 expression_hint 覆盖它。' +
      '★逐镜按需:改哪镜读哪镜(整集列表 get_storyboards 不含提示词)。' +
      '★返回的 asset_tokens 是正文里的补充参考标记(@char:N / @scene:M),改写时原样保留即可:' +
      '本镜注入谁的定妆图由绑定决定(get_storyboards 的 character_ids / scene_id),删标记不会让已绑定的人消失;' +
      '带 #变体 的标记是那张变体图的唯一来源;给未绑定的角色写标记会把他的图注入进来。' +
      '★这是分镜表里的正文层;出图/出视频时平台还会在其上拼身份锚、一致性约束与参考图指令(不在此处,也无需你写)。' +
      '改完提示词不会自动重出图/视频,要让画面跟上得再 regen 对应镜。' +
      '★first_frame_prompt 是真实字段(空就是 null,不会回退成 image_prompt);first_frame_basis 说首帧正文以哪条为准:first_frame_prompt=它作为 [START FRAME] 段排在 image_prompt 之前、压过它,image_prompt=首帧只按 image_prompt 出。review 层 agent_qc 素材的 shot_spec 同一口径。' +
      '★continuity_intent_source=剪辑意图的来源(author 作者声明 / inferred 系统推断 / system 运行时写入 / null 旧数据未知)。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/prompts`)),
  )
  server.tool(
    'rerender_episode',
    '按当前 timeline 重拼成片(改完镜/裁剪后用)。**免费**(纯 ffmpeg+COS),后台异步。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/re-render`)),
  )
  server.tool(
    'replace_shot_dialogue',
    '换某镜对白音色/声线(转写+克隆重配)。**同步调用**,约 1 分钟返回产物,按用量后付不欠费。要求本镜有原声视频+角色声线定妆音。' +
      '★它也是「这一镜台词没念完/念了别的」最经济的修法:用克隆音重配整句并静音原声段,' +
      '**不重新生成视频**——按 TTS 档(千字符)计费,比 regenerate_shot_video(按秒计费,720p 每秒上百点)低几个数量级。' +
      '代价:画面口型是按原音演的,换音后可能对不上;口型看不清的镜(背身/远景/画外)几乎无损,大特写慎用。' +
      '★产物自动写回该镜(返回 persisted:true),但写回 ≠ 进成片:' +
      '以 get_dialogue_repair_status 的 productEffective 为准——true 就 compose_episode 重拼(会按换轨后的音频重新对齐字幕);别用 rerender_episode——换轨后它可能沿用旧时间轴仍播旧音频,即使换上了字幕也只能按字数估算、与新声音错位;' +
      'false 时按 pendingCompose 先补合成再重拼,否则成片仍是旧音频。' +
      '★该镜已有对口型产物时,成片优先用对口型版,换轨不会生效。整集批量用 repair_episode_dialogue。' +
      '\n★写回前会对产物复核(与 scan_dialogue_coverage 同一判据):换完仍断音(truncated)、重复念/多念(extra_speech)、' +
      '念的不是台词(off_script)→ **不写回**、本次费用自动退回,返回错误说明哪一类——这类镜换音修不好,改用 regenerate_shot_video。' +
      '成功时返回 verify:verified=false 表示没判出来(转写失败/台词太短),照常写回但没复核过,自己听一下。' +
      '\n★重配或静音后想回到厂商原声:restore_original_audio(免费,原片从不被改写)。',
    { storyboard_id: z.number().int().positive(), mute_only: z.boolean().optional().describe('只静音、不重配(不扣费):把视频原声里的人声段静掉。用于厂商在**没有台词的镜里自己念出声**的情况。★原声剧上本镜的旁白也在原声里,会一起被静掉——要换旁白用 revoice_narration,别用它') },
    async ({ storyboard_id, mute_only }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/dialogue-replace`, mute_only ? { mode: 'mute' } : {})),
  )
  server.tool(
    'revoice_narration',
    '换某镜**旁白/画外音**的声音(或改过旁白文字后重配)。**不重新生成视频**:保留画面与出镜台词,只把旁白那几段静掉、' +
      '按当前旁白声音重新合成并混回,再复核。同步调用,按 TTS 档(千字符)计费。' +
      '★先改好再调:想换声音先 set_narrator_voice 设本剧旁白(没有合适的声音就 design_voice 造一个),想改文字先 update_shot 改 dialogue 里的旁白行。' +
      '★纯旁白镜(本镜只有旁白)直接可用;**混合镜**(既有出镜台词又有旁白)要求分句数与视频里的语音段数一致,' +
      '对不上就报错不猜(猜错会把出镜台词一起静掉)——这时只能 regenerate_shot_video。' +
      '★台词栏没有旁白行会直接报错;厂商在无台词镜里乱念,用 replace_shot_dialogue 的 mute_only。' +
      '★放置:新旁白按自然语速放进可用空间(纯旁白镜到片尾、混合镜到下一段出镜台词前),放得下就原速,放不下才整体加速;' +
      '纯旁白单说话人整段一起换、只调一次速,不再逐句贴旧声音的时长(那样同一句会一快一慢)。返回的 segments[].atempo 就是实际变速。' +
      '★写回后成片会直接用它(不需要额外开关),compose_episode 重拼即可(会按换轨后的音频重新对齐字幕);别用 rerender_episode——换轨后它可能沿用旧时间轴仍播旧音频,即使换上了字幕也只能按字数估算、与新声音错位;复核不通过不写回,旁白合成费不退。' +
      '★换完后 get_storyboards 的 **effective_video_url** 是成片实际用的这版;video_url 仍是原片(旧声音),预览/自查别拿 video_url 听。' +
      '★换完不满意随时 restore_original_audio 还原回厂商原声(免费)。' +
      '★**原片里本来没有旁白(空镜、风景镜、纪录片讲解)要加画外音,别用本工具**(它只能替换片子里已有的人声,无人声镜会零词失败),' +
      '也别往 dialogue 里写旁白行(原声镜会被判视频待重生):用 set_shot_voiceover。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/dialogue-replace`, { mode: 'narration' })),
  )
  server.tool(
    'set_shot_voiceover',
    '给某一镜挂**画外音旁白**(宣传片 / 纪录片讲解、片头片尾解说、空镜上的说明)：按镜内时间点合成一段 TTS 旁白,终拼时混入并烧字幕。' +
      '写入免费;**不影响视频、不用重出视频**(旁白不进视频提示词,加 / 改 / 删都不会把视频标成待重生),任何镜都能挂,包括原片完全没人声的镜。' +
      '\n★什么时候用它、什么时候用别的:' +
      '\n  · 原片里没有旁白、要新加讲解 → **本工具**;' +
      '\n  · 原片里已经有人在念旁白、只想换声音 / 改词 → revoice_narration;' +
      '\n  · 画面里的人物要开口说话(要对口型)→ update_shot 改 dialogue 后重出视频;' +
      '\n  · 只要屏幕上出字、不要声音 → set_shot_name_card(position=subtitle)/ set_shot_verse_cards。' +
      '\n★一镜一段:text 不超过 200 字;start_ms = 从本镜开头算几毫秒后开口(默认 0)。长讲解按画面拆到相邻几镜各挂一段,' +
      '回执的 fits_in_shot=false 表示按正常语速从 start_ms 起念不完、尾巴会被截掉——拆到下一镜、调快 speed(0.5~2)或提前 start_ms。' +
      '\n★声音:不传 voice_id 用本剧旁白音色(get_narrator_voice 看是哪个,set_narrator_voice 换;没合适的先 design_voice 造一个),' +
      '要用音色库 / 克隆音色(lib:N)就先 set_narrator_voice 设成旁白音色——voice_id 只收厂商预置音色 id,传 lib:N 会被拒。想先听效果用 speak_with_voice 试听同一段文字。' +
      '\n★混音:原声镜 / 原声剧的旁白预混进本镜片子(现场声压到约 35% 垫在下面,别的镜不受影响),配乐在旁白处自动避让;回执 mix_route 告诉你走哪条。' +
      '同一镜既有出镜台词又挂旁白会两人声叠在一起——旁白挂到相邻没人说话的镜上。' +
      '\n★计费:写入免费;下次 compose_episode 时按字合成(回执 tts_estimated_points 是这段的预估点数),同一段文字 + 音色再拼不重复扣。' +
      '\n★生效:必须重新 compose_episode(rerender_episode 沿用旧时间轴,带不上)。text 传 null 或空串 = 清除本镜旁白。',
    {
      storyboard_id: z.number().int().positive(),
      text: z.string().max(200).nullable().describe('旁白文字(≤200 字);null / 空串 = 清除本镜旁白'),
      start_ms: z.number().int().min(0).optional().describe('从本镜开头算,几毫秒后开口(默认 0;不能超过镜长)'),
      voice_id: z.string().max(80).optional().describe('只给这一镜用的厂商预置音色 id(不收 lib:N,库音色先 set_narrator_voice);不传 = 本剧旁白音色'),
      speed: z.number().min(0.5).max(2).optional().describe('语速倍率,1 = 正常;旁白常用 0.9~1'),
      emotion: z.string().max(24).optional().describe('情绪档位(可选,如 neutral / sad / happy)'),
      fade_in_ms: z.number().int().min(0).max(5000).optional().describe('淡入毫秒(可选)'),
      fade_out_ms: z.number().int().min(0).max(5000).optional().describe('淡出毫秒(可选)'),
    },
    async ({ storyboard_id, ...body }) =>
      jsonResult(await client.producePut(`/storyboards/${storyboard_id}/voiceover`, body)),
  )
  server.tool(
    'get_shot_voiceover',
    '读某一镜挂的画外音旁白(免费):文字、起播点、实际用的音色(voice_source=narrator 即本剧旁白音色)、' +
      '预计念多久与是否装得下本镜(fits_in_shot)、混音去向(mix_route)、预估合成点数。没挂旁白时 voiceover=null。' +
      '改之前先读一遍——set_shot_voiceover 是整段覆盖。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) =>
      jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/voiceover`)),
  )
  server.tool(
    'restore_original_audio',
    '还原某镜的**厂商原声**(免费、可逆、不重生视频):撤掉 revoice_narration 旁白换轨 / replace_shot_dialogue 对白重配或 mute_only 静音 / ' +
      'repair_episode_dialogue / unify_voices 写下的换轨产物,本镜回到原片(video_url)自带的原始音轨。换轨从不改写原片,所以随时可还原。' +
      '返回 status:restored=已还原;noop=本镜本来就没换轨/静音,无需操作;' +
      '错误 original_audio_unavailable=原片视频为空或文件已不存在、拿不到原声(换轨产物保留不动,要原声只能 regenerate_shot_video);' +
      'original_audio_unverified(503)=暂时确认不了原片还能不能访问,本次没还原、库没动,稍后重试;' +
      'restore_conflict=还原时本镜正被另一次换轨写入,确认没有在跑的换轨后重试。' +
      '★lip_sync_still_active=true 表示本镜还有对口型产物,成片仍优先用对口型版。' +
      '★还原后用 compose_episode 重拼成片才生效(免费,会按原声重新对齐字幕);别用 rerender_episode——声音会回来,但本镜字幕只能按字数估算、和原声错位。之后 get_storyboards 的 effective_video_url 会回到 video_url。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/restore-original-audio`, {})),
  )
  server.tool(
    'repair_episode_dialogue',
    '★整集批量修「台词没念完/念了别的」。默认只修 scan_dialogue_coverage 判为有缺陷的镜' +
      '(truncated/off_script/extra_speech);minor_gap 那一族是转写误差、原声本来是好的,不动。' +
      '原理与 replace_shot_dialogue 相同:克隆音重配整句 + 静音原声段,**不重新生成视频**——' +
      '按 TTS 档(千字符)计费,比整集 regenerate_shot_video 低几个数量级,是这类缺陷的首选修法。' +
      '★代价是口型:画面按原音演的,换音后可能对不上。口型看不清的镜(背身/远景/画外)几乎无损;' +
      '若整集都是大特写对白,宁可选 regenerate_shot_video 重生。' +
      '后台异步串行(CosyVoice 合成不并发),进度用 dialogue-repair-status 查;余额不足会中止且不扣费。' +
      '每镜换完都会复核,仍断音/重复念/念错的镜不写回、费用退回,列进 status 的 verify_rejected。' +
      '修完先看 get_dialogue_repair_status 的 productEffective:true 才用 compose_episode 重拼成片(会按换轨后的音频重新对齐字幕);别用 rerender_episode——换轨后它可能沿用旧时间轴仍播旧音频,即使换上了字幕也只能按字数估算、与新声音错位;' +
      'false 时按 pendingCompose 先补合成,否则成片里还是旧音频。',
    {
      episode_id: z.number().int().positive(),
      only_flagged: z.boolean().optional()
        .describe('默认 true=只修被判有缺陷的镜。传 false 会把全集可替换镜都重配一遍——既花钱又可能把本来对的音频换坏,除非确有需要别关'),
      force: z.boolean().optional().describe('对已有替换产物的镜也重跑(默认跳过,幂等)'),
      mute_only: z.boolean().optional().describe('只静音、不重配(不扣费):把视频原声里的人声段静掉。用于厂商在**没有台词的镜里自己念出声**的情况。★原声剧上本镜的旁白也在原声里,会一起被静掉——要换旁白用 revoice_narration,别用它'),
    },
    async ({ episode_id, only_flagged, force, mute_only }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/dialogue-repair`, {
        ...(only_flagged === undefined ? {} : { only_flagged }),
        ...(force ? { force: true } : {}),
        ...(mute_only ? { mute_only: true } : {}),
      })),
  )
  server.tool(
    'get_dialogue_repair_status',
    '查台词修复的进度(免费)。repair_episode_dialogue 是后台异步串行跑的,用这个轮询。'
      + '\n★这个工具此前**不存在**,而 repair_episode_dialogue 的描述里却写着「进度用 '
      + 'dialogue-repair-status 查」——第三方照着找会扑空(2026-09-21 由 MCP 覆盖闸抓出)。'
      + '\n★返回里带 **aborted** = 上一批因整账户级失败被提前中止(kind=account_overdue 平台上游账户欠费 / '
      + 'credits 点数不足),remaining 镜未执行。此时**原样重提必然同因失败**:credits 先充值;'
      + 'account_overdue 不是你的点数问题,停下告知用户稍后再试,别反复重提;'
      + 'model_unavailable=所选视频模型的厂商已暂停或暂不可用,error 里列了可用的替代模型,问用户后换模型再提。'
      + '\n★带 **verify_rejected** = 这些镜换完复核没通过(断音/重复念/念错),产物没写回、费用已退——换音修不好,改 regenerate_shot_video。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/dialogue-repair-status`)),
  )
  server.tool(
    'get_post_production_checklist',
    '读本集的**后期特效清单**(免费)。剧本里 [VFX: …] 标注、分镜提示词里写「后期 / postproduction / composited later」的项,' +
      '**平台不会自动合成**——出图出视频按约束把它们留空,终拼也不补,不处理成片就缺这些叙事元素。' +
      '逐项给:镜号 shot_number、时间 start_s~end_s、内容 content、来源 source(vfx_tag 分镜标注 / prompt 提示词 / script_unassigned 改写稿里有但没落到任何镜)、' +
      'narrative_required(叙事必需;画质类如调色为 false)、status(pending / done_external / waived)。' +
      '★拼成片前看一遍,把 narrative_required 的 pending 项讲给客户,问他:外部后期做(做完后 mark_post_production_item 标 done_external)、' +
      '改分镜让平台直接画出来(update_shot 改提示词后重出该镜)、或放弃(标 waived)。review_videos / compose_episode 会对未处理项给 advisory。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/post-production-checklist`)),
  )
  server.tool(
    'mark_post_production_item',
    '给后期特效清单里的一项打标记(免费):status=done_external(客户已在平台外完成)/ waived(客户决定不做)/ pending(撤销标记)。' +
      'key 取自 get_post_production_checklist;分镜或提示词改过后 key 会变,400 时重读清单。' + ALWAYS_ASK('标记后期项') +
      '——标记只是记账,不会改成片;客户说外部做完了,成片要用外部那一版就走 register_external_delivery。',
    {
      episode_id: z.number().int().positive(),
      key: z.string().min(1).describe('清单项的 key'),
      status: z.enum(['done_external', 'waived', 'pending']),
      note: z.string().max(500).optional().describe('备注,如外部完成的工具/版本'),
    },
    async ({ episode_id, key, status, note }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/post-production-checklist/mark`, { key, status, ...(note ? { note } : {}) })),
  )
  // ---------- 客户验收项(客户在这一镜 / 这一集的具体要求;review_frames / review_videos 逐条交你核对) ----------
  const ACCEPTANCE_CATEGORY = z.enum(['identity', 'wardrobe', 'prop_color', 'lip_sync', 'artifact'])
    .describe('可选类别:identity 身份(脸像不像)/ wardrobe 服装 / prop_color 道具颜色 / lip_sync 嘴型 / artifact 画面瑕疵(毛边、穿帮等)')
  const ACCEPTANCE_STAGES = z.array(z.enum(['frames', 'videos'])).min(1)
    .describe('在哪一层核对:frames 镜头图片层(review_frames)/ videos 视频层(review_videos);不填 = 两层都核对')
  server.tool(
    'get_acceptance_criteria',
    '读本集的**客户验收项**(免费):客户对某一镜或整集提的具体要求,每项三个状态分开存——' +
      'auto_review(平台自动审查,按层;not_covered=平台没有能判这一类的判据,no_related_finding 不等于满足要求)、' +
      'agent_qc(你在 submit_qc_report 里逐条核对的结论,按层)、client(客户本人确认)。' +
      '★平台审查通过、你的通用质检通过,都不代表客户的具体要求通过——交付前对照这里逐条讲给客户。orphan=true 表示绑的镜已删除(改绑或删除)。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/acceptance-criteria`)),
  )
  server.tool(
    'add_acceptance_criteria',
    '登记客户验收项(免费):客户对某一镜或整集提出**具体要求**(身份、服装、道具颜色、嘴型、画面瑕疵等)时,按客户原话登记成一条,' +
      '之后 review_frames / review_videos 会把它追加进 agent_qc.checklist(id 以 req: 开头)让你逐条核对,结论单独记账。' +
      '★一条只写一项要求;镜头级用 shot_number(当前镜号)或 storyboard_id,不填 = 整集。登记后已拿到的本层 review_token 会失效,需复审。' +
      '★只登记客户说过的要求,别替客户编。',
    {
      episode_id: z.number().int().positive(),
      items: z.array(z.object({
        text: z.string().min(2).max(500).describe('客户的具体要求(尽量用客户原话)'),
        category: ACCEPTANCE_CATEGORY.optional(),
        shot_number: z.number().int().positive().optional().describe('镜头级:当前镜号'),
        storyboard_id: z.number().int().positive().optional().describe('镜头级:分镜 id(与 shot_number 二选一)'),
        stages: ACCEPTANCE_STAGES.optional(),
      })).min(1).max(100),
    },
    async ({ episode_id, items }) => jsonResult(await client.producePost(`/episodes/${episode_id}/acceptance-criteria`, { items })),
  )
  server.tool(
    'update_acceptance_criterion',
    '改一条客户验收项(免费)。改文字 / 类别 / 镜头 / 适用层后,这条的三个状态清回初始(要求变了,旧结论不算数),需重新 review 核对。' +
      '删除用 delete_acceptance_criterion。item_id 取自 get_acceptance_criteria。' + ALWAYS_ASK('修改客户验收项'),
    {
      episode_id: z.number().int().positive(),
      item_id: z.string().min(1),
      text: z.string().min(2).max(500).optional(),
      category: ACCEPTANCE_CATEGORY.nullable().optional().describe('传 null 清掉类别'),
      shot_number: z.number().int().positive().optional(),
      storyboard_id: z.number().int().positive().optional(),
      scope: z.literal('episode').optional().describe("'episode' = 改成整集项(解绑镜头)"),
      stages: ACCEPTANCE_STAGES.optional(),
    },
    async ({ episode_id, item_id, ...patch }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/acceptance-criteria/${encodeURIComponent(item_id)}`, patch)),
  )
  server.tool(
    'delete_acceptance_criterion',
    '删除一条客户验收项(免费,删了这条的三个状态一并没了)。item_id 取自 get_acceptance_criteria。' + ALWAYS_ASK('删除客户验收项'),
    { episode_id: z.number().int().positive(), item_id: z.string().min(1) },
    async ({ episode_id, item_id }) =>
      jsonResult(await client.produceDelete(`/episodes/${episode_id}/acceptance-criteria/${encodeURIComponent(item_id)}`)),
  )
  server.tool(
    'confirm_acceptance_criterion',
    '记录**客户本人**对一条验收项的确认(免费):accepted 满足 / rejected 不满足 / pending 撤销。只写客户确认,不改平台自动审查与你的质检结论。' +
      '★必须是客户明确表态之后才调,并带 confirm_client_statement:true;你不能替客户确认,托管也不例外。',
    {
      episode_id: z.number().int().positive(),
      item_id: z.string().min(1),
      status: z.enum(['accepted', 'rejected', 'pending']),
      confirm_client_statement: z.boolean().optional().describe('true = 这是客户本人的明确表态(accepted / rejected 必填)'),
      note: z.string().max(500).optional().describe('客户原话或补充说明'),
    },
    async ({ episode_id, item_id, ...body }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/acceptance-criteria/${encodeURIComponent(item_id)}/client-verdict`, body)),
  )
  server.tool(
    'get_shot_name_card',
    '读这一镜的**人物名片**现值(免费):名字、头衔、显示位置那些。'
      + '\n★改之前先读一遍——set_shot_name_card 是**整体覆盖**,不读就改会把没打算动的字段清掉。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) =>
      jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/name-card`)),
  )
  server.tool(
    'generate_bgm',
    '给整集生成/更换 AI 配乐(按情绪弧线)。后台异步,按用量后付不欠费。返回情绪弧线段数与预估耗时;' +
      '用 get_bgm_status 轮询生成进度。★配乐生成/改动**不会自动进已有成片**——完成后必须重新 ' +
      'compose_episode(免费)才能听到;get_final_cut 的 bgm_stale=true 就是在提示这一步。别用 re-render(吃旧时间线,不含新配乐)。\n' +
      '★prompt 可选:不传=全自动(和以前一样)。传了就是在自动结果上再加方向,整集一条,系统仍按情绪弧线分幕。' +
      '怎么写见 get_bgm_prompt_guide(免费);要点=只写音乐维度(情绪气质/主奏配器/速度动态/厚薄空间/风格参照),' +
      '别写剧情(「主角发现真相时要紧张」→写「紧张,节奏推进感强」)。' +
      '只出纯器乐:要人声/歌词/拟音当乐器都不会生效,会在 prompt_warnings 里点名但**不拦生成**。\n' +
      '★prompt_mode: guide(默认)=你的要求与平台专业护栏(时代与题材匹配/配器节制/高潮保规模/段间差异)一起生效;' +
      'override=直通,跳过护栏,只保留技术底线(纯器乐/时长/可循环)。override 效果自负,' +
      '**先用 guide 试**,确实拧不过来再换。不传 prompt 时沿用该集上次填的(get_bgm_status 可查)。\n' +
      '★director 可选=结构化锁定(硬约束):逐项指定 mood 情绪 / instruments 主奏配器 / bpm / tonality 大小调,' +
      '生成时**强制覆盖**配乐总监的判断(不像 prompt 只是方向,可能被护栏或 AI 取舍改写);没锁的项仍自动判断。' +
      '整集锁写在 director 顶层;只锁某一幕写进 director.acts[{act,…}](同名字段覆盖整集的)。' +
      '★director 按集保存(同 prompt):这次传了就记下,下次不传沿用上次的(get_bgm_status 的 director 可查);传 null 清除。' +
      '分镜改动后已存的幕号不存在了,那一条会被忽略并在 director_warnings 里说明,不拦生成。' +
      '幕是按情绪弧线自动分的:按幕锁之前先调 get_bgm_plan(免费,只读)看本集分几幕、每幕覆盖哪些镜。' +
      '参数拼错(bpm 越界、调性不是 major/minor/modal、幕号不存在)会 400;配器里写人声/环境声会被丢掉并在 director_warnings 点名。' +
      '客户说「要慢一点、小调、用古筝」这类**明确参数**用 director;说「整体更压抑」这类**方向**用 prompt;两者可同时用。\n' +
      '★candidates 可选=候选整版对比:每幕出 2~3 首**完整**候选让客户挑(挑中的直接用,听到什么成片里就是什么)。' +
      '每首单独按首计费 ⇒ 费用是单首的 N 倍,**必须先 quote_bgm_candidates 报价**,再带 quote_id 调本工具' + MODE_DECIDES('报价确认') + '(派发前平台按整单报价过预算预检,超出硬上限回 402、未扣费)' + '。' +
      '不传或传 1=原行为(每幕一首,无需报价)。生成后 get_bgm_status 的 candidate_groups 给每首的试听地址,select_bgm_candidate 挑选(免费),不挑默认第 1 首。' + VIDEO_QC_HINT,
    {
      episode_id: z.number().int().positive(),
      prompt: z.string().optional().describe(
        '配乐方向,整集一条,≤800 字。只写音乐维度,别写剧情。传空字符串=清除已存的提示词。'
        + '不传=沿用该集上次填的(没填过就是全自动)。',
      ),
      prompt_mode: z.enum(['guide', 'override']).optional().describe(
        'guide(默认)=提示词与平台护栏一起生效;override=直通跳过审美护栏(技术底线仍在)。',
      ),
      candidates: z.number().int().min(1).max(3).optional()
        .describe('每幕出几首完整候选(1~3,默认 1)。≥2 时每首单独计费,必须带 quote_bgm_candidates 拿到的 quote_id'),
      quote_id: z.string().optional().describe('candidates≥2 时必填:quote_bgm_candidates 返回的报价凭证(一次性,15 分钟有效)'),
      replace_own_bgm: z.boolean().optional().describe(
        '本集已挂客户自有配乐(set_own_bgm)时,生成会被 409 拦下(否则两段音乐叠放)。客户明确要改用 AI 配乐才传 true:新 AI 配乐生成落库后自动摘掉本集自有配乐段(生成失败则保留)',
      ),
      director: z.object({
        ...BGM_LOCK_FIELDS,
        acts: z.array(z.object({
          act: z.number().int().positive().describe('幕序号,从 1 开始(get_bgm_plan 可查)'),
          ...BGM_LOCK_FIELDS,
        }).strict()).optional().describe('按幕锁定;同名字段覆盖整集的,没写的继承整集'),
        // strict:拼错的字段(如 tempo)要报校验错误;zod 默认会静默剥掉它,转发出去的就是空锁 ⇒ 一次不受控的扣费生成
      }).strict().nullable().optional().describe('结构化锁定(硬约束),按集保存:传了就记下,下次不传沿用上次的;传 null 清除。顶层字段整集生效'),
    },
    async ({ episode_id, prompt, prompt_mode, director, candidates, quote_id, replace_own_bgm }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/bgm`, {
        ...(prompt === undefined ? {} : { prompt }),
        ...(prompt_mode ? { prompt_mode } : {}),
        ...(director === undefined ? {} : { director }),
        ...(candidates === undefined ? {} : { candidates }),
        ...(quote_id ? { quote_id } : {}),
        ...(replace_own_bgm ? { replace_own_bgm: true } : {}),
      })),
  )
  server.tool(
    'set_own_bgm',
    '把**客户自己的音乐**挂成本集(或整剧)配乐(免费;只做一次音频解析)。适用:MV、广告、品牌片等客户自带配乐。' +
      '★★只能用客户自有或已获授权的音频:调用前必须向客户确认这段音乐的版权/授权(商用授权、平台播放授权),' +
      '确认后才带 rights_confirmed:true;拿不准就先问,别替客户假设。网上下载的流行歌、影视原声不能用。' +
      '传本地文件(file_path,自动上传)或已上传的音频地址(audio_url,须是本人经 upload-url kind=music 直传的)或已登记的曲目(track_id,来自 list_bgm_cues),三选一。' +
      '★格式与上限:MP3/WAV/M4A/AAC/OGG/FLAC,单个文件 ≤200MB、时长 ≤10 分钟(无损整曲直接传,不用先在本机转码)。' +
      '服务端会探测并把无损/高采样率/大于 15MB 的文件统一转成 AAC 256kbps、48kHz、立体声后进成片;≤15MB 的有损文件原样使用。非音频或超 10 分钟会 400。' +
      '默认 align_to_start=true:从成片第 0 秒起、从音频第 0 秒开始放,覆盖全片(曲内起点 0、不平移、淡入 0);' +
      '要跳过前奏传 track_offset_ms;要只挂某几镜或晚点进,传 align_to_start:false + sb_from/sb_to/start_shift_ms。' +
      'gain_db 不传=跟随本集/整剧配乐音量档(set_episode_audio);音频比成片短时放完即停、结尾那段没有配乐(不从头循环,响应 warnings 会说)。' +
      '★MV 项目不用本工具(409):MV 的歌是主音轨,建剧时用 mv_audio_url 传入。' +
      '默认替换本集原有配乐段(含 AI 配乐);本剧有整剧共用段时会 409,按提示选 replace_shared / scope="drama"。' +
      '响应 will_play=false 时看 blockers(如本剧 bgm_enabled=false),按提示用 update_project_settings / set_episode_audio 打开。' +
      '挂上后 list_bgm_cues(source=customer)与 get_bgm_status(customer_tracks)都能看到;compose_episode 重新合成后进成片(rerender_episode 不会带上)。' +
      '★别再关掉平台配乐、本地 ffmpeg 混音后 register_external_delivery——那样交付来源变成「未知」,追溯链断掉。之后若改用 AI 配乐,generate_bgm 带 replace_own_bgm:true。',
    {
      episode_id: z.number().int().positive(),
      rights_confirmed: z.literal(true).describe('客户已确认这段音频是自有或已获授权的(必须为 true,否则 400)'),
      file_path: z.string().optional().describe('本地音频路径(MP3/WAV/M4A/AAC/OGG/FLAC,≤200MB、≤10 分钟;自动上传)'),
      audio_url: z.string().optional().describe('已经用 upload-url(kind=music,整曲配乐档 ≤200MB)直传拿到的 public_url'),
      track_id: z.number().int().positive().optional().describe('已登记的客户曲目 id(list_bgm_cues 里 source=customer 那条的 bgm_track_id;AI/曲库曲目会 400)'),
      name: z.string().max(200).optional().describe('曲目名(给客户看的,不填用文件名)'),
      scope: z.enum(['episode', 'drama']).optional().describe('episode=只挂本集(默认);drama=整剧每一集共用(会替换整剧所有配乐段)'),
      align_to_start: z.boolean().optional().describe('默认 true:从成片第 0 秒对齐、覆盖全片。false 才能用 sb_from/sb_to/start_shift_ms'),
      sb_from: z.number().int().min(0).optional().describe('align_to_start=false 时:从第几镜开始(镜号)'),
      sb_to: z.number().int().min(0).optional().describe('align_to_start=false 时:到第几镜结束(镜号)'),
      track_offset_ms: z.number().int().min(0).max(600000).optional().describe('从音频第几毫秒开始放(跳过前奏用;默认 0)'),
      start_shift_ms: z.number().int().min(0).max(60000).optional().describe('align_to_start=false 时:在覆盖段第一镜开始后再晚多少毫秒进'),
      gain_db: z.number().min(-60).max(0).optional().describe('配乐音量(dB,-60~0);不传跟随音量档'),
      fade_in_ms: z.number().int().min(0).max(15000).optional().describe('淡入毫秒(对齐模式默认 0,否则 1500)'),
      fade_out_ms: z.number().int().min(0).max(15000).optional().describe('淡出毫秒(默认 1500)'),
      replace_existing: z.boolean().optional().describe('默认 true:替换本集原有配乐段。false=叠放(一般不要)'),
      replace_shared: z.boolean().optional().describe('只换本集时连整剧共用段一起删(其他集也会失去那段配乐)'),
    },
    async ({ episode_id, file_path, audio_url, ...rest }) => {
      const url = audio_url && audio_url.trim()
        ? audio_url.trim()
        : (file_path ? await client.uploadLocalFile(file_path, 'music') : '')
      if (!url && rest.track_id == null) throw new Error('file_path / audio_url / track_id 至少提供一个')
      return jsonResult(await client.producePut(`/episodes/${episode_id}/own-bgm`, { ...rest, ...(url ? { audio_url: url } : {}) }))
    },
  )
  server.tool(
    'remove_own_bgm',
    '摘掉本集挂的客户自有配乐段(免费;只动 set_own_bgm 挂的客户音乐,AI 配乐段不动;曲目文件仍在,可再用 track_id 挂回)。' +
      'scope="drama" 连整剧共用的客户配乐段一起摘(影响每一集)。改完 compose_episode 重新合成才生效。',
    {
      episode_id: z.number().int().positive(),
      scope: z.enum(['episode', 'drama']).optional().describe('episode=只摘本集专属段(默认);drama=连整剧共用段一起摘'),
    },
    async ({ episode_id, scope }) =>
      // scope 始终显式带上：OpenAPI 生成器按探测到的 query 串出参数，省略默认值会让 REST 客户端看不到 scope（PR#1498 Codex P2）
      jsonResult(await client.produceDelete(`/episodes/${episode_id}/own-bgm?scope=${scope === 'drama' ? 'drama' : 'episode'}`)),
  )
  server.tool(
    'quote_bgm_candidates',
    '给「配乐候选整版对比」报价(免费):每幕出 candidates 首完整候选的总点数 = 有配乐的幕数 × 候选数 × 单首价。' +
      '返回 quote_id(15 分钟有效、一次性)。⚠️ 拿 quote_id 调 generate_bgm(candidates 必须与这里一致)' + MODE_DECIDES('报价确认') + '(派发前平台按整单报价过预算预检,超出硬上限回 402、未扣费)' + '。' +
      '另有少量配乐总监 LLM 文本费(每幕一次),不在报价内。',
    {
      episode_id: z.number().int().positive(),
      candidates: z.number().int().min(2).max(3).describe('每幕几首候选(2~3)'),
    },
    async ({ episode_id, candidates }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/bgm/quote?candidates=${candidates}`)),
  )
  server.tool(
    'select_bgm_candidate',
    '在候选整版对比里给某一幕挑一首(免费)。cue_id 与 track_id 取自 get_bgm_status 的 candidate_groups;' +
      '同一幕的所有配乐段一起换。改完 compose_episode 重新合成才进成片。',
    {
      episode_id: z.number().int().positive(),
      cue_id: z.number().int().positive().describe('candidate_groups[].cue_ids 里任一个'),
      track_id: z.number().int().positive().describe('candidate_groups[].candidates[].track_id'),
    },
    async ({ episode_id, cue_id, track_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/bgm-cues/${cue_id}/select`, { track_id })),
  )
  server.tool(
    'get_bgm_plan',
    '查本集配乐会分成几幕(免费、只读、不生成):每幕的幕号 act、覆盖镜号 sb_from~sb_to、时长、平均情绪强度、playable(整幕静音=false,不生成不扣费)。' +
      '要用 generate_bgm 的 director.acts 按幕锁定参数时,先调这个拿幕号。' +
      'auto_split=scene_boundaries 表示分镜没有情绪强度数据、按场景分的幕;structure 是 set_bgm_structure 存的分幕点/静音段(null=自动)。' +
      '客户觉得分得太粗、想在某镜换曲或让音乐骤停 → set_bgm_structure 按镜号指定。' +
      '★这是独立的只读工具:看分幕**不要**去调 generate_bgm——那个一调就是扣费生成。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/bgm-plan`)),
  )
  server.tool(
    'set_bgm_structure',
    '按镜号指定本集 AI 配乐的分幕点与静音段(免费,只存设置、不生成)。自动分幕只看分镜的情绪强度/场景,' +
      '客户想「从第 N 镜起换一首」「第 N 镜音乐骤停」「第 N~M 镜不要配乐」时用这个。' +
      'act_breaks=[镜号]:从这些镜开始换一首新曲子(新的一幕);silences=[{from_shot,to_shot?,mode}]:这些镜不放配乐,' +
      'mode=cut 骤停(前一段 0.12 秒内收掉)/fade 常规淡出。镜号取 get_storyboards 的 storyboard_number。' +
      '★存好后 get_bgm_plan 与 quote_bgm_candidates 都按新分幕算(幕数变了费用随之变,有候选报价要重新报);' +
      '已生成的配乐不会自己变——要重新 generate_bgm,再 compose_episode 才进成片。' +
      '整体覆盖:每次传完整的结构;传 structure:null 清除、回到自动分幕。镜号不存在/静音段重叠会 400。' +
      '★镜内亚秒骤停(「致命一击前音乐停 0.3 秒再爆发」):stops=[{shot,at_ms,duration_ms}],第 shot 镜开头起 at_ms 毫秒处配乐静音 duration_ms(100~1000)后恢复;' +
      '只作用于终拼混音,不改分幕和报价、不用重新 generate_bgm,存好直接 compose_episode 即进成片。整镜不要配乐仍用 silences。',
    {
      episode_id: z.number().int().positive(),
      structure: z.object({
        act_breaks: z.array(z.number().int().positive()).max(20).optional().describe('从这些镜号开始换一首新曲子(不含本集第一镜)'),
        silences: z.array(z.object({
          from_shot: z.number().int().positive().describe('静音段起始镜号'),
          to_shot: z.number().int().positive().optional().describe('静音段结束镜号(含),不传=只静这一镜'),
          mode: z.enum(['cut', 'fade']).optional().describe('cut(默认)=骤停;fade=常规淡出'),
        }).strict()).max(20).optional().describe('这些镜不放配乐'),
        stops: z.array(z.object({
          shot: z.number().int().positive().describe('镜号(storyboard_number)'),
          at_ms: z.number().int().min(0).describe('从本镜开头算起多少毫秒开始骤停'),
          duration_ms: z.number().int().min(100).max(1000).describe('静音多久后恢复(100~1000ms)'),
        }).strict()).max(20).optional().describe('镜内亚秒骤停点:只影响终拼混音,改完直接 compose_episode'),
      }).strict().nullable().describe('整体覆盖;null=清除'),
    },
    async ({ episode_id, structure }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/bgm-structure`, { structure })),
  )
  server.tool(
    'set_episode_audio',
    '设置**本集**成片混音(免费):配乐音量(覆盖整剧设定)、片段原声增益、配音轨增益。整剧统一的配乐音量用 update_project_settings。' +
      '★只改设置:成片要 compose_episode 重新合成才变(rerender_episode 用旧时间线,不带上)。' +
      '★想调某一段配乐的音量、淡入淡出或起点,用 list_bgm_cues + update_bgm_cue。' +
      '★原声=视频片段自带的声音(原声剧里就是角色台词);配音轨=TTS 生成的对白与旁白(两者在同一轨里预混,只能整轨调,分不开)。' +
      '★本集若走逐镜合成片终拼(每镜都有合成片),配音已烤进每镜、与原声是同一条音频,这两个增益不生效——响应里会有 warning,照实转告客户。',
    {
      episode_id: z.number().int().positive(),
      bgm_volume_preset: z.enum(['off', 'low', 'auto', 'high', 'inherit']).optional()
        .describe('本集配乐音量档:off静音/low轻(-28dB)/auto自适应/high强(-16dB)/inherit跟随整剧'),
      bgm_volume_db: z.number().min(-60).max(0).nullable().optional()
        .describe('本集自定义配乐音量(dB,-60~0),覆盖档位并关自适应;null=清除、跟随整剧'),
      clip_audio_gain_db: z.number().min(-30).max(6).nullable().optional()
        .describe('片段原声比系统默认响/轻多少(dB,-30~+6;0=默认);原声剧台词听不清→调高,环境噪音太吵→调低;null=清回默认'),
      voice_gain_db: z.number().min(-24).max(6).nullable().optional()
        .describe('配音轨(TTS 对白与旁白)比系统默认响/轻多少(dB,-24~+6;0=默认);null=清回默认'),
    },
    async ({ episode_id, ...rest }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/audio`, rest)),
  )
  server.tool(
    'list_bgm_cues',
    '列出本集的配乐段(AI 配乐按情绪分幕,每段覆盖一段镜号 sb_from~sb_to):id、覆盖范围、gain_db(null=跟随音量档)、fade_in_ms / fade_out_ms、track_offset_ms / start_shift_ms(null=系统决定)。' +
      'episode_id 为 null 的是**整剧共用段**,改它会影响所有集。source:ai=AI 配乐 / library=公共曲库 / customer=客户自有(set_own_bgm)。免费。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/bgm-cues`)),
  )
  server.tool(
    'update_bgm_cue',
    '调某一段配乐的音量、淡入淡出与起点(免费)。换曲目或改覆盖镜号范围用 generate_bgm 重新生成。' +
      '★例:配乐进得太突兀→加大 fade_in_ms;某段压对白→降 gain_db;想从曲子的高潮部分开始→设 track_offset_ms;' +
      '想等这段第一镜开口之后再进→设 start_shift_ms。改完 compose_episode 重新合成才生效。',
    {
      episode_id: z.number().int().positive(),
      cue_id: z.number().int().positive().describe('来自 list_bgm_cues'),
      gain_db: z.number().min(-60).max(0).nullable().optional().describe('这段配乐的音量(dB,-60~0),设了就覆盖音量档;null=恢复跟随本集/整剧音量档'),
      fade_in_ms: z.number().int().min(0).max(15000).optional().describe('淡入毫秒(整数,0~15000)'),
      fade_out_ms: z.number().int().min(0).max(15000).optional().describe('淡出毫秒(整数,0~15000)'),
      track_offset_ms: z.number().int().min(0).max(600000).nullable().optional()
        .describe('从配乐文件第几毫秒开始播(0~600000),覆盖系统自动挑的切入点;超过曲长会钳到曲尾前 1 秒;null=交回系统自动挑'),
      start_shift_ms: z.number().int().min(0).max(60000).nullable().optional()
        .describe('这段配乐在它第一镜开始后再晚多少毫秒进(0~60000);默认卡在第一镜起点。段尾不变,至少留 1 秒;null=不平移'),
    },
    async ({ episode_id, cue_id, ...rest }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/bgm-cues/${cue_id}`, rest)),
  )
  server.tool(
    'get_bgm_prompt_guide',
    '取「AI 配乐提示词」的书写规范:两个档位怎么选、该写哪些维度(附可照抄的示例)、' +
      '哪些是写了也不会生效的硬限制(纯器乐/时长/不做音效/不复刻具体曲目)、常见写坏的方式。' +
      '免费,纯静态,与具体剧目无关——写 generate_bgm 的 prompt 之前先读它,别自己猜。' +
      '也适合直接把要点转述给客户看。',
    {},
    async () => jsonResult(await client.produceGet('/bgm-prompt-guide')),
  )
  server.tool(
    'set_card_shot_style',
    '调黑底字卡镜(导入 `[字卡 Ns]` 建出的、出视频显示 not_required 的那种整屏黑底字卡)的**字号档位**。免费(纯数据)。' +
      'font_size 四档:small / medium(默认,等于不设) / large / xlarge——按成片画布短边成比例换算(标准画幅短边 1080 → 48 / 64 / 88 / 112 px),' +
      '字越大每行字越少、自动折行,不会顶出画面。★竖屏(9:16)手机上默认档偏小,片名 / 结语这类短句建议 large,只有两三个字的大标题用 xlarge;' +
      '一行很长的整句用 large 会折成多行,先看返回的 chars_per_line 再定。' +
      '不传 font_size = 只读现值(返回 text / duration_ms / font_size / font_px / chars_per_line / canvas);font_size=null 恢复默认。' +
      '只能调已有字卡镜的字号:不建卡、不改正文(正文在导入的分镜表里写);普通镜调用返回 400——画面上叠字的字卡用 set_shot_verse_cards / set_shot_name_card。' +
      '改完调 compose_episode 重新终拼生效(rerender_episode 沿用已存时间轴,带不上)。★别下载成片在本地另做字卡再拼回去——那会绕开渲染机字体与终拼链路。',
    {
      storyboard_id: z.number().int().positive().describe('字卡镜 ID(get_storyboards 里 video 状态为 not_required 的卡镜)'),
      font_size: z.enum(['small', 'medium', 'large', 'xlarge']).nullable().optional()
        .describe('字号档位;不传=只读现值,null=恢复默认(medium)'),
    },
    async ({ storyboard_id, font_size }) =>
      jsonResult(await client.producePut(`/storyboards/${storyboard_id}/narration-card`,
        font_size !== undefined ? { font_size } : {})),
  )
  server.tool(
    'set_shot_name_card',
    '给某一镜加/改/清「版式字卡」(终拼时烧进成片,含预览一致的书法字体与朱红印章)。' +
      'name 传空字符串=清除本镜字卡。免费(纯数据,填了就显示)。' +
      '两种用法:①不填 orient/placement/font_size = 角色名卡(画面侧边单列竖排人物名,适合群像出场镜);' +
      '②填了其中任意一个 = 通用版式字卡,name 可以是**整句台词或旁白**(按标点自动切列、按最高列拟合字号)。' +
      'placement="auto" 会按背景亮度与粗糙度自动挑位置(躲开人脸/亮部);orient="auto" 在背景太花时自动回退横排。' +
      '③position="subtitle" = 叙事字卡,与对白字幕同位同样式,可配 start_ms 从镜中段出现(无对白的镜最合适,避免与对白字幕重叠)。改完调 compose_episode 重新终拼生效(rerender_episode 沿用已存时间轴,带不上)。' +
      '★别自己下载视频叠字再上传——那会绕开渲染机字体与印章素材,预览/成片不一致。',
    {
      storyboard_id: z.number().int().positive(),
      name: z.string().describe('字卡正文(人物名,或版式模式下的任意文案/整句台词);空字符串=清除字卡'),
      seal: z.string().optional().describe('印章文字(默认取名字末字)'),
      side: z.enum(['left', 'right']).optional().describe('名卡在画面哪一侧,默认 right;placement="auto" 时仅作兜底'),
      duration_ms: z.number().int().positive().optional().describe('显示时长毫秒,默认 3000'),
      orient: z.enum(['vertical', 'horizontal', 'auto']).optional()
        .describe('排版方向。不填=单列竖排(旧行为);auto=背景太花时自动回退横排'),
      placement: z.enum(['fixed', 'auto']).optional()
        .describe('选位方式。不填=贴 side 那一边的固定位;auto=按背景亮度/粗糙度滑窗选位,躲开人和亮部'),
      font_size: z.number().int().positive().optional()
        .describe('字号上限(默认 72);实际字号按最高列拟合,不会超过它'),
      start_ms: z.number().int().min(0).max(60000).nullable().optional()
        .describe('镜内起点毫秒(相对本镜开头),默认 0;字卡显示到 duration_ms 或镜尾'),
      position: z.enum(['subtitle']).nullable().optional()
        .describe('subtitle = 叙事字卡:与对白字幕同位同样式(底部居中),name 里用换行写多行(如双语两行);不画印章、不走选位;不传=保留原值,传 null=清除(回到侧边/版式字卡)'),
    },
    async ({ storyboard_id, name, seal, side, duration_ms, orient, placement, font_size, start_ms, position }) =>
      jsonResult(await client.producePut(`/storyboards/${storyboard_id}/name-card`, {
        name, ...(seal !== undefined ? { seal } : {}), ...(side !== undefined ? { side } : {}),
        ...(duration_ms !== undefined ? { duration_ms } : {}),
        ...(orient !== undefined ? { orient } : {}),
        ...(placement !== undefined ? { placement } : {}),
        ...(font_size !== undefined ? { font_size } : {}),
        ...(start_ms !== undefined ? { start_ms } : {}),
        ...(position !== undefined ? { position } : {}),
      })),
  )
  server.tool(
    'get_shot_verse_cards',
    '读这一镜的诗句/歌词字卡现值(免费)。set_shot_verse_cards 是**整组覆盖**,改之前先读。enabled=false 表示本剧尚未开通(存了也暂不进成片)。',
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) =>
      jsonResult(await client.produceGet(`/storyboards/${storyboard_id}/verse-cards`)),
  )
  server.tool(
    'set_shot_verse_cards',
    '给某一镜加/改/清「诗句·歌词字卡」(终拼时烧进成片;免费纯数据)。一镜最多 6 张,**整组覆盖**(先 get_shot_verse_cards 读现值再改),cards=[] 清空。国风电影感短片的三种标配都走它:①画面一侧/居中淡入的竖排或横排诗句、歌词(text 里换行=另起一列/一行,标点原样保留,可多张错开 start_ms 依次出现);②整屏黑底结语卡 backdrop=\"black\"(通常放末镜,orient=horizontal、position=center);③叠在画面上的片尾名单 motion=\"scroll_up\"(自下而上滚动,一行一个名字,空行分组)。字卡自动避开对白字幕所在的那条带,不会与台词重叠;字号放不下会自动缩小,不会顶出画面。改完调 compose_episode 重新终拼生效(rerender_episode 沿用已存时间轴,带不上)。get_shot_verse_cards 的 enabled=false 表示本剧尚未开通(存了也暂不进成片)。★别自己下载视频叠字再上传——那会绕开渲染机字体与字幕避让。★文字只写客户给的诗句/名单,别替客户编。',
    {
      storyboard_id: z.number().int().positive(),
      cards: z.array(z.object({
        text: z.string().min(1).describe('字卡文字;换行=另起一列(竖排)/一行(横排);≤300 字'),
        orient: z.enum(['vertical', 'horizontal']).optional().describe('默认 vertical 竖排(从右往左);滚动名单自动横排'),
        position: z.enum(['left', 'right', 'center']).optional().describe('默认 right;滚动名单默认 center'),
        start_ms: z.number().int().min(0).max(60000).optional().describe('镜内起点毫秒(相对本镜开头),默认 0'),
        duration_ms: z.number().int().min(500).max(60000).optional().describe('显示时长,默认 4000;超出本镜部分截掉'),
        fade_in_ms: z.number().int().min(0).max(5000).optional().describe('淡入毫秒,默认 600'),
        fade_out_ms: z.number().int().min(0).max(5000).optional().describe('淡出毫秒,默认 600'),
        font_size: z.number().int().min(20).max(200).optional().describe('字号**上限**,单位是成片输出像素(竖屏 1080×1920 就按 1080 宽算,不是 720p 基准),默认 64。实际字号 = min(上限, 最长那一列/行放得下的最大字号);横排按字符估宽(汉字 1 个字宽、英文字母约 0.6 个),所以一行很长的英文会把整张卡压小、调大上限也没用——要大字就在 text 里换行把长句拆短'),
        font: z.string().optional().describe('字体名,默认行书 Zhi Mang Xing;规整宋体填 Noto Serif CJK SC(渲染机已装的才生效)'),
        backdrop: z.enum(['none', 'black']).optional().describe('black = 整屏黑底结语卡'),
        motion: z.enum(['static', 'scroll_up']).optional().describe('scroll_up = 自下而上滚动的片尾名单'),
      })).max(6).describe('整组字卡(顺序即渲染顺序);[] = 清空本镜字卡'),
    },
    async ({ storyboard_id, cards }) =>
      jsonResult(await client.producePut(`/storyboards/${storyboard_id}/verse-cards`, { cards })),
  )
  server.tool(
    'get_theme_songs',
    '读某一集的主题曲设置(免费)。set_theme_songs 是**整组覆盖**,改之前先读。enabled=false 表示本剧尚未开通(存了也暂不进成片)。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/theme-songs`)),
  )
  server.tool(
    'set_theme_songs',
    '给某一集挂/改/清**带人声的主题曲**(片头曲、片尾曲或某几镜的插曲;免费纯数据,整组覆盖,songs=[] 清空;一集最多 3 首)。歌来源三选一:①客户自己的歌——先 upload-url(kind=audio)上传拿 public_url 当 audio_url;②平台作曲/曲库——带 track_id(get_mv_song、list 曲库返回的 id);③已有 https 地址。placement:opening=片头(从 0 开始,放到歌完或 sb_to 那镜结束)/ending=片尾(贴片尾,或从 sb_from 那镜开始)/range=sb_from~sb_to 镜头段落(两端必填)。人声不和台词打架:给了 instrumental_url(同一首歌的伴奏轨)默认 dialogue_mode=instrumental——有台词时人声渐隐、伴奏接上,说完换回;只有原曲则 dialogue_mode=duck——有台词时整首压低 duck_db(默认 -18dB)。主题曲播放区间里配乐自动让开(bgm_yield,默认 true),区间外照常。gain_db 默认 -8,track_offset_ms 跳过前奏。改完调 compose_episode 重新终拼生效;enabled=false 表示本剧尚未开通。★别自己下载成片混音再上传。',
    {
      episode_id: z.number().int().positive(),
      songs: z.array(z.object({
        audio_url: z.string().optional().describe('原曲(带人声)https 地址或 static/ 路径;与 track_id 二选一'),
        track_id: z.number().int().positive().optional().describe('曲库/平台作曲的曲目 id(本人上传或公开的)'),
        instrumental_url: z.string().optional().describe('同一首歌的伴奏轨(与原曲逐采样对齐);给了才能「台词段只留伴奏」'),
        placement: z.enum(['opening', 'ending', 'range']),
        sb_from: z.number().int().positive().optional().describe('起镜号(storyboard_number)'),
        sb_to: z.number().int().positive().optional().describe('止镜号(含)'),
        track_offset_ms: z.number().int().min(0).optional().describe('从曲内第几毫秒开始放(跳过前奏)'),
        gain_db: z.number().min(-30).max(6).optional().describe('主题曲音量 dB,默认 -8'),
        fade_in_ms: z.number().int().min(0).max(10000).optional().describe('默认 1000'),
        fade_out_ms: z.number().int().min(0).max(10000).optional().describe('默认 2000'),
        dialogue_mode: z.enum(['duck', 'instrumental']).optional().describe('有台词时:duck=整首压低;instrumental=切伴奏(需 instrumental_url)'),
        duck_db: z.number().min(-40).max(0).optional().describe('duck 模式压低量 dB,默认 -18'),
        bgm_yield: z.boolean().optional().describe('播放区间里配乐让开,默认 true'),
      })).max(3).describe('整组主题曲;[] = 清空'),
    },
    async ({ episode_id, songs }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/theme-songs`, { songs })),
  )
  server.tool(
    'extract_segment_to_library',
    '把某一镜（或某集成片）的某个时间区间抽出来，存成可复用的素材，进我的素材库。免费（纯剪切，不走厂商）。' +
      '典型用法:闪回/回忆蒙太奇——画面全用已有镜头，边际成本为 0。' +
      '区间是相对**该来源视频**的秒数;末端超出片长会自动夹回来并在 span 里回显实际区间。' +
      '同源同区间重复调用会命中内容哈希、复用已有素材（reused=true），不会在库里堆重复行。' +
      '★别自己下载视频再用本地 ffmpeg 切——厂商产物的 GOP 长达 10s，按关键帧切必然偏，' +
      '这里走的是平台已经趟平的精确切点。',
    {
      source_kind: z.enum(['storyboard', 'episode']).describe('从某一镜抽，还是从某集成片抽'),
      source_id: z.number().int().positive().describe('storyboard_id 或 episode_id，与 source_kind 对应'),
      start_sec: z.number().nonnegative().describe('区间起点（秒，相对该来源视频）'),
      end_sec: z.number().positive().describe('区间终点（秒）；超出片长会被夹回来'),
      name: z.string().optional().describe('素材名；不填自动生成（剧名·来源·区间）'),
      tags: z.string().optional().describe('逗号分隔的标签，会与自动标签合并'),
    },
    async ({ source_kind, source_id, start_sec, end_sec, name, tags }) =>
      jsonResult(await client.producePost(
        `/${source_kind === 'episode' ? 'episodes' : 'storyboards'}/${source_id}/extract-segment`,
        {
          start_sec, end_sec,
          ...(name !== undefined ? { name } : {}),
          ...(tags !== undefined ? { tags } : {}),
        },
      )),
  )
  server.tool(
    'get_bgm_status',
    '查某集 AI 配乐生成状态:running(是否在生成)+已入库的配乐轨列表(track/覆盖镜段/淡入淡出)+cue 数。免费。' +
      'customer_tracks 列出客户自有配乐(set_own_bgm 挂的);它非空说明本集已有配乐,别再 generate_bgm。' +
      '★last_run=最近一轮结果:status=failed 时 error 是失败原因,note 说明上一轮的配乐/候选是否保留——running 变 false 而 tracks 没变化时先看它,照实告诉客户,别盲目重试。' +
      'done 时 trimmed 列出被裁过的曲子(厂商回得比所需长,落库前裁到本幕长度)。tracks / candidate_groups 里 over_limit=true 的曲子超过单轨 120 秒,成片只用本幕覆盖的那段(见 over_limit_note)。' +
      '配乐 done 后需重新 compose_episode 才进成片。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/bgm-status`)),
  )
  server.tool(
    'translate_subtitles',
    '把某集字幕翻译成第二语言并开启双语。后台异步,按用量后付不欠费。' +
      '烧录字体按语种自动选(含哈萨克专用字母);只要译文不要原文,用 update_project_settings 开 subtitle_translation_only。',
    { episode_id: z.number().int().positive(), lang: z.string().describe('目标语言:zh/en/ja/ko/es/fr/de/pt/ru/kk(哈萨克语)/ar/th/vi/id/zh-Hant') },
    async ({ episode_id, lang }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/subtitles/translate`, { lang })),
  )

  // ========== P1 · 读取层(闭环必需:能读回自己建的东西)==========
  server.tool(
    'list_dramas',
    '列出我名下的所有短剧(drama_id/剧名/类型/集数/进度)。免费。',
    {},
    async () => jsonResult(await client.produceGet('/dramas')),
  )
  server.tool(
    'get_drama',
    '读一部剧的详情(设定/角色数/场景数/资产统计等)。免费。frame_chain_mode = 整剧跨镜帧链模式(off/strict/reframe,改用 update_project_settings);' +
      'auto_derive_assets = 整剧自动补齐辅助资产开关(1 开 / 0 关;开着时 extract_assets 会自动出道具图计费,改用 update_project_settings)。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}`)),
  )
  server.tool(
    'get_characters',
    '读某一集的角色列表(名字/定妆图/设定图就绪状态)。免费。每角色带结构化状态:' +
      'portrait_status/sheet_status(ready=已入库/pending=生成或审计中·别重复点/rejected=图已生成但被' +
      '一致性闸拒收未入库/failed/none)+ 拒收时的 sheet_fail_reason·sheet_retryable·sheet_fail_hint(拒收判词)。' +
      '★sheet_status=rejected 时照 retryable 判:consistency_rejected 可重掷一次(generate_character_sheet);' +
      '**连拒且 fail_hint 理由几乎相同 = 锚字段与人物档案冲突(结构性必拒),重掷纯白花钱**——' +
      '先 run_precheck 看 anchor-conflict 警告,把 visual_lock/art_bible 里钉死的角色外观移除或对齐档案再重掷。' +
      'has_av_anchor=true 表示该角色挂着定妆视频锚(会剥掉含该角色镜头的首尾帧),来源与摘除见 get_av_anchors。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/characters`)),
  )
  server.tool(
    'get_av_anchors',
    '读某剧各角色的定妆视频锚(AV anchor)现况。免费。定妆视频锚是平台从该角色已出的某镜视频里自动截的约 3 秒片段,' +
      '出视频时作参考视频注入,用来锚定该角色的长相、服装和声线。' +
      '★后果要讲给客户:厂商规定参考视频与首尾帧互斥——锚一挂上,含该角色的镜做好的首帧、尾帧都不会送到视频厂商' +
      '(有独立尾帧、走首尾帧路由的镜除外,以 quote_videos / quote_regenerate_shot_video 的 frame_delivery 为准)。' +
      '每角色返回 status(active 在用 / disabled 已停用 / none 无锚)、anchor_url(锚片,可直接打开看)、' +
      'source(kind=auto 自动建 / manual 手动指定;storyboard_id·storyboard_number 截自哪一镜;start_s·dur_s 截取窗口)、' +
      'clip_duration_s、created_at、auto_rebuild(on=没锚时出视频会自动建一条)。' +
      'provenance=unrecorded 是本功能上线前建的锚,来源没有记录:inferred_source 只是按自动选镜规则推测,别当事实讲,让客户打开 anchor_url 看。' +
      'av_anchor_ref_enabled=false 表示本剧出视频不挂锚,锚存在也无影响。要摘锚用 clear_character_av_anchor。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/av-anchors`)),
  )
  server.tool(
    'clear_character_av_anchor',
    '摘掉某角色的定妆视频锚并停用自动建锚。免费。★必须客户确认后再调,先用 get_av_anchors 把锚的来源讲给客户。' +
      '后果两面都要讲清:①摘锚后含该角色的镜首帧恢复送达,不再因参考视频互斥被剥(尾帧仍按动作类型等常规规则判定,以重新报价的 frame_delivery 为准);' +
      '②台词镜的声线不再锚定锚片里的嗓音,只靠厂商按文字和首帧生成,跨镜声线可能有差异;长相改由定妆照/首帧锚定。' +
      '默认停用:之后出视频不再挂它,也不会自动重建。allow_auto_rebuild:true = 只清锚不停用(下次出视频平台自动重选一镜重建,首尾帧又会被剥),' +
      '也是停用后的恢复入口。这是解除引用不是删除:锚片文件不删,回执 unlinked 列出摘下的 URL(list_unlinked_assets 可查)。' +
      '已出的视频不受影响;摘完重新报价(quote_videos / quote_regenerate_shot_video)核对 frame_delivery 与 advisories。',
    {
      character_id: z.number().int().positive(),
      allow_auto_rebuild: z.boolean().optional().describe('true=只清锚、保持自动建锚(或恢复已停用的自动建锚);缺省=摘锚并停用'),
    },
    async ({ character_id, allow_auto_rebuild }) => jsonResult(await client.producePost(
      `/characters/${character_id}/av-anchor/clear`,
      allow_auto_rebuild !== undefined ? { allow_auto_rebuild } : {},
    )),
  )
  server.tool(
    'get_scenes',
    '读某一集的场景列表。免费。每条带 id、location(地点名)、time(时段)、has_image(场景图是否就绪)、status,' +
      '以及 variant_count(本场景的变体数)/ variants_with_image(其中已出图的数)——变体明细与要不要出见 get_scene_variants。' +
      '★分镜表导入(import_storyboard_table / bulk_import_storyboards)按场景头的地点与时段**逐字**绑定场景——写表前从这里抄 location / time,不用逐个调 get_scene_prompt。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/scenes`)),
  )
  server.tool(
    'get_assets',
    '读一部剧的全部资产聚合(角色/场景/道具/图片)。免费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/assets`)),
  )

  // ========== P1 · 任务进度 + 成本/预算 ==========
  server.tool(
    'get_jobs',
    '查一部剧的任务队列进度(出图/出视频/合成各阶段的 pending/processing/done/failed)。' +
      '异步生成后用它看进度。免费。' +
      '★整集出帧(generate_frames)是后台逐镜派发,被拒的镜不会出现在任务列表里——看响应的 frame_dispatch_rejections' +
      '(每镜 storyboard_id/frame_type/code/message)。code=ERA_USER_REF_CONFLICT 表示客户上传的定妆图被时代审核判冲突:' +
      '把 message 转告客户' + ALWAYS_ASK('allow_era_ref_conflict ') + ',客户确认后带 allow_era_ref_conflict=true 对那几镜 generate_shot_frame。重启后该列表清空。' +
      '★image_batches = 最近 24 小时的批量出图批次(含 cancel_images 取消的,status=cancelled)。' + VERBOSE_HINT,
    { drama_id: z.number().int().positive(), ...VERBOSE_ARG },
    async ({ drama_id, verbose }) => jobResult(await client.produceGet(`/dramas/${drama_id}/jobs`), verbose),
  )
  server.tool(
    'get_drama_bill',
    '本剧净费用账单(免费)。核账、回答「到底花了多少、钱花在哪、退了多少」时用它,别自己拼流水。' +
      '\n· totals / by_kind:每类 charged(扣费)、refunded(已退回)、net(净额)、charges/refunds(笔数)。' +
      '**net 才是花费**,与网页「本剧已花费」、get_budget_status 同源;charged 含失败后自动退回的空转,只用于核账。' +
      '\n· in_flight:已扣费、结果还没出的任务(平台是提交即扣、失败再退,没有单独的预扣)。' +
      '\n· rework.video:同一镜第 2 次起的成功出片计数(不证明浪费或失败);原因与图片费用用 get_cost_attribution 核验。旧统计出图不计(首帧/尾帧/best-of-N 候选本来就是同镜多张)。' +
      '\n· account_level:音色库克隆/设计/试听等**不属于任何一部剧**的语音扣费,单列、counted_in_drama=false,不计入本剧。' +
      '\n· available=false:账本暂时不可达,不给数字(不拿估算冒充),稍后重试。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/bill`)),
  )
  server.tool('get_cost_attribution','读取实际扣费与退款逐行归因。免费；净额仍以账本为准。图片和视频均显示任务、冻结输入版本、是否采用和明确登记的返工原因。未知和歧义不猜测；未采用不等于浪费。available=false 时没有可靠金额；complete=false 时明细有截断但 totals 是全额。历史 rework.video 只是重复成功出片的计数，不证明失败或浪费。',{drama_id:z.number().int().positive()},async({drama_id})=>jsonResult(await client.produceGet(`/dramas/${drama_id}/cost-attribution`)))
  server.tool('classify_cost_reason','按明确证据登记某一账本行原因，保留操作者和说明。免费，不改变任何扣费或退款；不能仅凭未采用、重试或报错就判为供应商失败。',{drama_id:z.number().int().positive(),ledger_id:z.number().int().positive(),category:z.enum(['normal_alternative','customer_change','platform_repair','provider_failure','unknown']),note:z.string().min(1).max(2000)},async({drama_id,ledger_id,category,note})=>jsonResult(await client.producePost(`/dramas/${drama_id}/cost-attribution/${ledger_id}/reason`,{category,note})))
  server.tool(
    'get_cost_estimate',
    '查一部剧的整体成本(点数):已花费 + 还没做的部分的待花费区间 + 分类明细。免费。' +
      'already_spent_points 与 get_budget_status 的 spent、网页「本剧已花费」同源(平台扣费账本净额,已减退款),是同一个数。' +
      'spent_source=usage_mirror 表示账本暂不可达、回退到本地镜像(偏少,不含文本/配乐),向客户报数时须注明,稍后重试即恢复;spent_note 是口径说明。' +
      'breakdown 各行 done_points 之和 = already_spent_points:账本分不出文本用在改写/拆镜/补全/提取哪一步,' +
      '文本已花费合计只在 kind=text_spent 一行(text / text_rewrite 行的 done_points 恒为 0,别报成「文本没花钱」;回退时没有 text_spent 行);' +
      '配乐、声音克隆等没有单列预估的类别在 other_spent(note 列出构成)。total = 已花费 + 待花费。' +
      '★同样不含账号级语音(音色库克隆/设计/试听),核账用 get_drama_bill。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/cost-estimate`)),
  )
  server.tool(
    'get_budget_status',
    '查一部剧的预算状态(预算/已花费/剩余)。免费。' +
      'spent 与网页「本剧已花费」同源(平台扣费账本净额,已减退款),by_kind 为按类分项(ai_image/ai_video/ai_text/ai_music/tts_local…)。' +
      'spent_source=usage_mirror 表示账本暂不可达、回退到本地镜像(偏少,不含文本/配乐),向客户报数时须注明。' +
      '★不含账号级语音扣费:音色库克隆、音色设计、音色试听不属于任何一部剧,只记在账号账单里——' +
      '客户问「一共花了多少」时要说明这部分另计,不要把 spent 当成全部费用。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/budget-status`)),
  )

  // ========== 一键出片开场方案(2026-10-15)==========
  server.tool(
    'get_production_menu',
    '★开场第二步(免费·只读·不需要剧号):按客户的基本视频参数,返回**当前可用**的三档模型套餐(省钱/标准/高品质)。' +
      '每档给:图片模型+视频引擎+分辨率、效果说明(effect)、实时预估(estimate:每集与全剧的 typical 通常花费与 upper 上界,breakdown 分项)、' +
      'warnings(所选模型近期繁忙/失败偏多)、substitutions(本档首选模型暂不可用、退到后备组合的原因)。' +
      '某档 available=false 表示该档模型当前都不可用(unavailable_reason 说明),别推荐它。' +
      'estimate=null 表示价格服务暂时取不到实时单价——如实告诉客户「暂时估不出」,别自己编数字。' +
      'estimate 已含文本步(剧本改写、拆镜、分镜补全,按每镜约 360 点估,breakdown 的 text 项)。' +
      '走火山视频引擎(Seedance)的组合还含首次人像核验费(breakdown 的 kyc 项 = 角色数 × 单价,每个出镜角色只收一次,不乘 1.2;角色数按 assets.characters 估,知道就传)。' +
      'not_included 列出不在预估里的花费(配音配乐、质检重出与审核拒绝后的重出),一并讲给客户;质检重出不进上界,由「自动追加」额度兜底。' +
      '★建议预算:每档 recommended_budget = (该档 estimate.total.upper − breakdown 的 text 项) × 1.2 + text 项(文本不放大);菜单的 recommended_overrun_pct=30 是建议的追加档位。' +
      '向客户**默认建议**「预算 = recommended_budget、追加 30%」(budget_advice 是现成的说法),说明这只是建议,预算与追加比例由客户决定(追加可选 0/10/20/30/50)。' +
      '★**镜结构要传**:短镜多的片子(每镜 2~3 秒)只给分钟数会严重少报——视频按单镜计费,短于引擎最低计费秒数的镜按最低秒数计' +
      '(Seedance 与 MiniMax H3 4 秒、可灵 4.0 3 秒、WAN 3.0 2 秒)。建剧前问清或按剧本估出每集大约几镜,传 shots_per_episode(或 avg_shot_sec);' +
      '传了之后 estimate.video_billing 给出平均镜长、该引擎最低计费秒数与单镜点数,breakdown 的 video 项说明里写明短镜怎么计,一并讲给客户。不传仍按每镜约 5.3 秒折算。' +
      'availability 是全部模型对该题材的实时可用性(由管理控制台开关决定、随时可能变,专业客户自选模型时用,unavailable 的不能选;unavailable 项带 customer_note 与 expected_until,原样转告客户,别自己编原因或日期)。' +
      '★专业客户自选模型:带 custom(图片模型+视频引擎+分辨率)再调一次,返回体多一个 custom(可用性+实时预估);把 custom.estimate 讲给客户,确认时把 custom.estimate.total.upper 作为 expected_total_upper 原样带回。' +
      '★「历史上多少剧会用到追加」平台目前不提供:**不许**自己估一个比例或数字给客户;客户问追加会不会用到,只说明追加额度用于兜底质检重出、审核拒绝后的重出,用不到不扣。' +
      '★题材 content_class 决定可用性:同一引擎可能动漫可用、写实真人暂不可用——按剧情实际画面选,别为了用某个模型改题材。',
    {
      content_class: z.enum(['realistic_human', 'stylized', 'product']).describe('题材:realistic_human 写实真人 / stylized 动漫·风格化 / product 产品·空镜'),
      episodes: z.number().int().min(1).max(200).describe('集数'),
      minutes_per_episode: z.number().positive().max(30).describe('每集时长(分钟);不传 shots_per_episode / avg_shot_sec 时按每镜约 5.3 秒折算镜数'),
      shots_per_episode: z.number().int().min(1).max(500).optional().describe('每集预计镜数。知道大概镜数就传(短镜多的片子尤其要传):平均镜长 = 每集秒数 ÷ 镜数,短于引擎最低计费秒数的镜按最低秒数估价'),
      avg_shot_sec: z.number().min(0.5).max(60).optional().describe('平均镜长(秒)。只知道镜长不知道镜数时传它,镜数 = 每集秒数 ÷ 平均镜长;与 shots_per_episode 同传则两者都按传的值'),
      aspect_ratio: z.string().optional().describe('画幅,如 9:16 / 16:9(只影响视频报价)'),
      assets: z.object({
        characters: z.number().int().min(0).max(100).optional(),
        scenes: z.number().int().min(0).max(200).optional(),
        props: z.number().int().min(0).max(200).optional(),
      }).optional().describe('资产图粗估的数量假设(默认 6 角色/8 场景/6 道具),知道大概数量就传,预估更准'),
      custom: z.object({
        image_model: z.string(),
        video_engine: z.string(),
        video_resolution: z.enum(['480p', '720p', '1080p']).optional(),
      }).optional().describe('专业客户自选的一组模型:传了就额外返回 custom 预览(可用性 + 实时预估),确认自选组合前必须先拿到它讲给客户'),
    },
    async (args) => jsonResult(await client.producePost('/production-menu', args)),
  )
  server.tool(
    'confirm_production_plan',
    '★开场最后一步:把客户**明确同意**的整份方案写进本剧(免费)。写入图片模型/视频引擎/分辨率/预算,并记录题材、执行模式、自动追加上限与确认快照。' +
      '调用前必须把汇总完整讲给客户:所选套餐与效果、全剧预估(通常值与上界)、执行模式、预算、追加比例,以及「追加只在预算用完后才动用、到硬上限会停下来问」——客户点头才传 customer_confirmed:true。' +
      '★预算与追加默认建议 budget_points=该档 recommended_budget(不含文本的上界×1.2+文本)、overrun_pct=30(质检重出由追加兜底);客户另定就按客户的数传。' +
      '托管环节同一镜重出帧最多 3 轮、重出视频最多 3 次,到上限回 409 AUTOPILOT_SHOT_REGEN_LIMIT,要停下问客户。' +
      '★确认后平台在每次收费派发前复核:①本剧模型对本剧题材仍可用,否则 409 MODEL_UNAVAILABLE;②报价上界+已花 ≤ 预算×(1+追加%),否则 402 BUDGET_WOULD_EXCEED(都未扣费)。' +
      '被拦就停下问客户,别自己换模型、别自己调预算。' +
      '★执行模式会改变 agent 与审查闸的行为(托管灰度 AUTOPILOT_DRAMAS 内的剧):一键 auto 全部环节托管、混合 custom 按 stage_control 逐环节托管、专业 pro 每步客户把控。' +
      '托管环节里白名单内的启发式 error 可带 auto_acknowledge:true 放行,其余自修(每层最多 max_fix_rounds 轮,默认 3)后仍不过就暂停问客户;服务端写决策日志(get_autopilot_log)。' +
      '确认后先调 get_production_plan 读 autopilot.instructions 照它执行。' +
      '★选套餐要带 expected_combo(该档 combo 原样)与 expected_total_upper:确认的必须是客户看到的那组模型与预估。' +
      '★自选组合(custom)要先调 get_production_menu 带同一组 custom 拿到预估讲给客户,确认时带 expected_total_upper=custom.estimate.total.upper;没带或重算后涨幅超 5% ⇒ 409 CUSTOM_ESTIMATE_UNCONFIRMED(未写入),返回体里有最新预估,讲给客户同意后带新值再确认。' +
      '409 PACKAGE_CHANGED = 菜单返回后该档换了组合或预估明显上涨,返回体里有新的组合与预估,重新讲给客户、同意后带新值再确认;' +
      '409 PACKAGE_UNAVAILABLE / MODEL_UNAVAILABLE = 确认这一刻该模型不可用了,重新 get_production_menu 让客户改选。403 PRODUCTION_PLAN_NOT_OPEN = 本剧未开放(灰度),照原流程逐步确认。',
    {
      drama_id: z.number().int().positive(),
      customer_confirmed: z.literal(true).describe('客户已听完汇总并明确同意(必须为 true;不许替客户确认)'),
      content_class: z.enum(['realistic_human', 'stylized', 'product']),
      package_key: z.enum(['economy', 'standard', 'premium']).optional().describe('选菜单里的一档;与 custom 二选一'),
      expected_combo: z.object({
        image_model: z.string(),
        video_engine: z.string(),
        video_resolution: z.string(),
      }).optional().describe('选 package_key 时必填:把 get_production_menu 里该档的 combo 原样传回。确认这一刻若该档已换成别的组合,平台回 409 PACKAGE_CHANGED、不写入'),
      expected_total_upper: z.number().positive().optional().describe('客户看到的全剧预估上界:选套餐时为该档 estimate.total.upper,自选组合时为 custom.estimate.total.upper(自选时必填)。重算后涨幅超过 5% 会 409'),
      assets: z.object({
        characters: z.number().int().min(0).max(200).optional(),
        scenes: z.number().int().min(0).max(200).optional(),
        props: z.number().int().min(0).max(200).optional(),
      }).optional().describe('调 get_production_menu 时传过 assets 就原样再传一次,否则按默认数量重算的预估对不上客户看到的'),
      custom: z.object({
        image_model: z.string(),
        video_engine: z.string(),
        video_resolution: z.enum(['480p', '720p', '1080p']).optional(),
      }).optional().describe('专业客户自选模型(须在 get_production_menu 的 availability 里是可用的;先带同一组 custom 调 get_production_menu 拿预估);与 package_key 二选一'),
      execution_mode: z.enum(['pro', 'auto', 'custom']).describe('pro 每步客户把控 / auto 一键出片 / custom 按环节选托管'),
      stage_control: z.object({
        script: z.enum(['customer', 'agent']), storyboards: z.enum(['customer', 'agent']), assets: z.enum(['customer', 'agent']),
        frames: z.enum(['customer', 'agent']), videos: z.enum(['customer', 'agent']), compose: z.enum(['customer', 'agent']),
      }).optional().describe('execution_mode=custom 时必填:每个环节 customer(客户把控)或 agent(托管)'),
      budget_points: z.number().int().positive().optional().describe('预算(点)。auto / custom 必填(客户授权 agent 自主花费的上限);默认建议所选档的 recommended_budget(不含文本的上界×1.2+文本),由客户决定'),
      overrun_pct: z.union([z.literal(0), z.literal(10), z.literal(20), z.literal(30), z.literal(50)]).optional().describe('自动追加上限(%),不传按 0。硬上限 = 预算 × (1 + 本值/100)。默认建议 30(菜单 recommended_overrun_pct,兜底质检重出),由客户决定'),
      max_fix_rounds: z.number().int().min(0).max(5).optional().describe('托管环节每层最多自修几轮(默认 3);到上限仍有问题就暂停、汇总问客户'),
      episodes: z.number().int().min(1).max(200),
      minutes_per_episode: z.number().positive().max(30),
      shots_per_episode: z.number().int().min(1).max(500).optional().describe('调 get_production_menu 时传过就原样再传一次,否则重算的预估对不上客户看到的'),
      avg_shot_sec: z.number().min(0.5).max(60).optional().describe('同上:调 get_production_menu 时传过就原样再传'),
    },
    async ({ drama_id, ...body }) => jsonResult(await client.producePost(`/dramas/${drama_id}/production-plan`, body)),
  )
  server.tool(
    'get_production_plan',
    '查本剧已确认的开场方案(免费)。返回方案快照、当前模型、models_unavailable_now(本剧模型此刻已不可用时非空——出图/出视频前要先问客户怎么办)、' +
      'budget(含 hard_cap 硬上限、overrun_in_use 是否已在动用追加额度)。confirmed=false 表示还没确认过方案。' +
      '★budget.overrun_in_use 变成 true 时主动告诉客户「预算已用完、正在动用追加额度,还剩 cap_remaining 点」。' +
      '★autopilot = 执行模式下发给你的那一份:instructions(照它执行的总纲)、stage_control(每个环节归客户还是托管)、max_fix_rounds、' +
      'default_decisions(托管环节遇到选择照表执行,不问客户)、never_auto_actions(任何模式都要客户同意)、auto_ack_codes / never_auto_ack_codes(审查 error 能不能自动放行)。' +
      'enabled=false 表示托管还没对本剧开放,一律按专业模式执行。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/production-plan`)),
  )
  server.tool(
    'get_autopilot_log',
    '一键 / 混合模式的托管决策日志与交付报告(免费·只读)。日志由**服务端**在审查、审查闸、质检提交时写入——你自报的「修了几轮、放行了什么」不算数,以这里为准。' +
      '返回 pending_questions(必须客户决定的问题:不在自动放行白名单、或自修已到上限;每条带集号、环节、blocking 码与原因)、' +
      'report(交付报告:budget 花费与硬上限、layers 每集每层自修轮数与最后一次审查/质检结论、auto_acknowledged 自动放行了什么、leftovers 遗留瑕疵)、entries(最近 200 条原始记录)。' +
      '★pending_questions 非空就暂停,把它们**汇总后一次性**问客户(别一条一条问),客户答复前别往那一层下游推;客户同意照现状继续 → 下一步带 acknowledge_review:true。' +
      '★每条 pending_questions 带 next_steps(可选下一步:action 修法/tools 所用工具/estimated_points 预估点数/risk 风险/recommended 平台推荐项):原样摆给客户选;estimated_points=null 的项选定后先调 quote_tool 报价,changes_customer_content=true 的项必须客户点头。' +
      '★出完片调一次,把 report 讲给客户:花了多少、每层自修几轮、自动放行了哪些启发式问题、还留着哪些瑕疵。交付验收 confirm_delivery_acceptance 只能客户本人确认。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/autopilot-log`)),
  )

  // ========== P1 · 整集配音(成片前的强制音频步)==========
  server.tool(
    'assign_voices',
    '★给本集所有角色分配音色(配音导演 agent 按性别/性格/年龄/角色定位+项目语言选)。' +
      'voiceStyle 不是提取时自动填的——不分配,generate_tts 就没音色。文本步(LLM)后付。' +
      '已用 set_character_voice 绑了客户自己授权音色的角色会被锁定、不会被改成别的音色。' +
      '后台异步,轮询 get_pipeline_status:assign_voices=done 即完成,再 generate_tts。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/assign-voices`)),
  )
  server.tool(
    'generate_tts',
    '给整集所有对白批量配音(TTS)。成片前的音频步——不配音成片会缺对白。前置:先 assign_voices 给角色分配音色。后台异步,按用量后付不欠费。' + VIDEO_QC_HINT,
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/tts`)),
  )

  // ========== P1 · MV 子流程(project_type=mv 专用)==========
  server.tool(
    'set_mv_lyrics',
    'MV 项目:设置歌词(整曲音频另在建剧时传)。免费。之后 generate_mv_story → generate_mv_script。',
    { drama_id: z.number().int().positive(), lyrics: z.string().min(1).describe('歌词全文') },
    async ({ drama_id, lyrics }) => jsonResult(await client.producePost(`/dramas/${drama_id}/mv/lyrics`, { lyrics })),
  )
  server.tool(
    'generate_mv_story',
    'MV 项目:据歌词 AI 编一个 MV 故事线。后台/同步,按用量后付。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/mv/story`)),
  )
  server.tool(
    'generate_mv_script',
    'MV 项目:据歌词+故事写首集可拍剧本(写 scriptContent)。之后走标准 extract_assets → 分镜 → …。按用量后付。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/mv/script`)),
  )
  server.tool(
    'get_mv',
    'MV 项目:读歌词/故事/剧本当前状态。免费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/mv`)),
  )
  // ---- MV AI 作曲:客户没有现成歌曲时,用本剧歌词生成带人声的整曲 ----
  server.tool(
    'suggest_mv_song_styles',
    'MV 项目·AI 作曲第 1 步:读本剧已存的歌词(先 set_mv_lyrics),给 3 套曲风方案(name/why/bpm/vocal/prompt)。' +
      '不出歌,只花一次少量文本 LLM 费。把方案讲给用户挑,用户可以改 prompt;挑定后 quote_mv_song 报价。' +
      '仅在客户**没有**现成歌曲时用;有歌就让客户上传整曲。灰度中:未开放的剧返回 403 feature_disabled。',
    {
      drama_id: z.number().int().positive(),
      hint: z.string().max(300).optional().describe('用户对曲风的偏好(可选),如「想要男女对唱」'),
    },
    async ({ drama_id, hint }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/mv/song/styles`, hint ? { hint } : {})),
  )
  server.tool(
    'quote_mv_song',
    'MV 项目·AI 作曲第 2 步:报价(免费)。总点数 = candidates × 单首价;返回 quote_id(15 分钟有效、一次性)。' +
      '⚠️ 拿 quote_id 调 generate_mv_song(candidates 必须一致)' + MODE_DECIDES('报价确认') + '(派发前平台按整单报价过预算预检,超出硬上限回 402、未扣费)' + '。',
    {
      drama_id: z.number().int().positive(),
      candidates: z.number().int().min(1).max(3).describe('出几首候选对比(1~3),每首单独计费'),
    },
    async ({ drama_id, candidates }) =>
      jsonResult(await client.produceGet(`/dramas/${drama_id}/mv/song/quote?candidates=${candidates}`)),
  )
  server.tool(
    'generate_mv_song',
    'MV 项目·AI 作曲第 3 步(扣费):用本剧歌词 + 选定的曲风描述生成 candidates 首带人声的整曲候选,后台跑约 1~2 分钟。' +
      '必须带 quote_mv_song 拿到的 quote_id。lyrics_rights_confirmed 必须是 true,且**只能在用户明确表示拥有这份歌词的使用权利后**才传 true' +
      '(拿别人已发表歌曲的歌词生成属于未经授权的翻唱),不要替用户确认。生成的歌末尾带约 1 秒的 AI 生成标识音。' +
      '完成后 get_mv_song 看候选与唱词质检,再 select_mv_song 选定。',
    {
      drama_id: z.number().int().positive(),
      style_prompt: z.string().min(1).max(2000).describe('曲风描述:suggest_mv_song_styles 返回的某套 prompt(可改)'),
      style_name: z.string().max(60).optional().describe('方案名,用于区分候选'),
      candidates: z.number().int().min(1).max(3),
      quote_id: z.string().describe('quote_mv_song 返回的 quote_id'),
      lyrics_rights_confirmed: z.boolean().describe('用户确认拥有歌词使用权利后才传 true'),
    },
    async ({ drama_id, style_prompt, style_name, candidates, quote_id, lyrics_rights_confirmed }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/mv/song`, {
        style_prompt, candidates, quote_id, lyrics_rights_confirmed,
        ...(style_name ? { style_name } : {}),
      })),
  )
  server.tool(
    'get_mv_song',
    'MV 项目·AI 作曲:查进度与本剧已生成的候选(免费)。candidates[].qc 是唱词质检摘要(字错率 / 疑似没唱的段落),' +
      '只是提示——转写对歌声有误差,请让用户试听 file_url 后再选;bound=true 是当前绑定的整曲;' +
      'lyrics_match=false 表示这首是按修改前的歌词生成的,不能再选(select_mv_song 会拒),要用当前歌词重新生成。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/mv/song`)),
  )
  server.tool(
    'select_mv_song',
    'MV 项目·AI 作曲第 4 步(免费):把某首候选设为本 MV 的整曲,并按本剧歌词自动对轴(之后 generate_mv_story / generate_mv_script 照常走)。',
    {
      drama_id: z.number().int().positive(),
      track_id: z.number().int().positive().describe('get_mv_song 返回的 candidates[].track_id'),
    },
    async ({ drama_id, track_id }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/mv/song/select`, { track_id })),
  )

  // ========== P1 · 资产精修(提取后改设定再出图)==========
  server.tool(
    'update_character',
    '改角色设定(名字/外貌/年龄段/族裔/性别/性格/戏份/档案锁定)。改后需重出定妆图/相关图。' +
      '本身免费;改了外貌(appearance 真的变了)' + SETTING_LINT_AUTO_HINT + ';只改 profile_locked 等其它字段不触发。' +
      '★profile_locked=1:客户确认外观后锁定档案,后续 AI 提取不再覆盖外貌/性格/描述——外貌锚着定妆图与人脸锁定,被覆盖=全片换脸;确认满意即锁,要再改先传 0 解锁。',
    {
      character_id: z.number().int().positive(),
      name: z.string().optional(),
      description: z.string().optional(),
      appearance: z.string().optional().describe('外貌描述'),
      age_stage: z.string().optional(),
      ethnicity: z.string().optional(),
      gender: z.string().optional(),
      personality: z.string().optional(),
      role: z.string().optional(),
      profile_locked: z.number().int().min(0).max(1).optional().describe('1=锁定档案(AI 提取不再覆盖外貌/性格/描述,防定妆图换脸);0=解锁'),
    },
    async ({ character_id, ...fields }) => jsonResult(await client.producePut(`/characters/${character_id}`, fields)),
  )
  server.tool(
    'delete_character',
    '删除一个角色(提取误建/合并时用)。免费。',
    { character_id: z.number().int().positive() },
    async ({ character_id }) => jsonResult(await client.produceDelete(`/characters/${character_id}`)),
  )
  server.tool(
    'update_scene',
    '改场景设定(地点/时段/物理地点归并键/时代契约),以及**场景图的出图提示词正文**(image_prompt)。免费(纯文本写库)。' +
      '★场景名就是 location;氛围、描述写进 image_prompt。改 time_of_day 后 import_storyboard_table 按「地点+时段」绑场景就能对上。' +
      '★场景图不满意时,改 image_prompt 才是直接手段——只改地点/时段是让平台重拼,拧不过来;' +
      '改前先用 get_scene_prompt 读现值,改完用 regenerate_scene_image 重出这一场的图。' +
      '★场景图变了不会自动重出已生成的镜头帧:那些帧仍拿旧场景图当背景锚,要跟上得逐镜重出。',
    {
      scene_id: z.number().int().positive(),
      location: z.string().optional().describe('场景地点(即场景名),如「内景 · 地点」'),
      physical_location: z.string().min(1).max(120).optional()
        .describe('物理地点归并键:同一地点的不同写法填同一个键,平台按它认作同一处。与 location 同传时以它为准'),
      time_of_day: z.string().optional().describe('时段,写入后 get_scene_prompt 的 time 读回同值'),
      image_prompt: z.string().optional()
        .describe('这一场**空景图**的提示词正文(全量覆盖本场现值)。★先 get_scene_prompt 读现值再改;★写空景——这张是场景基板,画面里不该有人物(人物由镜头帧那层注入)。出图时平台会在正文之上再拼画风块、空景约束与时代锁,不必你写'),
      era_contract: z.object({
        era: z.string().describe('modern / republican / historical / fantasy / surreal(也收中文「现代 / 民国 / 古代 / 仙侠 / 超现实」)'),
        positive: z.array(z.string()).optional().describe('本场额外的正向约束(可留空,平台自带该档基线)'),
        negative: z.array(z.string()).optional().describe('本场额外的禁止项(可留空)'),
      }).nullable().optional()
        .describe('**本场**的时代契约,非空时**压过**集级契约(set_era_contract 设的那条)。'
          + '只在这一场要破例时才填——例如奇幻世界里插一场现代回忆。'
          + '传 null 清空本场覆写、回到跟随集级。整集统一的时代**不要**逐场填,用 set_era_contract 设一次即可'),
    },
    async ({ scene_id, ...fields }) => jsonResult(await client.producePut(`/scenes/${scene_id}`, fields)),
  )
  server.tool(
    'set_era_contract',
    '设**本集**的时代契约(免费,纯文本写库)。★这是唯一压得过视觉锁的时代机制——'
      + '古装/民国/仙侠类项目**出图前必设**,不设的话平台只能靠提示词正文堆字对抗,'
      + '时代错乱(现代物件混进古代画面、仙境被画成写实古代)基本都是这里空着导致的。\n'
      + '五档怎么选:\n'
      + '· modern —— 现代/当代都市。不确定时用这档。\n'
      + '· republican —— 民国、二十世纪早期。\n'
      + '· historical —— 可考据的历史朝代;这档会要求画面向**考据写实**靠拢。\n'
      + '· fantasy —— ★仙侠/奇幻/仙境:修真世界、妖灵化形一类**非写实**的东方奇幻。'
      + '这类项目**别填 historical**——那档要求考据写实,会把发光灵气、悬浮地貌、非人化形'
      + '一并判成「不合时代」,把画面往写实古代拽。'
      + '★这档基线默认要求「浮空地形 / 云海 / 发光植物」等仙侠奇观;非仙侠的奇幻(拟人动物、童话森林等)不想要哪项,'
      + '就写进 negative(如 floating islands / 云海),基线里对应那项会被去掉(get_era_contract 的 baseline_suppressed 可核对)。\n'
      + '· surreal —— ★现代 + 超现实:当代都市里有作者设定的超现实元素(超现实人体、都市异象)。'
      + '基线同 modern;把超现实设定逐条写进 positive,它们被当作世界观正典、审计不判时代冲突;'
      + '其中描述人物身体的设定适用于画面里每个人(含无参考的路人与人群),描述环境的只作用于世界。这类项目**别填 fantasy**——那档写死东方仙侠并禁当代服装。\n'
      + '★设完不会自动重出已生成的图:要让画面跟上,得再调 generate_frames / regenerate_scene_image。'
      + '★某一场要破例,用 update_scene 的 era_contract 单独覆写(场级压过集级)。',
    {
      episode_id: z.number().int().positive(),
      era: z.string().nullable()
        .describe('modern / republican / historical / fantasy / surreal(也收中文「现代 / 民国 / 古代 / 仙侠 / 超现实」)。传 null 清空本集契约'),
      positive: z.array(z.string()).optional()
        .describe('额外的正向约束(可留空,平台自带该档基线)。写世界观独有的东西,别重复该档已有的常识。' +
          '★只写世界观层面的约束(整体设定、规则、风貌),别写具体的生物、天体、物件:positive 会被注入本集**每一张**空景基板,' +
          '写进一个具体元素,连回忆场景、不同时段的场景基板都会画出它;具体元素写进出现它的那几镜的分镜'),
      negative: z.array(z.string()).optional()
        .describe('额外的禁止项(可留空)。写该档基线没覆盖、但本项目必须禁的东西。'
          + 'fantasy 档:点名浮空地形 / 云海 / 发光植物中的哪项,基线就不再要求那项'),
    },
    async ({ episode_id, ...rest }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/era-contract`, rest)),
  )
  server.tool(
    'match_color_lut',
    '按客户的**色调参考图**生成匹配的整片调色表(3D LUT .cube)——客户说「照这张图/这段视频的色调调」却没有现成 .cube 时用。免费、不调模型、不重出视频。' +
      '做法:把本剧若干镜头首帧与参考图转到 Lab 色彩空间,按均值/标准差做色彩迁移,烘焙成 17 或 33 阶 .cube,传到平台并登记为你本人的调色表。' +
      '步骤:先 upload_image(参考图,kind=image) 拿 image_url → 本工具 → 把返回的 lut_url 填 update_project_settings(color_lut),或直接带 apply:true 写入本剧。' +
      '参考视频:先截一帧有代表性的画面当参考图。返回 delta_e_before / delta_e_after(本剧帧与参考的整体色差,套表前/后),after 明显小于 before 才说明在往参考靠;' +
      '客户嫌太猛就调低 strength 重生成(每次都是新地址,旧的不影响)。本剧须已有镜头首帧(先 generate_frames);只收平台上本人上传的参考图,外部链接不收。' +
      '★生效时机同 color_lut:下次 compose_episode / rerender_episode 生效,已烤旧调色的合成片会自动作废(有口型片的集除外)。',
    {
      drama_id: z.number().int().positive(),
      reference_image_url: z.string().url().describe('参考图地址(upload_image 返回的 image_url;外部链接不收)'),
      strength: z.number().min(0).max(1).optional().describe('迁移强度 0~1,默认 0.8(1=完全贴参考色调,0=不变)'),
      lut_size: z.union([z.literal(17), z.literal(33)]).optional().describe('LUT 阶数,默认 33(更细);17 更小更快'),
      storyboard_ids: z.array(z.number().int().positive()).min(1).max(12).optional()
        .describe('用哪些镜头的首帧统计本剧现有色调(1~12 个,须属本剧且有首帧);不传=自动从本剧均匀取 8 张'),
      apply: z.boolean().optional().describe('true=生成后直接写入本剧 color_lut;默认 false 只返回 lut_url'),
    },
    async ({ drama_id, ...fields }) => {
      const payload = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
      return jsonResult(await client.producePost(`/dramas/${drama_id}/color-lut/match`, payload))
    },
  )
  server.tool(
    'get_drama_logo',
    '读本剧的成片台标设置(图片地址 / 宽度 / 位置 / 边距 / 不透明度)。免费。null = 没设台标。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/logo`)),
  )
  server.tool(
    'set_drama_logo',
    '设置本剧成片的图片台标(角标 logo),终拼时叠在全片字幕之上、整片可见。免费、不重出视频。'
      + '先 upload_image 上传台标(建议透明底 PNG)拿到 URL 再传 src——★只收本人经 upload_image 上传的平台地址,外部链接 400。'
      + '尺寸/边距按 720p 高度基准、渲染时按成片高度等比缩放'
      + '(例:1080×1920 竖屏要宽约 260px → width≈98)。默认常驻全片;给 end_s(可带 start_s / fade_s)则只在该时段出现并淡入淡出。'
      + '改完 compose_episode / rerender_episode 生效。传 logo:null 清除台标。文字角标(书法片名/署名)用 set_drama_watermark。',
    {
      drama_id: z.number().int().positive(),
      src: z.string().url().optional().describe('台标图片 URL(http/https,upload_image 返回的地址)'),
      width: z.number().int().min(8).max(400).optional().describe('宽度 px(720p 基准),默认 90;高按原图比例'),
      opacity: z.number().min(0).max(1).optional().describe('不透明度 0–1,默认 0.85'),
      gravity: z.enum(['NorthEast', 'NorthWest', 'SouthEast', 'SouthWest']).optional().describe('角落:NorthEast 右上(默认)/ NorthWest 左上 / SouthEast 右下 / SouthWest 左下'),
      margin_x: z.number().int().min(0).max(200).optional().describe('距左右边 px(720p 基准),默认 14'),
      margin_y: z.number().int().min(0).max(200).optional().describe('距上下边 px(720p 基准),默认 14'),
      ...WM_TIMING_FIELDS,
      logo: z.null().optional().describe('传 null 清除台标(此时别传 src)'),
    },
    async ({ drama_id, ...fields }) => {
      const payload = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
      return jsonResult(await client.producePut(`/dramas/${drama_id}/logo`, payload))
    },
  )
  server.tool(
    'get_drama_watermark',
    '读本剧成片的片角文字角标(title 片名 / handle 署名)与图片台标的当前设置。免费。各项 null = 没设。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/watermark`)),
  )
  server.tool(
    'set_drama_watermark',
    '设置本剧成片的**片角文字角标**:title(片名,默认毛笔楷 brush、竖排、右上角)与 handle(署名/账号,默认得意黑 gothic、横排、左下角)。' +
      '终拼时叠在画面与字幕之上(全剧每集成片都带),免费、不重出视频,下次 compose_episode / rerender_episode 生效。' +
      '例:右下角横排书法片名、只在开头 5 秒出现并淡入淡出 → title={text:片名, font:\'brush\', vertical:false, gravity:\'SouthEast\', end_s:5, fade_s:0.5}。' +
      '不给 end_s = 常驻全片。只传要改的那一项,另一项不动;传 null 清除该项。' +
      '★区别:这是**叠在画面上的角标**(不占时长);set_episode_poster_card / 片头卡(cover_card_default)是**接在片头/片尾的独立画面**;' +
      'set_shot_name_card 是某一镜的人物名牌;图片 logo 用 set_drama_logo。' +
      '尺寸/边距按 720p 高度基准、渲染时按成片高度等比缩放。',
    {
      drama_id: z.number().int().positive(),
      title: WM_TEXT_ELEMENT.nullable().optional().describe('片名角标;null 清除'),
      handle: WM_TEXT_ELEMENT.nullable().optional().describe('署名/账号角标;null 清除'),
    },
    async ({ drama_id, title, handle }) => {
      const payload: Record<string, unknown> = {}
      if (title !== undefined) payload.title = title
      if (handle !== undefined) payload.handle = handle
      return jsonResult(await client.producePut(`/dramas/${drama_id}/watermark`, payload))
    },
  )
  server.tool(
    'get_era_contract',
    '读本集的时代契约现值 + 各场的场级覆写清单 + 五个可选档位的用途说明。免费。'
      + '改之前先读一次:能看清「集级设的是哪档、哪几场被单独覆写过」,避免整集统一的时代被逐场填乱。'
      + '★era_contract 为 null 就是**没设**——古装/仙侠项目看到 null 应当先 set_era_contract 再出图。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) =>
      jsonResult(await client.produceGet(`/episodes/${episode_id}/era-contract`)),
  )
  server.tool(
    'get_scene_prompt',
    '读某一场**场景图(空景基板)**的提示词正文,供直接微调后用 update_scene 的 image_prompt 写回。免费。' +
      '★逐场按需:改哪场读哪场(整集列表 get_scenes 是纯资产视图,不含提示词)。' +
      '★这是场景表里的正文层;出图时平台还会在其上拼画风块、空景约束与时代锁(不在此处,也无需你写)。' +
      '回执的 has_image 说明这一场是否已有图。',
    { scene_id: z.number().int().positive() },
    async ({ scene_id }) => jsonResult(await client.produceGet(`/scenes/${scene_id}/prompt`)),
  )
  server.tool(
    'quote_scene_lighting_ref',
    '给某个场景补一张打光参考图的报价(免费,不出图)。打光参考图=只复现该场景光线、不当身份参考的图:' +
      '新版是无身份光照探针(中性灰背景上两只哑光标定球,不含任何人物),平台尚未对该剧切换新版时仍是中性人脸特写;' +
      '报价返回的 note 会说明本剧这次出的是哪一种。近景/特写镜看不到场景图时靠它统一光线。场景缺它时(例如上传了新场景图后)才需要补;' +
      '有宽景镜但还没出首帧的场景不必补(宽景镜出帧时平台自动派生)。不够格时返回 400 并说明原因。' + CONFIRM_HINT,
    { scene_id: z.number().int().positive() },
    async ({ scene_id }) => jsonResult(await client.producePost(`/scenes/${scene_id}/lighting-ref/quote`)),
  )

  server.tool(
    'generate_scene_lighting_ref',
    '按报价补这一场的打光参考图(后台出图,按用量扣点)。完成后 get_scenes 里该场景的打光参考图字段会有值。',
    { scene_id: z.number().int().positive(), quote_id: z.string().describe('来自 quote_scene_lighting_ref') },
    async ({ scene_id, quote_id }) => jsonResult(await client.producePost(`/scenes/${scene_id}/lighting-ref/generate`, { quote_id })),
  )

  server.tool(
    'quote_regenerate_scene_image',
    '单场景图重出的报价(免费,不出图)。返回 estimated_points(上界)/typical_points,含场景图一张,' +
      '以及换图后平台会不会自动派生一张打光参考图(lighting_ref.will_generate,给近景镜统一光线,同样扣点)。' +
      '拿到 quote_id 后传给 regenerate_scene_image。' + CONFIRM_HINT,
    { scene_id: z.number().int().positive() },
    async ({ scene_id }) => jsonResult(await client.producePost(`/scenes/${scene_id}/image/regenerate/quote`)),
  )

  server.tool(
    'regenerate_scene_image',
    '按当前提示词重出**这一场**的场景图(改完 image_prompt 让画面跟上)。图片步,按用量后付不欠费。' +
      '★先调 quote_regenerate_scene_image 拿报价、把点数告诉客户,再带 quote_id 调本工具:' +
      '换了场景图后,没有可用宽景镜首帧的场景平台会自动再出一张打光参考图(另扣一张图的点数),报价里已含。' +
      '★覆盖式:出好后本场旧图被换掉(要留档先 get_scene_prompt/资产列表拿旧图 URL)。' +
      '★已生成的镜头帧不会自动跟着重出——它们仍拿旧场景图当背景锚,要跟上得逐镜重出。' +
      '★与 generate_scene_images 的区别:那个是整剧批量、只补**缺图**的场景,已有图的一律跳过;' +
      '这个是单场景强制重出。客户自己上传过的场景图也会被覆盖,先确认是不是要保留。' +
      '★episode_id 通常不必传(平台按场景归属、再按引用它的分镜自动推导)。' +
      '只有回执报「本场景被多集分镜共用」时才需要点名:那说明同一地点跨集复用,' +
      '平台不猜该按哪一集的时代/世界观出图——猜错就是画面年代静默错掉。' + ASSET_QC_HINT,
    {
      scene_id: z.number().int().positive(),
      quote_id: z.string().optional().describe('来自 quote_regenerate_scene_image(建议必带)'),
      episode_id: z.number().int().positive().optional()
        .describe('按哪一集的时代/世界观 brief 出图。通常不必传;跨集共用的场景被要求时才传'),
    },
    async ({ scene_id, quote_id, episode_id }) =>
      jsonResult(await client.producePost(
        `/scenes/${scene_id}/image/regenerate`,
        { ...(quote_id ? { quote_id } : {}), ...(episode_id ? { episode_id } : {}) },
      )),
  )
  server.tool(
    'get_scene_variants',
    '列出某个场景的**场景变体**(免费)。变体是同一地点的另一版样子:时段/光位(如 lighting_*)、天气、破坏状态(如起火、损毁)、机位角度。' +
      '网页端提取资产时会自动建这些变体,客户在「场景」页会看到成排「未生成」的卡片——被问「这些要不要出」时先调本工具。' +
      '每条带 id、kind、kind_label、name、has_image、status(ready / generating / failed / not_generated)、' +
      'generation_id / generation_status(最近一次出图)。★判出图完没完看 status,别看 has_image:重出已有图的变体时旧图在新图落定前一直在,has_image 一直是 true。' +
      '\n★出图时只有**已经有图**的变体才会被自动匹配;没图的变体不起作用、不影响任何画面,可以不出。' +
      '\n★时段/光位变体出了图之后,同一场的不同镜头可能各自拿到不同光线的背景——镜头一致性优先时别为它们批量出图;' +
      '只在剧情真需要同一地点两种样子(如事件前后完好 / 损毁)时出对应那一个。' +
      '\n★这里的 id 就是 link_world_state_scene_variant 要的 variant_id(关联前该变体要先有图)。',
    { scene_id: z.number().int().positive() },
    async ({ scene_id }) => jsonResult(await client.produceGet(`/scenes/${scene_id}/variants`)),
  )
  server.tool(
    'quote_scene_variant_image',
    '给一个场景变体出图的报价(免费,不出图)。返回 estimated_points(上界)/ typical_points(通常花费)与 quote_id,' +
      'already_has_image=true 表示该变体已有图、生成会覆盖。拿到 quote_id 后传给 generate_scene_variant_image。' +
      '\n★先想清楚要不要出:出图时只有已有图的变体才会被自动匹配,没图的不起作用;' +
      '时段/光位变体会让同一场不同镜头拿到不同背景,镜头一致性优先时别乱出。' + CONFIRM_HINT,
    { variant_id: z.number().int().positive().describe('来自 get_scene_variants 的 id') },
    async ({ variant_id }) => jsonResult(await client.producePost(`/scene-variants/${variant_id}/image/quote`)),
  )
  server.tool(
    'generate_scene_variant_image',
    '给一个场景变体出一张图(以本场景的基础场景图为视觉锚,保证是同一地点)。图片步,按用量后付不欠费。' +
      '★必须先调 quote_scene_variant_image,把点数告诉客户,客户同意后带 quote_id 调本工具;报价确认后剧的图片模型或布景变了会回 409 quote_stale,重新报价即可。' +
      '\n★出图后该变体才会在出图时被自动匹配;已有图的变体再出会覆盖旧图。' +
      '时段/光位变体会让同一场的不同镜头拿到不同光线的背景,镜头一致性优先时别乱出。' +
      '\n异步:立即返回,轮询 get_scene_variants 看该变体的 status:generating=还在出,ready=已落定,failed=这次失败(重出失败时旧图仍在、status 仍是 ready,要核对 generation_id 是不是本次回执里那个);' +
      '别只看 has_image——重出时旧图一直在。' + ASSET_QC_HINT,
    {
      variant_id: z.number().int().positive().describe('来自 get_scene_variants 的 id'),
      quote_id: z.string().describe('来自 quote_scene_variant_image(必带)'),
    },
    async ({ variant_id, quote_id }) =>
      jsonResult(await client.producePost(`/scene-variants/${variant_id}/image/generate`, { quote_id })),
  )
  server.tool(
    'delete_scene',
    '删除一个场景。免费。',
    { scene_id: z.number().int().positive() },
    async ({ scene_id }) => jsonResult(await client.produceDelete(`/scenes/${scene_id}`)),
  )
  server.tool(
    'generate_character_sheet',
    '给**单个**角色出三视图设定图(镜头一致性根锚,所有镜头帧都会引用;比定妆图更完整)。整集批量用 generate_character_sheets。' +
      '前置:该角色已有定妆图。图片步,按用量后付不欠费。' + ASSET_QC_HINT,
    { character_id: z.number().int().positive(), episode_id: z.number().int().positive().optional() },
    async ({ character_id, episode_id }) =>
      jsonResult(await client.producePost(`/characters/${character_id}/sheet`, episode_id ? { episode_id } : {})),
  )
  server.tool(
    'generate_prop_sheet',
    '给道具 AI 出设定图。图片步,按用量后付不欠费。' + PROP_IMAGE_AUTO_CHECKS_HINT + ASSET_QC_HINT,
    { prop_id: z.number().int().positive() },
    async ({ prop_id }) => jsonResult(await client.producePost(`/props/${prop_id}/generate-sheet`)),
  )

  // ========== 剧目级资产:道具库 CRUD + 色彩脚本/动作模板读取 ==========
  server.tool(
    'get_props',
    '列剧目道具库(每个道具名称/类型/描述/设定图)。★道具库≠广告商品库(add_product/list_products 是带货商品);道具库是剧目道具。免费。' +
      '★每个道具带 era_audit(道具图的时代/形制审核结论,图换过则为 null):form_consistent=false 表示道具图与它的 era_lock 不符,' +
      'conflicting_scopes 列出它被绑定却时代不合的场景/分集(scope 形如 scene:12 / episode:3),violations 点名具体冲突特征。' +
      '有冲突时:先 update_prop 改 era_lock(写清朝代与形制)再 generate_prop_sheet 重出道具图;或者给那些镜换用合适的道具。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/props`)),
  )
  server.tool(
    'audit_prop_era',
    '重审某个道具图的时代/形制(一次小额视觉审核,按用量后付)。依据该道具的 era_lock,以及它被绑定的各镜所在场景/分集的时代契约。' +
      '★出完或换完道具图后平台已自动审一次(灰度阀开时),先等它落库、看 get_props 的 era_audit,别马上手动再审(重复付费)。' +
      '本工具用于:改了 era_lock 或道具的镜头绑定之后重审,或 era_audit 迟迟为 null(自动审没跑)时补审;结果同 get_props 里的 era_audit。' +
      '道具还没有图、或既没写 era_lock 也没被绑到带时代契约的镜头上时返回 400(没有可比的依据)。' +
      '只有点名了具体冲突特征才判冲突;笼统的「不像那个年代」不算。',
    { prop_id: z.number().int().positive() },
    async ({ prop_id }) => jsonResult(await client.producePost(`/props/${prop_id}/era-audit`, {})),
  )
  server.tool(
    'create_prop',
    '往道具库加一个道具。extract_assets 会自动提取道具,这里供手动补建。跨时代剧建道具时就把 era_lock 填上(建完会自动触发出设定图,补填要重出才生效)。本身免费(建条目);填了 description 会自动触发出设定图(后付),填了 description/prompt 还会' + SETTING_LINT_AUTO_HINT + '。' + PROP_IMAGE_AUTO_CHECKS_HINT,
    {
      drama_id: z.number().int().positive(),
      name: z.string().min(1).describe('道具名'),
      type: z.string().optional().describe('类型(如 武器/信物/家具)'),
      description: z.string().optional().describe('外观描述(填了会自动触发出设定图)'),
      prompt: z.string().optional().describe('出图 prompt(可选)'),
      physical_size_hint: z.string().optional().describe('物理尺寸提示'),
      // v0.9.1950 — 道具级时代锁：跨时代剧（一部戏同时有几个时代的器物）里，道具白底图
      // prompt **不注入项目视觉锁**（那会把画风词淹没），时代完全靠道具自己的文本撑。
      // 名字中性的道具（案卷/笔架/长木桌）全凭模型先验定年代，这个字段是唯一的纠正入口。
      // 传 '' 显式清空回继承。★写得进读不出是**有意的**：get_props 的对外视图按反蒸馏
      // 白名单裁剪，era_lock 与 description 一样不回读。
      era_lock: z.string().optional()
        .describe("道具级时代锁：这件道具属于哪个年代、材质工艺该读作什么年代（跨时代剧必填，否则名字中性的道具年代随机）。'' 清空"),
      episode_id: z.number().int().positive().optional(),
    },
    async ({ drama_id, ...fields }) => jsonResult(await client.producePost(`/props`, { drama_id, ...fields })),
  )
  server.tool(
    'update_prop',
    '改道具(名称/类型/描述/prompt/尺寸/多视角参考图/时代锁)。跨时代剧务必填 era_lock，否则名字中性的道具年代随机。' +
      '本身免费;改了 description/prompt(真的变了)' + SETTING_LINT_AUTO_HINT + ';道具还没有图时改 description/prompt 会自动出设定图(后付)。' +
      '★改了 era_lock 不会自动重出道具图——要 generate_prop_sheet 重出;新图落库后平台会自动做道具外形分析,灰度阀开时还会自动做时代审核,' +
      '等一会儿再看 get_props 的 era_audit,别马上手动 audit_prop_era(会重复付费);只有 era_audit 迟迟为 null(自动审没跑)时才手动审一次。',
    {
      prop_id: z.number().int().positive(),
      name: z.string().optional(),
      type: z.string().optional(),
      description: z.string().optional(),
      prompt: z.string().optional(),
      physical_size_hint: z.string().optional(),
      // v0.9.976 — 多视角/细节参考图（整份覆盖；传 [] 清空，最多 6 张 http(s) 图）。
      // 与主图分工：主图锁「这是什么」，多视角锁「截面与部件怎么装配」——单张白底图
      // 和文字都表达不了这个（生产实证：形制文本已送达，锤头仍画成被禁的形状）。
      // 正视 / 侧视 / 端面各一张最有效，端面是截面形状唯一能说清的方式。
      reference_images: z.array(z.string().url()).max(6).optional()
        .describe('多视角参考图 URL 数组，整份覆盖；建议正视/侧视/端面各一张'),
      // v0.9.1950 — 道具级时代锁：跨时代剧（一部戏同时有几个时代的器物）里，道具白底图
      // prompt **不注入项目视觉锁**（那会把画风词淹没），时代完全靠道具自己的文本撑。
      // 名字中性的道具（案卷/笔架/长木桌）全凭模型先验定年代，这个字段是唯一的纠正入口。
      // 传 '' 显式清空回继承。★写得进读不出是**有意的**：get_props 的对外视图按反蒸馏
      // 白名单裁剪，era_lock 与 description 一样不回读。
      era_lock: z.string().optional()
        .describe("道具级时代锁：这件道具属于哪个年代、材质工艺该读作什么年代（跨时代剧必填，否则名字中性的道具年代随机）。'' 清空"),
    },
    async ({ prop_id, ...fields }) => jsonResult(await client.producePut(`/props/${prop_id}`, fields)),
  )
  server.tool(
    'delete_prop',
    '删一个道具。免费。',
    { prop_id: z.number().int().positive() },
    async ({ prop_id }) => jsonResult(await client.produceDelete(`/props/${prop_id}`)),
  )
  server.tool(
    'mark_signature_prop',
    '标记/取消「招牌道具」(会在多镜复现的关键道具,加强一致性追踪)。signature=false 取消。免费。'
      + '剧情里道具被打掉/丢失之后的镜头:给角色建一件 absent_prop_ids 含该道具的服装(create_wardrobe / update_wardrobe)并绑到那几镜,招牌道具就不再强制注入。',
    {
      prop_id: z.number().int().positive(),
      signature: z.boolean().optional().describe('默认 true 标记;false 取消'),
      character_id: z.number().int().positive().nullable().optional()
        .describe('招牌道具归属哪个角色(只在该角色出镜的镜头注入);null 解绑;不传不改。服装 absent_prop_ids 只能压掉归属本角色的招牌道具,get_props 的 signature_character_id 为空时先用它设上'),
    },
    async ({ prop_id, signature, character_id }) => jsonResult(await client.producePost(`/props/${prop_id}/signature`, {
      signature: signature !== false,
      ...(character_id !== undefined ? { character_id } : {}),
    })),
  )
  server.tool(
    'get_color_scripts',
    '读该剧已生成的色彩脚本(全片配色情绪)。generate_color_script 生成、此工具读取。免费。' +
    '每条带 episode_id(空 = 全剧通用)、source(ai_generate = AI 生成;world_ensemble = 世界观概念图提取;空 = 手工 / 预设 / 旧版生成)、active。' +
    '★列出的每一条只要 active=true 就会参与出图 / 出视频的调色注入(按镜头氛围择优),不是只用最新一套——' +
    '同一集挂了好几套就会互相竞争、色调来回跳。清理用 set_active_color_scripts(只保留指定的)或 delete_color_scripts;' +
    'include_retired=true 连已退役 / 已删除的历史行一起列出(active=false),可用 set_active_color_scripts 恢复。',
    {
      drama_id: z.number().int().positive(),
      include_retired: z.boolean().optional().describe('true = 同时列出已退役 / 已删除的历史行'),
    },
    async ({ drama_id, include_retired }) =>
      jsonResult(await client.produceGet(`/dramas/${drama_id}/color-scripts${include_retired ? '?include_retired=1' : ''}`)),
  )
  server.tool(
    'set_active_color_scripts',
    '指定色彩脚本的生效版本:color_script_ids 里的保持 / 恢复生效,作用域内其余的全部退役(软删除,不再注入出图 / 出视频,可再用本工具恢复)。免费。' +
    '作用域:传 episode_id → 只动绑定该集的行,全剧通用行(episode_id 为空)不动、照样对该集生效;不传 → 整部剧所有行(含全剧通用、各集、世界观提取的)。' +
    '典型用法:get_color_scripts 看清某集挂了几套 → 跟客户确认保留哪几条 → 本工具传那几条的 id + episode_id。' +
    'id 里有不属于该剧的 → 整批拒绝、一行不动。退役影响之后的出图 / 出视频,已经出好的画面不变(要统一调色得重出那些镜)。',
    {
      drama_id: z.number().int().positive(),
      color_script_ids: z.array(z.number().int().positive()).min(1).describe('要生效的色彩脚本 id(来自 get_color_scripts;可含已退役的 = 恢复)'),
      episode_id: z.number().int().positive().optional().describe('可选:只在该集范围内退役其余行'),
    },
    async ({ drama_id, color_script_ids, episode_id }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/color-scripts/keep`, {
        ids: color_script_ids, ...(episode_id ? { episode_id } : {}),
      })),
  )
  server.tool(
    'delete_color_scripts',
    '删除色彩脚本(软删除:不再注入出图 / 出视频;get_color_scripts include_retired=true 仍可看到,可用 set_active_color_scripts 恢复)。免费。' +
    '要「只留某一套」用 set_active_color_scripts 更省事;本工具用于点名删几条。id 里有不属于该剧的 → 整批拒绝、一行不动。' +
    '删除影响之后的出图 / 出视频,已出好的画面不变。',
    {
      drama_id: z.number().int().positive(),
      color_script_ids: z.array(z.number().int().positive()).min(1).describe('要删除的色彩脚本 id(来自 get_color_scripts)'),
    },
    async ({ drama_id, color_script_ids }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/color-scripts/delete`, { ids: color_script_ids })),
  )
  server.tool(
    'update_color_script',
    '修改一条色彩脚本(只改传了的字段)。免费。改过的 AI 生成行视为客户资产,之后 generate_color_script 重新生成时不会被自动退役。' +
    'sb_from / sb_to 把这条钉到本集某段镜号(仅对绑定了集的行生效,优先级高于按氛围匹配);传 null 解除。',
    {
      drama_id: z.number().int().positive(),
      color_script_id: z.number().int().positive(),
      name: z.string().min(1).max(200).optional(),
      mood: z.string().max(200).optional(),
      tags: z.string().max(500).optional().describe('空格 / 逗号分隔,用于匹配镜头的氛围 / 光线 / 地点描述'),
      prompt_hint: z.string().max(1000).optional().describe('注入出图 prompt 的调色指令'),
      color1: z.string().max(20).optional(),
      color2: z.string().max(20).optional(),
      color3: z.string().max(20).optional(),
      sb_from: z.number().int().positive().nullable().optional(),
      sb_to: z.number().int().positive().nullable().optional(),
    },
    async ({ drama_id, color_script_id, ...fields }) => {
      const body: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) body[k] = v
      return jsonResult(await client.producePut(`/dramas/${drama_id}/color-scripts/${color_script_id}`, body))
    },
  )
  server.tool(
    'get_motion_templates',
    '读该剧已有的动作模板(运镜/动作预设)。generate_motion_templates 生成、此工具读取。免费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/motion-templates`)),
  )

  server.tool(
    'record_product_text_review',
    '免费记录用户对当前产品原字的人工核对结果。只有用户明确打开文件逐字核对并确认结果后才能调用；不得用模型判断冒充人工核对。'+
      '从 get_storyboards 的 product_text 取当前 contract_hash 和 reviews 中的帧位、文件、generation_id；上传素材 generation_id 为 null，必须传同一响应的 media_version。任一变化后旧审核不能沿用。不重生、不换采用版本、不代表整片客户验收。',
    {storyboard_id:z.number().int().positive(),frame_type:z.enum(['first_frame','last_frame','video_identity']),generation_id:z.number().int().positive().nullable(),media_version:z.string().optional(),image_url:z.string(),contract_hash:z.string(),passed:z.boolean(),confirm_visual_review:z.literal(true),note:z.string().min(1).max(1000)},
    async({storyboard_id,...body})=>jsonResult(await client.producePost(`/storyboards/${storyboard_id}/product-text-review`,body)),
  )

  server.tool(
    'audit_seams',
    '审核当前双边帧的剪辑连续性，只检查、不重生、不替换资产。默认 dry_run=true 返回待审范围，不收费。'+
      '插入细节仅检查物体身份和状态，不要求复制构图。已有当前有效结论不重复审核。'+
      '执行会按实际文本 token 用量计费，estimated_points=null 表示金额未报价，并非免费。'+
      '先展示计划和计费方式，经客户明确接受后才传 dry_run=false 与 confirm_usage_billing=true。'+
      '执行后用 get_storyboards 的 seam_review 检查实际结果；attempted 不代表通过。',
    {
      episode_id:z.number().int().positive(),
      dry_run:z.boolean().optional().describe('默认 true，只读计划'),
      confirm_usage_billing:z.boolean().optional().describe('仅客户明确接受按实际文本 token 用量计费后传 true'),
    },
    async({episode_id,dry_run,confirm_usage_billing})=>jsonResult(await client.producePost(`/episodes/${episode_id}/audit-seams`,{dry_run:dry_run!==false,confirm_usage_billing:confirm_usage_billing===true})),
  )
  server.tool(
    'preview_seams',
    '★查转场/接缝问题先跑这个，不要反复导出整片。免费零扣费（纯 ffmpeg，不调厂商，也不现场合成配音）。'
      + '按集为每处相邻镜接缝渲染一段短片：前镜出点前 1 秒 + 后镜入点后 1 秒（转场长于 0.5 秒时两侧各取 2×转场），'
      + '套用当前 trim 窗口与转场设置，与终拼同一套建轴和渲染逻辑，看到的就是 compose_episode 重拼会得到的接缝（只缩小画幅；不含配乐与字幕）。'
      + '同时给出两侧边缘帧对照图，并附上 audit_seams 的现有结论。'
      + '异步：本工具只起任务，用 get_seam_previews 轮询到 status=done。'
      + 'seams 可选，只重渲指定序号的缝（改了某处 trim/转场后复查用）。'
      + '★看完再决定怎么修：动作没接上先 recommend_trim_window → trim_shot；转场不合适改转场；'
      + '叠化重影、放大插镜、遮挡这类补救手法本身常引入新问题，改完务必再跑一次本工具复查那道缝。',
    {
      episode_id: z.number().int().positive(),
      seams: z.array(z.number().int().min(0)).optional().describe('只渲染这些接缝序号（0 = 第 1 镜与第 2 镜之间）；缺省 = 全部'),
    },
    async ({ episode_id, seams }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/seam-previews`, seams?.length ? { seams } : {})),
  )
  server.tool(
    'get_seam_previews',
    '查 preview_seams 的进度与结果。免费。status=running 时看 progress.done/total；'
      + 'status=done 时 result.seams[] 每道缝给出：from_shot_id/to_shot_id、transition（有效转场）、'
      + 'left/right（两侧在源视频上的入出点 src_in_ms/src_out_ms，已含 trim）、preview_url（短片）、'
      + 'compare_image_url（左=前镜转场开始前最后一帧，右=后镜转场结束后第一帧）、audit（audit_seams 结论；not_enabled=本剧未开启）。'
      + 'result.synth_skipped_shot_ids 非空表示这些镜配音尚未合成，预览按无配音处理。单镜集 seam_count=0。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/seam-previews`)),
  )

  server.tool(
    'build_av_timing_contract',
    '★外部 agent 自己拼片、或要核对「成片为什么是这个长度」时先跑这个，别按分镜写的秒数直接拼。免费零扣费（纯 ffprobe + 本地活动检测，不调厂商，也不现场合成配音）。按集给出「音画时长契约」：逐镜 source.duration_ms（ffprobe 实测源片时长，不是分镜秒数）与 excess_over_declared_ms（厂商多给的尾段）；trim.in_ms/out_ms（进成片的源片入出点，已含自动掐头与 trim_shot；无 trim 的镜 full_length=true）；action（有效动作区间与推荐裁剪窗口，复用 recommend_trim_window 的活动检测）；tail（freeze_pad_ms=渲染器克隆末帧补齐的定格时长，low_motion_in_cut_ms=动作结束后仍留在成片里的低运动尾段）；voice.in_final_cut（mixed_into_video=人声已混在视频音轨里，不许再配音；separate_track=独立对白轨，dialogue_track 给时间轴区间；pending_synthesis/missing/unknown/double_voice 见指令）；timeline（终拼时间轴起止、transition_in 重叠、transition_out_overlap_ms、exclusive 独占区间）。整集 summary 给总时长、转场重叠总和、各轨跨度与超出画面终点的轨。planned 与 compose_episode 同一套建轴；final_cut 读上次成片实际用的时间轴并实测成片时长（duration_check），drift_vs_planned 列出现在重拼会变的镜。异步：本工具只起任务，用 get_av_timing_contract 轮询到 status=done。include_activity=false 可跳过活动检测（快，但没有动作区间与低运动尾段）。',
    {
      episode_id: z.number().int().positive(),
      include_activity: z.boolean().optional().describe('默认 true：逐镜跑活动检测（有效动作区间 / 低运动尾段）；false 只算时间轴与探测，快'),
    },
    async ({ episode_id, include_activity }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/av-timing-contract`, include_activity === false ? { include_activity: false } : {})),
  )
  server.tool(
    'get_av_timing_contract',
    '查 build_av_timing_contract 的进度与结果。免费。status=running 时看 progress（stage=build_timeline/activity/probe）；status=done 时 result.planned 是现在重拼会得到的逐镜契约，result.final_cut 是上次成片（contract=存档时间轴推出的契约，probed=成片实测，duration_check.matches=总时长在 100ms 容差内一致，drift_vs_planned=两者不同的镜；timeline_association≠verified 时存档时间轴已不是成片用的那份，contract 不提供）。★自己拼片按 shots[].timeline 排位、按 trim.in_ms/out_ms 截源片；voice.in_final_cut=mixed_into_video 的镜直接用视频原声，绝不再叠配音。result.synth_skipped_shot_ids 非空 = 这些镜配音尚未合成（成片时现场合成扣费），对白轨区间暂缺。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/av-timing-contract`)),
  )

  server.tool(
    'audit_seam_directions',
    '出视频前的接缝方向对照(提示性,不拦任何步骤):对每对相邻镜拿「上一镜尾帧(没有就首帧)↔ 本镜首帧」看五件事——'+
      '同一主体在画面左右跳边(视线也反了会一并写明)、运动方向反了、景别跳级(同一主体大远景↔特写)。单镜都对、拼起来跳,多半是这几维。'+
      '视线单独反向、主光方向会被观察但不报:生产回放里这两维误报率太高(宁漏不扰)。'+
      '与 audit_seams 互补:那个比身份/服装/道具/物体状态,不管方向和位置。'+
      '★何时调:首帧(和要的尾帧)都出完、chain_frames 跑过之后,review_frames / generate_videos 之前。'+
      '换场、声明跳切、插入镜、字卡黑场的接缝自动跳过。'+
      '★先 dry_run(默认,免费):回待观察接缝与 estimated_points(上界)/ typical_points(通常花费),两个都告诉客户,按实际文本 token 扣费;'+
      '客户同意后传 dry_run=false + confirm_usage_billing=true。执行是异步的,立即返回;过一两分钟用 get_seam_directions 读结论。'+
      '已观察过且两侧帧没换的接缝不重复扣费。',
    {
      episode_id:z.number().int().positive(),
      dry_run:z.boolean().optional().describe('默认 true:只回计划与报价'),
      confirm_usage_billing:z.boolean().optional().describe('仅客户看过报价、明确同意按实际文本 token 扣费后传 true'),
    },
    async({episode_id,dry_run,confirm_usage_billing})=>jsonResult(await client.producePost(`/episodes/${episode_id}/audit-seam-directions`,{dry_run:dry_run!==false,confirm_usage_billing:confirm_usage_billing===true})),
  )

  server.tool(
    'get_seam_directions',
    '(免费)读 audit_seam_directions 的结论:issues 每条带接缝镜号、问题(主体跳边、运动反向、景别跳级)与 fixes 修复建议'+
      '(chain_shot_from mode=reframe 以上一镜尾帧为锚重出本镜首帧 / update_shot 写明朝向后 generate_shot_frame / 上一镜已出视频时 align_prev_shot / split_shot 插过渡景别)。'+
      '结论是提示性的:讲给客户,由客户挑要修的;有意的反打、转身、冲击剪辑可忽略。not_audited>0 = 还有接缝没观察或帧已换过;running=true = 还在跑。'+
      'review_frames 的 seam_direction_advisory 是同一份结论的摘要。本工具只看出视频前的静帧;视频出完后查接缝用 preview_seams(免费短片预览)。',
    {episode_id:z.number().int().positive()},
    async({episode_id})=>jsonResult(await client.produceGet(`/episodes/${episode_id}/seam-directions`)),
  )

  // ========== P2 · 连续性 / 场景组 / 多画幅 ==========
  server.tool(
    'chain_frames',
    '整集首尾帧接力链:让每镜首帧承接上镜尾帧,镜间画面连续(比各镜独立出帧更顺)。' +
      '★何时调:首帧出完、tail_frame_plan 要的尾帧也补完之后,review_frames / generate_videos 之前。' +
      '平台只在官网批量出帧结束时自动跑一次;逐镜出帧(generate_frames / generate_shot_frame)的集多半从没接过——' +
      'get_storyboards 的 seam_state=unchained 就是这种缝。\n' +
      '★先 dry_run:true(免费,不写库不出图):回 planned_copy / planned_reframe / estimated_points / needs_last_frame。' +
      'copy=本镜首帧直接换成上镜尾帧(免费,但本镜景别会变成和上镜一样);reframe=以上镜尾帧为锚按本镜画面描述重生首帧' +
      '(每道一张图,保景别)。把计划和 estimated_points 告诉客户,确认后**不带 dry_run** 再调一次执行(按用量后付)。\n' +
      '★平台自己判哪道缝该接:有意切换(换场/时间跳跃/换装/插入镜)、已出视频的镜、已经接好的缝都会跳过——' +
      '「已接好」= 首帧就是上镜尾帧,或 reframe 接在上镜**当前**尾帧上,所以重复执行不会重复扣费。' +
      '上镜尾帧后来被重生过的缝会重新出现在计划里,那道缝确实断了。只补个别缝用 chain_shot_from_prev / chain_shot_from。' +
      '剧级 frame_chain_mode=off 时整集不接(计划为空),要接先 update_project_settings 改回 reframe/strict。' +
      '执行后改了首帧的镜若已有视频会被标为待重生。★执行只派发 reframe、不等出图:用 get_jobs 看这些镜的 first_frame 出图行,' +
      '等 pending/processing 全部结束(failed 的看 error_msg,单道用 chain_shot_from 重接;旧首帧还在时 get_storyboards 的 frame_status 仍是 ready、看不出失败),' +
      '再用 get_storyboards 核对 seam_state、review_frames——提前审会审到旧首帧,token 随后作废。\n' +
      '★**被晋升闸拒掉的 reframe 照常计费**。dry_run 的 reject_risk_advisory 先讲给客户:' +
      'skipped 里 reason=rejected-same-anchor 的缝上次在同一张锚上已被拒,默认不重派、不计价(客户确认要重掷才 dry_run 与执行都带 retry_rejected:true,同类拒因盲重掷约三成能成);' +
      'planned_actions 里 reject_risk=elevated 的道目标镜首帧近 30 天被拒多于成功(拒因见 reject_history),大概率同样被拒,先按拒因修分镜 / 人物档案;' +
      'target_first_frame_delivered=false 的道目标镜首帧不送进视频(场景组只送组头首帧 / 续拍),重画只改审片参考,通常不值得花这张图。',
    {
      episode_id: z.number().int().positive(),
      dry_run: z.boolean().optional().describe('true=只看计划与预估(免费,推荐先调一次);不传=真执行'),
      retry_rejected: z.boolean().optional().describe('true=同一张锚上次已被拒的缝也重派(默认跳过);须客户确认,dry_run 与执行传同一个值'),
    },
    async ({ episode_id, dry_run, retry_rejected }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/chain-frames`, {
        ...(dry_run ? { dry_run: true } : {}), ...(retry_rejected ? { retry_rejected: true } : {}),
      })),
  )
  // ---------- 单道接缝修复(帧时间线「接上一镜」「对齐上一镜」的门面版) ----------
  server.tool(
    'chain_shot_from_prev',
    '(免费)把上一镜的尾帧**直接**设为本镜首帧:画面 100% 接上,零成本、不出图。' +
      '★适用:两镜是同一机位、同一景别的延续(seam_state=unchained/broken 且本镜本来就该和上镜一个构图)。' +
      '★别用于景别有变化的缝(全景→近景等):那会把本镜的景别设计冲掉,且后续出图可能被判「与设计不符」——' +
      '这种缝用 chain_shot_from 的 mode=reframe。本镜已有视频的会被标为待重生。' +
      '本镜首帧若是客户上传的(first_frame_source=upload)或已定稿(first_frame_pinned)会被拒(409 reason=user-locked-frame);' +
      '覆盖它' + ALWAYS_ASK('') + '才传 force:true(会解除上传 / 定稿保护,新图需客户重新验收)。',
    {
      storyboard_id: z.number().int().positive().describe('要改首帧的那一镜(缝的右侧)'),
      force: z.boolean().optional().describe('仅当客户明确同意覆盖其上传或已定稿的首帧时传 true'),
    },
    async ({ storyboard_id, force }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/chain-from-prev`, force ? { force: true } : {})),
  )
  server.tool(
    'quote_chain_shot_from',
    '(免费报价)chain_shot_from 的 mode=reframe 要扣**一张图**(以源帧为锚重生本镜首帧),执行前先报价' + MODE_DECIDES('报价确认') + '。' +
      '回 quote_id / estimated_points;quote_id 一次性、只对这一镜有效。mode=copy 不需要报价。' +
      '本镜首帧是客户上传的或已定稿的:不带 force 不出报价(409 reason=user-locked-frame,不计价);' +
      '客户明确同意替换后报价与执行都带 force:true。',
    {
      storyboard_id: z.number().int().positive().describe('要重生首帧的那一镜'),
      force: z.boolean().optional().describe('仅当客户明确同意替换其上传或已定稿的首帧时传 true'),
    },
    async ({ storyboard_id, force }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/chain-from/quote`, force ? { force: true } : {})),
  )
  server.tool(
    'chain_shot_from',
    '把同一集**任一镜**的首帧或尾帧接为本镜首帧。两种落法:\n' +
      '· mode=copy(默认,免费):本镜首帧直接换成源帧,画面逐像素相同——适合「回到一模一样的画面」或同机位延续。\n' +
      '· mode=reframe(扣一张图,必须带 quote_chain_shot_from 的 quote_id):以源帧为锚、按本镜画面描述重生首帧——' +
      '人物/服装/道具/光线/场景延续,但保留本镜自己的景别与构图。景别有变化的缝要接,用这个。\n' +
      '★源不是上一镜尾帧时(首尾呼应/回到某个画面),平台会把本镜与上一镜的缝记为「有意切换」,自动帧链不会再覆盖它。' +
      '本镜已有视频的会被标为待重生;首帧是客户上传的或已定稿的会被拒(409 reason=user-locked-frame,不派图不扣费),' +
      '覆盖它' + ALWAYS_ASK('') + '才传 force:true(会解除上传 / 定稿保护,新图需客户重新验收;mode=reframe 的报价也要带 force)。',
    {
      storyboard_id: z.number().int().positive().describe('要改首帧的那一镜'),
      source_storyboard_id: z.number().int().positive().describe('源镜 id(必须同一集);接上一镜就传上一镜的 id'),
      source_frame: z.enum(['first', 'last']).optional().describe('取源镜的哪一帧,默认 last(尾帧)'),
      mode: z.enum(['copy', 'reframe']).optional().describe('默认 copy(免费);reframe 需 quote_id'),
      quote_id: z.string().optional().describe('mode=reframe 时必填,来自 quote_chain_shot_from'),
      force: z.boolean().optional().describe('仅当客户明确同意覆盖其上传或已定稿的首帧时传 true'),
    },
    async ({ storyboard_id, source_storyboard_id, source_frame, mode, quote_id, force }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/chain-from`, {
        source_storyboard_id,
        ...(source_frame ? { source_frame } : {}),
        ...(mode ? { mode } : {}),
        ...(quote_id ? { quote_id } : {}),
        ...(force ? { force: true } : {}),
      })),
  )
  server.tool(
    'quote_align_prev_shot',
    '(免费报价)align_prev_shot 会重生**上一镜的视频**(扣一条视频),执行前先报价' + MODE_DECIDES('报价确认') + '。' +
      '回 quote_id / estimated_points / prev_storyboard_id(被重生的是哪一镜);含首次人像核验费时另列 kyc_first_time_points。' +
      '上一镜由平台本地渲染静帧(黑场 / 字卡类画面,或首尾帧是锁定的同一张图)⇒ 400 不报价:尾帧对齐对它不生效,把 message 原样讲给客户。',
    { storyboard_id: z.number().int().positive().describe('缝右侧那一镜(它的首帧将作为上一镜视频的收尾画面)') },
    async ({ storyboard_id }) =>
      jsonResult(await client.producePost(`/storyboards/${storyboard_id}/align-prev/quote`)),
  )
  server.tool(
    'align_prev_shot',
    '缝裂修复「对齐上一镜」:本镜首帧**不动**,以它为收尾画面、用首尾帧模式重生**上一镜的视频**(上一镜首帧不变),' +
      '让上一镜真实收在本镜的开场画面上。扣一条视频,必须带 quote_align_prev_shot 的 quote_id。' +
      '★适用:客户换过本镜首帧(比如上传或重生了一张更满意的),而上一镜的视频已经出好、不想改本镜首帧去迁就它。' +
      '两镜都还没出视频时别用它——改首帧(chain_shot_from_prev / chain_shot_from)更便宜。' +
      '异步:轮询 get_storyboards 看上一镜 video_status。' + VERBOSE_HINT,
    {
      storyboard_id: z.number().int().positive().describe('缝右侧那一镜'),
      quote_id: z.string().describe('来自 quote_align_prev_shot'),
      ...VERBOSE_ARG,
    },
    async ({ storyboard_id, quote_id, verbose }) =>
      jobResult(await client.producePost(`/storyboards/${storyboard_id}/align-prev`, { quote_id }), verbose),
  )
  server.tool(
    'get_scene_group_plan',
    '查某一集的场景组规划(镜头如何归组做连续长镜)。免费。' +
      '★先看回执顶层 active:false = 本剧长镜模式(scene_group_mode)未开启,groups 只是「开启后会怎么分」的预览、**不生效**——' +
      '出视频按单镜逐个生成、按单镜计费,regenerate_shot_video 只动那一镜;要用分组先 update_project_settings 开启长镜模式。' +
      'active:true 时 merged=true 的组才会整组一次生成。' +
      '★engine_excluded:true = 本剧视频引擎(可灵 4.0)不支持场景组 / 关键帧组:active 恒为 false、limits=null、groups 为空,出视频逐镜生成、逐镜计费——这与场景归属无关,别去补场景;要并组得先换剧级视频引擎(可灵 4.0 以外的引擎才能并组,多关键帧组只有 seedance-2.5),blockers 里 engine_excluded 的说明原样讲给客户。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/scene-group-plan`)),
  )
  server.tool(
    'quote_regenerate_scene_group',
    '报价:重出**一个场景组**(整组一次视频请求,组内连贯性保留)要多少点。返回 quote_id。零扣费。' +
      'shot_numbers 必须正好等于 get_scene_group_plan 里某一组的镜号。' +
      '\n★可选 video_engine:只为这一次整组重出换引擎(不改剧级 video_engine);报价按它计、quote_id 钉死,regenerate_scene_group 派发的就是它。' +
      '整组仍一次成片,所以整组总时长必须在该引擎单段上限内(hailuo-3 15s;seedance-2.5/wan3.0 30s)且支持本剧分辨率,否则 400——' +
      '那种情况改用 update_shot 给个别镜设 video_engine(设了的镜会单独出)。' +
      '报价按逐镜计(整组失败会逐镜兜底,逐镜是上界),正常路径实扣通常更低。' +
      ENGINE_COMPARE_HINT('带上该引擎作为 video_engine 重新 quote_regenerate_scene_group') + '整组总时长超该引擎单段上限、或引擎不支持整组生成的,标 available=false;cheapest = 能报出价的引擎里最省的那个。' +
      ENGINE_UNAVAILABLE_HINT('带上该引擎作为 video_engine '),
    {
      episode_id: z.number().int().positive(),
      shot_numbers: z.array(z.number().int().positive()).min(1).describe('这一组的镜号(storyboard_number,见 get_scene_group_plan)'),
      video_engine: z.enum(VIDEO_ENGINES).optional().describe('本次整组重出的引擎(缺省=跟随剧 video_engine)'),
      ...COMPARE_ENGINES_ARG,
    },
    async ({ episode_id, shot_numbers, video_engine, compare_engines }) =>
      jsonResult(await videoQuote(() => client.producePost(`/episodes/${episode_id}/scene-groups/regenerate/quote`, { shot_numbers, ...(video_engine ? { video_engine } : {}), ...(compare_engines === false ? {} : { compare_engines: true }) }))),
  )
  server.tool(
    'regenerate_scene_group',
    '确认后重出一个场景组(整组一次视频请求,后台异步;用 get_storyboards 轮询各镜 video_url)。' +
      '组视频出完后各镜是**逐镜切段写回**的(每镜约 20 秒):写回期间镜的 video_status=slice_writeback、video_url 仍是旧片,这不是失败,别据此再重出;此时报价/重出会回 409 SLICE_WRITEBACK_IN_PROGRESS(未扣费、报价不作废)。' +
      '分组、引擎都由 quote_id 钉死,这里不能改;报价后组内任一镜被改、或分组变了,quote 作废(409),重新报价即可(免费)。' +
      CONFIRM_HINT,
    {
      episode_id: z.number().int().positive(),
      quote_id: z.string().describe('来自 quote_regenerate_scene_group'),
    },
    async ({ episode_id, quote_id }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/scene-groups/regenerate`, { quote_id })),
  )
  server.tool(
    'generate_scene_groups',
    '生成场景组(把连续镜头归组,连续长镜/批量出图的地基)。后台异步。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/scene-groups`)),
  )
  server.tool(
    'render_multi_aspect',
    '把成片按多个画幅(竖/横/方)重渲一版,便于多平台分发。免费(纯 ffmpeg),后台异步。',
    {
      episode_id: z.number().int().positive(),
      aspects: z.array(z.enum(['9:16', '16:9', '1:1', '4:5'])).optional().describe('目标画幅集'),
    },
    async ({ episode_id, aspects }) =>
      jsonResult(await client.producePost(`/episodes/${episode_id}/render-multi-aspect`, aspects ? { aspects } : {})),
  )

  // ========== P2 · 口型 / 海报封面 ==========
  const LIPSYNC_UNAVAILABLE_HINT =
    '\n★收到 **503 code=lipsync.unavailable** = 平台当前没有可用的口型服务,本次未提交、未扣费,重试无用;' +
    '按返回的 alternatives 改走别的路(重生该镜视频 / 定向编辑 / 只换音频——最后一个不改嘴型)。'
  server.tool(
    'lipsync_shot',
    '给单镜做口型同步(对白与人物嘴型对齐)。按用量后付。' + LIPSYNC_UNAVAILABLE_HINT,
    { storyboard_id: z.number().int().positive() },
    async ({ storyboard_id }) => jsonResult(await client.producePost(`/storyboards/${storyboard_id}/lipsync`)),
  )
  server.tool(
    'lipsync_episode',
    '给整集批量口型同步。后台异步,按用量后付。用 get_lipsync_status 查进度。' + LIPSYNC_UNAVAILABLE_HINT + VIDEO_QC_HINT,
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/lipsync-batch`)),
  )
  server.tool(
    'get_lipsync_status',
    '查整集口型同步进度。免费。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/lipsync-status`)),
  )
  server.tool(
    'generate_episode_poster',
    '给某一集生成海报图。图片步,按用量后付。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/poster`)),
  )
  server.tool(
    'generate_drama_poster',
    '给整部剧生成海报图(KV)。图片步,按用量后付。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/poster`)),
  )
  server.tool(
    'generate_cover',
    '给整部剧生成片头封面图。图片步,按用量后付。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/cover`)),
  )

  server.tool(
    'get_episode_poster_card',
    '读某一集的片尾海报卡现值(免费)。source=episode 是本集自己设的;drama-default 是回退到剧级 poster_card_default;none 是成片不带片尾海报卡。set_episode_poster_card 是**整组覆盖**,改之前先读。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.produceGet(`/episodes/${episode_id}/poster-card`)),
  )
  server.tool(
    'set_episode_poster_card',
    '给某一集设/改/清**片尾海报卡**:一张静帧图接在成片最末尾(片尾 logo、主视觉 KV、关注二维码 + 一句 CTA),免费纯数据。' +
      '一集最多 5 张,依次播放;**整组覆盖**(先 get_episode_poster_card 读现值),posters=[] 清空本集(之后回退剧级 poster_card_default,剧级也没有就不带)。' +
      '图先用 upload_image 上传拿 https 地址;要 AI 出一张海报用 generate_episode_poster(出图完成会自动挂成本集海报卡)。' +
      '填错直接 400 报出是哪一张哪个字段,不会「保存成功、成片里没有」。改完调 compose_episode 重新终拼生效(rerender_episode 沿用已存时间轴,带不上)。' +
      '★片尾 logo 别用旁白卡镜 + upload_shot_footage 做——旁白卡镜不使用上传的视频,会被拒。★别自己下载成片拼尾帧再上传。',
    {
      episode_id: z.number().int().positive(),
      posters: z.array(z.object({
        image_url: z.string().min(1).describe('海报主视觉图:upload_image 返回的 https 地址或 static/ 路径'),
        fit: z.enum(['cover', 'contain']).optional().describe('cover=铺满后裁切(默认,图按成片画幅做时用);contain=完整显示、四周留黑(logo / 比例不同的图用它)'),
        duration_ms: z.number().int().min(800).max(30000).optional().describe('这张显示多久,默认 3500'),
        fade_in_ms: z.number().int().min(0).max(5000).optional().describe('淡入毫秒,默认 500'),
        fade_out_ms: z.number().int().min(0).max(5000).optional().describe('淡出毫秒,默认 500'),
        qr_url: z.string().optional().describe('可选:二维码图地址,叠在右下角(白底)'),
        cta_text: z.string().max(60).optional().describe('可选:底部一句号召文案(≤60 字),只写客户给的'),
        cta_color: z.string().optional().describe('CTA 文字色 #RRGGBB,默认白'),
        font: z.string().optional().describe('CTA 字体名,默认 Noto Sans CJK SC(渲染机已装的才生效)'),
      })).max(5).describe('整组海报卡(顺序即播放顺序);[] = 清空本集'),
    },
    async ({ episode_id, posters }) =>
      jsonResult(await client.producePut(`/episodes/${episode_id}/poster-card`, { posters })),
  )

  // ========== P2 · 音效 / 特效 / 转场 ==========
  server.tool(
    'generate_sfx',
    '给整集自动匹配+生成音效(SFX)。后台异步,按用量后付。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/sfx`)),
  )
  server.tool(
    'generate_effects',
    '给整集自动匹配视觉特效。后台异步,按用量后付。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/effects`)),
  )
  server.tool(
    'generate_transitions',
    '给整集自动加转场(闪白/玻璃碎裂等)。后台异步。',
    { episode_id: z.number().int().positive() },
    async ({ episode_id }) => jsonResult(await client.producePost(`/episodes/${episode_id}/transitions`)),
  )

  // ========== P2 · 品牌片交付物 / 广告商品库 ==========
  server.tool(
    'get_deliverables',
    '品牌片:读交付物树(海报/母版/分轨/各平台版等)。免费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/deliverables`)),
  )
  server.tool(
    'generate_deliverables',
    '品牌片:一键生成全部交付物。后台异步,按用量后付。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.producePost(`/dramas/${drama_id}/deliverables`)),
  )
  server.tool(
    'add_product',
    '★广告项目必做:往商品库加一个商品(名称/卖点/图),是广告的**主体**——出视频时按分镜文本匹配产品图当锚,' +
      '不建产品库镜头里的产品会漂移/瞎编。建完用 generate_product_sheet 出设定图(锚更稳)。免费(仅建条目)。',
    {
      drama_id: z.number().int().positive(),
      name: z.string().min(1),
      description: z.string().optional().describe('卖点/描述'),
      image_url: z.string().optional().describe('商品图 URL(先 upload_image 拿)'),
    },
    async ({ drama_id, ...fields }) => jsonResult(await client.producePost(`/dramas/${drama_id}/products`, fields)),
  )
  server.tool(
    'list_products',
    '广告项目:列出商品库。免费。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/products`)),
  )
  server.tool(
    'generate_product_sheet',
    '★广告项目:给商品库里某商品 AI 出设定图(广告露出锚)。商品无设定图 → 出视频时按分镜 grep 产品名取图当锚会落空、产品漂移。图片步,按用量后付不欠费。',
    { product_id: z.number().int().positive() },
    async ({ product_id }) => jsonResult(await client.producePost(`/products/${product_id}/sheet`)),
  )

  // ========== AI 声音克隆(voice cloning)==========
  // 音色是**独立资产**:克隆 → 试听下载,全程不需要角色。绑角色只是「要出片」时的
  // 可选下游动作。voice_id 形如 `lib:12`,克隆/列表/试听/绑定四处同一命名空间。
  server.tool(
    'clone_voice',
    '从一段**已授权**的音频样本克隆音色,返回 voice_id。**不需要先有角色或剧目**。' +
      '⚠️ 样本必须是本人/持权人**同意授权**的声音(否则侵权,与真人/版权门同理)。' +
      '样本会自动转写出配套文本(零样本克隆需要),10 秒左右清晰人声即可,别用纯音乐/静音。' +
      '按平台价计费(每个音色一口价)。克隆完可直接 speak_with_voice 试听下载;' +
      '只有要用它配音出片时,才需要再 set_character_voice 绑到角色。',
    {
      name: z.string().min(1).describe('音色命名(便于管理)'),
      sample_file_path: z.string().optional().describe('本地授权音频样本路径(mp3/wav/m4a,自动上传;与 sample_url 二选一)'),
      sample_url: z.string().optional().describe('已上传到 COS 的样本 URL(与 sample_file_path 二选一)'),
      notes: z.string().optional().describe('备注(可选)'),
    },
    async ({ name, sample_file_path, sample_url, notes }) => {
      let url = sample_url
      if (!url && sample_file_path) url = await client.uploadLocalFile(sample_file_path, 'audio')
      if (!url) throw new Error('需要 sample_file_path(本地样本自动上传)或 sample_url(已上传的 URL)')
      return jsonResult(await client.producePost('/voice-clones', notes ? { name, sample_url: url, notes } : { name, sample_url: url }))
    },
  )
  server.tool(
    'speak_with_voice',
    '让某个音色说一段任意文本,返回可下载的音频 URL。**不需要角色、不需要剧目**——' +
      '克隆完先用它验收音色像不像,或直接把音频拿去别处用。按文本长度计费(tts 档)。' +
      '\n★外语:俄语等西里尔/希腊/阿拉伯文字会自动改用多语种引擎(CosyVoice3)合成;' +
      '但用中文样本的音色说外语是跨语种克隆,口音偏生硬——要自然的外语配音,先用 design_voice 以目标语言的试听句设计一个音色再用。',
    {
      voice_id: z.string().describe('来自 clone_voice / list_voices 的 voice_id(形如 lib:12)'),
      text: z.string().min(1).max(500).describe('要让这个音色说的话(上限 500 字)'),
    },
    async ({ voice_id, text }) => {
      const id = String(voice_id).replace(/^lib:/, '')
      return jsonResult(await client.producePost(`/voice-clones/${id}/speak`, { text }))
    },
  )
  server.tool(
    'list_voices',
    '列出可用音色:我克隆的私有音色 + 平台公共音色(voice_id/名字/试听样本)。免费。',
    {},
    async () => jsonResult(await client.produceGet('/voice-clones')),
  )
  server.tool(
    'delete_voice',
    '删除我音色库里的一个克隆音色(平台公共音色不可删)。免费。',
    { voice_id: z.string().describe('形如 lib:12') },
    async ({ voice_id }) => jsonResult(await client.produceDelete(`/voice-clones/${String(voice_id).replace(/^lib:/, '')}`)),
  )
  // ========== 音色设计(voice design)==========
  // 没有样本时用一句话描述造声音。三步:design_voice → get_voice_design(轮询+试听)→ save_designed_voice,
  // 拿到的 voice_id 与克隆音色同一命名空间(lib:N),再 set_character_voice 绑角色。
  server.tool(
    'design_voice',
    '**没有声音样本时**,用一句话描述造一个新音色(例如给旁白或某个角色一把专属的声音)。' +
      '提交后后台生成几条候选(约 1~3 分钟),用 get_voice_design 轮询并试听,挑一条 save_designed_voice 存入音色库。' +
      '**生成免费**(每人同时 1 个任务、24 小时 30 次);保存时按声音克隆同价扣费。' +
      '\n★描述写「要什么」比写「不要什么」有效:年龄、性别、音色(低沉/清亮/沙哑/气声)、语速、情绪。' +
      '\n★必须挑一条定下来再配音:同一句描述每次生成都是另一个人,只有定样后克隆,整集才是同一把声音。' +
      '所以没有「按描述直接配整集」的工具,这是刻意的。' +
      '\n★别拿真人/名人的名字当描述去模仿特定人的声音(与声音克隆同一条授权红线)。',
    {
      description: z.string().min(1).max(200).describe('一句话描述想要的声音'),
      text: z.string().optional().describe('试听句(中日韩 14~28 字;俄语/英语等按词计 8~20 词;可不填,不填用中文通用问候语)。' +
        '要做外语配音就用目标语言写试听句——定样音与配音同语种,克隆才自然。太短不够克隆,太长存入时会被截断'),
      n: z.number().int().min(1).max(3).optional().describe('候选条数,默认 3'),
    },
    async ({ description, text, n }) => jsonResult(await client.producePost('/voice-designs', {
      description, ...(text ? { text } : {}), ...(n ? { n } : {}),
    })),
  )
  server.tool(
    'get_voice_design',
    '查 design_voice 任务的进度。status=done 后把每条候选下载成本地 wav(返回 local_path),' +
      '交给客户试听挑选;queued/waiting_memory/running 时过十几秒再查。免费。候选保留 6 小时。',
    { design_id: z.string().describe('design_voice 返回的 design_id') },
    async ({ design_id }) => {
      const v: any = await client.produceGet(`/voice-designs/${encodeURIComponent(design_id)}`)
      if (v?.status !== 'done' || !Array.isArray(v?.candidates)) return jsonResult(v)
      // 落在固定的系统临时目录下,目录名只取 design_id 里的安全字符——调用方决定不了写到哪里
      const dir = join(tmpdir(), 'starreel-voice-designs', String(design_id).replace(/[^0-9a-f.]/gi, '').slice(0, 80))
      mkdirSync(dir, { recursive: true })
      const candidates = []
      for (const c of v.candidates) {
        const a: any = await client.produceGet(`/voice-designs/${encodeURIComponent(design_id)}/audio/${c.index}`)
        const localPath = join(dir, `candidate_${c.index}.wav`)
        writeFileSync(localPath, Buffer.from(String(a?.audio_base64 || ''), 'base64'))
        candidates.push({ index: c.index, seconds: c.seconds, local_path: localPath })
      }
      return jsonResult({ ...v, candidates, next: '让客户试听后挑一条 → save_designed_voice(index, name)' })
    },
  )
  server.tool(
    'save_designed_voice',
    '把客户挑中的那条候选存进音色库,返回 voice_id(形如 lib:12)。**按声音克隆同价扣费**(同一条重复保存不重复扣)。' +
      '之后用 set_character_voice 绑到角色、或 set_narrator_voice 设为本剧旁白,才会用它配音;也可以先 speak_with_voice 试听更多句子。',
    {
      design_id: z.string(),
      index: z.number().int().min(0).describe('get_voice_design 候选里的 index'),
      name: z.string().min(1).max(60).describe('给这个音色起个名字'),
    },
    async ({ design_id, index, name }) =>
      jsonResult(await client.producePost(`/voice-designs/${encodeURIComponent(design_id)}/save`, { index, name })),
  )
  // ========== 剧级旁白音色 ==========
  server.tool(
    'get_narrator_voice',
    '查本剧旁白现在用的是什么声音、来自哪里。免费。' +
      '\nsource:explicit=客户为本剧配的旁白音色;sole_protagonist=剧里只有一个出镜角色,旁白借用其音色;' +
      'derived=平台按剧自动挑的旁白音色;fixed=平台统一兜底旁白声(所有没配旁白的剧都是这个声音)。' +
      '\n★不是 explicit 时,建剧/配音阶段主动问客户要不要给本剧旁白设计一个专属声音(design_voice → save_designed_voice → set_narrator_voice)。',
    { drama_id: z.number().int().positive() },
    async ({ drama_id }) => jsonResult(await client.produceGet(`/dramas/${drama_id}/narrator-voice`)),
  )
  server.tool(
    'set_narrator_voice',
    '把音色库里的一个声音设为**本剧旁白**。免费。' +
      '角色表里没有「旁白」时自动补建(旁白也是一个角色);旁白、画外音这类旁白角色全部绑同一个声音。' +
      '\n典型流程:design_voice(按描述造)/ clone_voice(客户自己的录音)→ get_voice_design 试听 → save_designed_voice 存库 → set_narrator_voice。' +
      '\n★之前按旧声音合成的旁白配音会作废,下次配音 / 出视频叠旁白时用新声音;已出好的原声视频要换旁白用 revoice_narration。' +
      '\n★只用客户有权使用的声音(自己的录音、设计的声音、公共音色);别拿真人/名人的声音样本冒充。',
    {
      drama_id: z.number().int().positive(),
      voice_id: z.string().describe('音色库 voice_id(形如 lib:12;来自 save_designed_voice / clone_voice / list_voices)'),
    },
    async ({ drama_id, voice_id }) =>
      jsonResult(await client.producePost(`/dramas/${drama_id}/narrator-voice`, { library_id: voice_id })),
  )
  server.tool(
    'set_character_voice',
    '把音色绑到某角色,之后 generate_tts 用它给该角色配音。免费。' +
      '只有要出片时才需要这步——克隆和试听都不需要角色。' +
      '\n★★【原声剧(use_clip_audio=true,默认)里这一步就是「锁声线」】绑的是**客户自己的授权音色**' +
      '(clone_voice 克隆的 / 客户上传的,不是公共音色)时,之后生成的视频会把这段声音直接交给视频厂商当参考音频,' +
      '厂商按它发声、口型天然同步——否则每个组/单镜各自采样嗓音,同一角色前后镜声线会漂。' +
      '公共音色只用于 TTS 配音,不会交给厂商。' +
      '\n★代价:该角色出场的镜头生成视频时不再喂定妆视频锚(参考视频的音轨会压过参考音频,只能二选一),' +
      '人物身份改由定妆图/设定图承担——所以绑之前先确认定妆图、设定图已经到位。' +
      '\n★只对**绑定之后**生成的视频生效:要先绑、再 generate_videos。已经出好的视频要统一声线,' +
      '用 repair_episode_dialogue(only_flagged=false,克隆音重配整句、不重生视频、按 TTS 档计费)最省;' +
      '重生视频(regenerate_shot_video)也行但贵几个数量级。' +
      '\n★绑好后 assign_voices 不会再覆盖这个角色(客户自己的声音优先级最高)。',
    {
      character_id: z.number().int().positive(),
      voice_id: z.string().describe('来自 clone_voice / list_voices 的 voice_id(形如 lib:12)'),
    },
    async ({ character_id, voice_id }) =>
      jsonResult(await client.producePost(`/characters/${character_id}/voice`, { voice_id })),
  )
  server.tool(
    'set_voice_anchor_from_shot',
    '从本剧某一镜选定角色的声线(声音基准)。免费。不需要客户提供外部音源——就用片子里这个角色已经念出来的声音。' +
      '\n★★【原声剧(use_clip_audio=true,默认)里这就是「锁声线」】选定后,之后生成的视频会把这段声音交给视频厂商当参考音频,' +
      '同一角色前后镜的嗓音跟它走;不锁的话每镜由厂商各自采样,前后镜声线会漂。' +
      '\n★选哪一镜:该角色**独自说话、台词较长、没有背景音乐和别人插话**的镜;start_s/dur_s 可只截其中一段(不传则取默认窗口,时长会按各引擎上限自动钳制)。' +
      '\n★只对**之后**生成的视频生效。锁之前已经出好的镜会出现在 get_pipeline_status 的 native_voice_anchor.stale_shots 里,' +
      '用 regenerate_shot_video 重出才会统一。所以最省的做法是:每个说话角色先出一镜、选定声线,再批量出其余镜。' +
      '\n★台词栏为空也能用:以实际音频为准——平台用已标定的人声探测确认所选区间里有人声,并把转写文字当锚文本;' +
      '探测不到人声、或转写不出可用文字就拒(锚选错会污染此后所有镜的嗓音,宁拒不猜)。响应里 text_source 标明文本来自台词还是转写。' +
      '\n★先 preview:true 试听:只截取并返回 preview_url 与锚文本,**不写入角色**;听着对再去掉 preview、用同样的 start_s/dur_s 正式提交。' +
      '\n★去环境音与验收(平台按剧开启时生效,响应里有 hygiene 字段):自动剔除两句之间的纯环境音停顿,并测样本底噪(noise_floor_before/after,阈值 threshold)。' +
      'preview 时 preview_url 是**清理后**的样本、raw_preview_url 是原样本——**请让客户前后对比试听**。' +
      'verdict=fail 表示人声下面垫着明显的环境声或音乐(剔停顿救不了,克隆和视频厂商会把它当音色学走),正式提交会被拒:' +
      '换一镜念得更干净的、或调 start_s/dur_s 避开背景声;只有客户听过后明确坚持,才带 allow_issues:true 写入。' +
      '\n★有客户授权的外部音源时改用 clone_voice + set_character_voice;两者二选一,后设的覆盖先设的。',
    {
      character_id: z.number().int().positive(),
      storyboard_id: z.number().int().positive().describe('本剧里已出视频、该角色在里面说话的镜(台词栏为空时以实际音频为准)'),
      start_s: z.number().min(0).optional().describe('可选:从该镜第几秒开始截'),
      dur_s: z.number().positive().optional().describe('可选:截多长(秒)'),
      preview: z.boolean().optional().describe('true=只截取试听、返回 preview_url 与锚文本,不写入角色。建议先试听再正式提交'),
      allow_issues: z.boolean().optional().describe('声线样本验收未达标(hygiene.verdict=fail)时,客户听过试听后明确坚持使用才传 true;否则不要传'),
    },
    async ({ character_id, ...rest }) =>
      jsonResult(await client.producePost(`/characters/${character_id}/voice-anchor-from-shot`, rest)),
  )

  // ── 素材交接包：客户自己拼片的通道 ──────────────────────────────────────
  // 与 compose_episode 的分工：compose_episode = 「平台替你拼」；本组工具 = 「素材给你，
  // 你自己决定转场、自己拼」。两条路都不丢客户的对白/音效/配乐/字幕成果。
  server.tool(
    'export_handoff_pack',
    '启用交付追溯后会保存不可变导出清单（不改素材）。保留 pack_id 和 manifest_sha256，回传外部成片时引用。' +
    '导出本集「素材交接包」清单:逐镜裸片 + 对白音轨 + 音效 + 配乐 + 字幕的可下载 URL,' +
      '交给你在**自己那边**完成转场决策、拼接、混音、烧字幕——平台不参与终拼。免费,零扣费。\n' +
      '★本地调色/第三方 AI 后期:purpose=local_color;只有图片时传 media_type=images,无需生成视频。' +
      '本模式保留源文件、关闭导出包的自动 LUT、附带后期说明和本地对比页流程;不上传第三方、不收费生成、不回填平台。' +
      '图片来源可能已有处理,不能把所有导出图承诺为未调色原片。\n' +
      '\n【推荐流程】① 调本工具拿 manifest;② 按 clips[].url 把裸片下载到本地;' +
      '③ 你自己看片判断每个接缝该用什么转场(manifest 给了 scene_boundary 场景边界作判据),' +
      '写一份 plan.json;④ 用 get_handoff_toolchain 拿到 compile_timeline.py 展开时间轴、' +
      'assemble.sh 装配出成片。工具链已经把「加了重叠转场之后字幕/对白/音效怎么跟着位移」算好了。\n' +
      '\n【四个不看就会翻车的事实】\n' +
      '① **人声在哪要逐镜读 `shots[].voice_track.location`,不能读整集的 audio_contract.mode**——' +
      '后者是整剧级声明,而全画外旁白镜的旁白是平台在完成侧混进裸片的,同一集里逐镜可以不同。' +
      '四种取值各有各的处置:`separate_file`=对白在 dialogue_audio,不铺这镜就没台词;' +
      '`baked_in_clip`=已在裸片音轨里,再叠一遍会双声;' +
      '`missing`=**平台侧确认缺失**(旁白补偿失败),字幕还在但声音哪都没有——回平台重生成该镜,' +
      '拉长转场掩盖不了;`unknown`=有台词却查不到来源,**必须试听裸片**再决定。' +
      '★有字幕从来不等于有声音:字幕是逐句的,音频是逐镜的。`conflicts_with_contract=true` 的镜' +
      '以实测为准,notes 里已按镜号点名。\n' +
      '② 每镜必须按 trim_head_ms / duration_ms 裁剪再用;直接拼整条裸片会把平台已经 QC 掉的' +
      '首尾形变帧一起拼进去。★manifest_version=0.2 起入出点投影自平台终拼时间轴(与 build_av_timing_contract、' +
      '平台成片同一套),clip.url 是时间轴实际用的那个文件(clip.source_kind);0.1 时代交接包自算的 trim 与成片对不上。' +
      'speed_factor≠1 要按倍率变速、freeze_pad_ms>0 要克隆末帧补齐(duration_ms=(out_ms−in_ms)/speed_factor+freeze_pad_ms),' +
      '否则总长对不上;subtitles_burned_in=true 别再烧字幕,color_graded=true 别再套 LUT;' +
      'trim_basis≠platform_timeline 的镜是整条不裁,notes 写了原因。工具链只认 0.1 的旧副本会拒收 0.2,重新 save_handoff_toolchain。\n' +
      '③ 字幕 cue、dialogue_audio.offset_ms、sfx[].offset_ms 的基准都是「该镜 trim 之后的第 0 毫秒」,' +
      '不是成片绝对时间。你加多少重叠转场都不用改它们——交给 compile_timeline.py 展开,别手算累加。\n' +
      '④ **想在本地换旁白,读 `shots[].narration`,别把 clip 原声整段丢掉**:`clip_contains_narration` 说 clip 里有没有旁白;`clean_vendor_clip` 是不含平台旁白的干净厂商原片(画面与原片逐帧相同,拿它的音轨垫底再铺新旁白);`narration_stem` 是旁白独立轨(offset_ms 相对原片第 0 毫秒,已按平台摆放位置排好)。`status=not_retained` 是留档上线前出的存量镜,平台侧已拿不到干净原声,要么重生成该镜视频、要么整段替换 clip 音轨;`aligned_with_clip=false`(发的是合成片/口型片)时间基准与 clip 不同,入出点不能直接套用;`contains_vendor_speech=true` 的干净原片里有厂商自己念出的人声,别直接垫底。纯加字段,manifest_version 仍 0.2,fetch_pack.py 会一并下载。\n' +
      '\n拼之前先跑 build_av_timing_contract → get_av_timing_contract(免费):逐镜实测源片时长、平台终拼的入出点/转场占用/定格补帧、人声已混入视频还是独立轨,拿它核对你的时间轴总长。' +
      '\n想让平台代拼、要平台级质量闸(终拼预检/音画等长/响度母带),改用 compose_episode。',
    {
      episode_id: z.number().int().positive(),
      media_type: z.enum(['videos', 'images']).optional().describe('默认 videos；images 导出现有首尾帧并自动走本地后期流程'),
      purpose: z.enum(['assembly', 'local_color']).optional().describe('默认 assembly 保持平台装配；local_color 交接本地调色，关闭本包自动 LUT'),
      color_goal: z.string().max(4000).optional().describe('客户的后期目标与保护项；作为说明保存，不发送给模型'),
    },
    async ({ episode_id, media_type, purpose, color_goal }) => {
      if (media_type === 'images') {
        const manifest:any = await client.produceGet(`/episodes/${episode_id}/handoff-pack?media_type=images`)
        return jsonResult(localColorHandoff(manifest, color_goal, manifest.missing_shots??[]))
      }
      const manifest: any = await client.produceGet(`/episodes/${episode_id}/handoff-pack${purpose==='local_color'?'?purpose=local_color':''}`)
      if (purpose === 'local_color') return jsonResult(localColorHandoff(manifest, color_goal))
      return jsonResult({
        ...manifest,
        assembly_guide: {
          step_1_download:
            '按 shots[].clip.url / dialogue_audio.url / sfx[].url / bgm[].url 下载素材。' +
            'URL 到 expires_at 失效,过期重新调本工具。',
          step_1b_verify_voice:
            '★下载完先核对声音,再动剪辑。**逐镜**读 voice_track.location 决定这镜的人声该不该铺、' +
            '能不能叠;location="unknown" 的镜**必须实际试听裸片**,不能凭字幕存在推定有声音;' +
            'location="missing" 的镜先回平台重生成,别开始剪。' +
            'clip.probed_has_audio_stream=false 表示平台实测这条裸片连音轨流都没有——' +
            '注意反过来不成立:有音轨不代表有人声,全旁白镜的环境音本来就是要求厂商出的。\n' +
            '★再**逐行**读 shots[].spoken_lines[]:字幕是逐句的、音频是逐镜的,' +
            '「这镜有字幕」推不出「每句都有声音」。每行带 speaker / text / voice_status,' +
            '把它当逐句核对清单用。voice_status="caption_no_voice" 的行是字卡文本,' +
            '**本来就没有配音**(平台侧也是当独立字幕呈现的)——不是缺失,别去补一段不该存在的配音。',
          step_2_decide_transitions:
            '自己分析画面决定每个接缝的转场。scene_boundary="start" 是换场(适合给转场),' +
            '"continue" 是同场景(平台默认硬切——同场景逐镜叠化是"幻灯片拼凑感"的主因)。' +
            'transition_hint 是平台建议,你可以覆盖。',
          step_3_plan_json:
            '写 plan.json:{"transitions":[{"before_shot":3,"type":"fade","overlap_ms":300}]}。' +
            'type 接受预设 id(fade/flash_white/whip_pan…)、导演语义键' +
            '(match_cut/smash_cut/cross_dissolve…)、或直接给 ffmpeg xfade 名。' +
            'overlap_ms 不填就用该预设的规范时长。',
          step_4_assemble:
            'save_handoff_toolchain 把三个脚本落到本地目录,然后:\n' +
            '  python3 fetch_pack.py manifest.json -o ./pack   # 下载素材 + 内联字幕落成 SRT\n' +
            '  python3 compile_timeline.py ./pack --transitions plan.json\n' +
            '  ./assemble.sh ./pack out.mp4 plan.json',
          gotchas: [
            'voice_track.location="baked_in_clip" 的镜**不要**再铺 dialogue_audio,那一镜的人声已经在裸片音轨里,' +
              '叠上去是同一句话说两遍(全画外旁白镜最常见)。',
            'subtitle.cues 的文本已剥掉说话人前缀与画外标记(与平台烧字幕同一条清洗),直接烧即可,' +
              '别再自己解析「名:」——但 cues 的**切分**是按语音停顿来的,与 spoken_lines 的行不是一一对应,' +
              '逐句核对声音请用 spoken_lines,不要按 cue 条数推定句数。',
            'clip.duration_source="authored" 的镜是 probe 失败退回声明时长的,请自行 ffprobe 校正,否则拼接有累积误差。',
            'render_target.color_lut 非 null 时,裸片是**未调色**的:必须施加随包的 haldclut 查找表,' +
              '否则你的成片与平台成片有色差。fetch_pack.py 会下载它、assemble.sh 会自动施加。',
            '重叠转场会让其后所有镜整体前移且误差累积——用 compile_timeline.py 算,不要手算。',
            '闪白/闪黑(flash_white/flash_black)是硬切+片头闪光,不能走 xfade,否则双重闪且破坏口型。工具链已处理。',
            '响度必须两 pass 线性母带;单 pass 动态 loudnorm 会把对白间隙的 BGM 上提,让配乐增益调了等于没调。',
            '侧链避让的 key 必须是纯人声轨,混进音效会让打击音也把 BGM 压下去,听感是配乐一惊一乍。',
          ],
          toolchain:
            'save_handoff_toolchain 直接把工具链写到你的工作目录(推荐);或 get_handoff_toolchain 拿源码自己保存。',
        },
      })
    },
  )
  server.tool(
    'get_handoff_toolchain',
    '拿到素材交接包的装配工具链源码(compile_timeline.py 时间轴编译器 / assemble.sh ffmpeg 装配脚本)。' +
      '免费。本工具只返回源码文本,**不会**在你机器上写文件——请自行保存到工作目录再执行。\n' +
      'compile_timeline.py 负责把「镜相对」的字幕/对白/音效锚点展开成你自己时间轴上的绝对时间码,' +
      '并处理重叠转场引起的整体位移;assemble.sh 是从裸片到成片的完整 ffmpeg 装配基线' +
      '(裁剪→规范化→拼接/xfade→配乐侧链→字幕→两 pass 母带)。' +
      '依赖 ffmpeg(烧字幕需带 libass)、ffprobe、jq、python3。',
    {
      script: z.enum([...TOOLCHAIN_FILENAMES, 'all']).optional().describe('要哪个;缺省 all'),
    },
    async ({ script }) => {
      const want = script && script !== 'all' ? [script] : [...TOOLCHAIN_FILENAMES]
      const files: Record<string, string> = {}
      for (const f of want) {
        try {
          files[f] = readFileSync(join(HANDOFF_ASSETS, f), 'utf8')
        } catch (e: any) {
          files[f] = `// 读取失败: ${e?.message || e}`
        }
      }
      return jsonResult({ files, usage: TOOLCHAIN_USAGE, note: TOOLCHAIN_NOTE })
    },
  )
  server.tool(
    'save_handoff_toolchain',
    '把装配工具链(fetch_pack.py / compile_timeline.py / assemble.sh)直接写到你本地的一个目录,' +
      '省掉自己复制粘贴。免费。目录必须**已存在**且是绝对路径;文件名固定,不接受自定义。\n' +
      '拒绝写入隐藏目录(~/.ssh、~/.config、.git…)与系统目录——这是写盘不是读盘,覆盖错地方不可逆。\n' +
      '落盘后完整流程:\n' +
      '  python3 fetch_pack.py manifest.json -o ./pack   # 下载素材、内联字幕落成 SRT\n' +
      '  python3 compile_timeline.py ./pack [--transitions plan.json]\n' +
      '  ./assemble.sh ./pack out.mp4 [plan.json]',
    { dir: z.string().describe('已存在的绝对路径目录,如 /Users/me/work/starreel-pack') },
    async ({ dir }) => {
      const safe = assertSafeToolchainDir(dir)
      const written: Array<{ file: string; bytes: number; mode: string }> = []
      for (const f of TOOLCHAIN_FILENAMES) {
        const body = readFileSync(join(HANDOFF_ASSETS, f), 'utf8')
        const dest = join(safe, f)
        writeFileSync(dest, body, 'utf8')
        // .sh 要可执行,否则第三方还得自己 chmod 一次才跑得起来
        if (f.endsWith('.sh')) chmodSync(dest, 0o755)
        written.push({ file: dest, bytes: Buffer.byteLength(body), mode: f.endsWith('.sh') ? '0755' : '0644' })
      }
      return jsonResult({ written, usage: TOOLCHAIN_USAGE, note: TOOLCHAIN_NOTE })
    },
  )
}
