/**
 * 功能地图 —— 单一真相源。三个消费方都从这里取数：
 *   · index.ts 的 server 级 instructions(客户端 initialize 时拿到、通常注入系统提示);
 *   · get_capabilities_guide 工具(agent 主动查"你们能做什么/客户这种材料该走哪条通道");
 *   · 后端哨兵测试(引导里提到的每个工具名都必须真的注册了,工具改名/下线时测试会红,
 *     引导不会悄悄指向不存在的工具)。
 *
 * 为什么要有它:124 个工具各自的描述都很详细,但 agent 拿到工具清单后并不知道
 * 「客户手上这种材料该走哪条通道」(格式范本 / 分镜表直通道 / 自有素材上传 / 交接包 …),
 * 于是永远只走 set_script → rewrite_script 一条路——客户交的是成品分镜表也被改写成散文。
 * 工具描述回答"这个工具做什么",本文件回答"什么情况下该用哪个"。
 *
 * ★本文件不 import SDK、不联网、不读环境,后端测试可直接 import。
 * ★列表字段(use / tools / run / fix)里每一项以**工具名开头**,括号里写关键参数;
 *   散文字段里的工具名用反引号包住——referencedTools() 靠这两条约定抽名字。
 */

/**
 * 模型 × 题材的实时可用性只认 get_production_menu 的 availability,本文件不写「某模型某题材不可用」的结论。
 * 2026-10-16 起可用性唯一控制点是管理控制台「AI 服务商」卡片上的题材开关(短剧后端每分钟拉一次,菜单实时反映);
 * 10-15 曾在这里写死「seedance-2.5 真人题材暂未开放」,结果控制台开放后还得另发一版 MCP 才能改口——别再写回来。
 */
export const MODEL_AVAILABILITY_NOTE = '各引擎对写实真人/动漫等题材当前是否可用,以 get_production_menu 返回的 availability 为准(不可用的带 customer_note 与 expected_until,原样转告客户),不要凭本说明预设哪个模型不可用'

/**
 * 自由宽高比(Seedance 2.5 专属,后端 lib/free-aspect.ts 是判据唯一出处)的对外口径——
 * create_drama / update_project_settings 的 aspect_ratio 描述、WORKFLOW_HINT、建剧步 note 共用这一句,防多处漂移。
 * 厂商合同:2.5 的 ratio 只收 6 档 + adaptive,首帧任务输出跟随首帧比例;文生 / 参考生只出 6 档。
 * ⇒ 自由比例只在「有首帧的 2.5 单镜」上成立,场景组 / 参考图 / 关键帧组 / 纯文生都做不到。
 */
export const FREE_ASPECT_NOTE =
  '自由宽高比(灰度):除固定档外可传数值(2.35 / "2.35" / "2.35:1" / "47:20",宽÷高须在 0.4~2.5),平台规范成「比值:1」(两位小数,如 2.35:1)。' +
  '只支持 Seedance 2.5:本剧 video_engine 须为 seedance-2.5、image_model 须为 Seedream(doubao-seedream-*)、视频分辨率不能 4k;' +
  '视频按首帧尺寸出比例,所以每镜必须先有首帧——场景组 / 参考图生视频 / 关键帧组 / 纯文生视频不可用(厂商只出 6 档固定比例)。' +
  '按剧灰度,未开通的剧回 400(原样转告客户,改用固定档);建剧时只有全量开放才能直接设,否则先用固定档建剧、再用 update_project_settings 改'

export const GUIDE_VERSION = '2026-10-13'

export interface EntryPoint {
  /** 客户手上有什么(判别条件) */
  customer_has: string
  /** 按序调用的工具;括号里是关键参数/要点 */
  use: string[]
  /** 别走哪条路、为什么 */
  avoid?: string
  /** 一句话补充 */
  note?: string
  /** 全程免费 */
  free?: boolean
  /** instructions 里的一行版流程;不填则按 use 顺序用 → 串起来(有分支/并列的入口必须填,否则读起来像顺序链) */
  flow?: string
}

/** 按客户手上的材料选入口——这是 agent 最常缺的那张表。 */
export const ENTRY_POINTS: EntryPoint[] = [
  {
    customer_has: '小说 / 故事大纲 / 梗概(还不是剧本形态)',
    use: [
      'create_drama(建剧即设好 setting_brief/画幅/video_engine/image_model 等免费地基,别建空壳)',
      'set_script',
      'rewrite_script(auto 路由→创作型改写:AI 铺钩子与情感点)',
      'review_script',
    ],
    note: '改写成功一次后所有修改只走 `edit_rewritten_script` 点改,别重跑 `rewrite_script`(整篇重来,已改好的地方会退回)。',
  },
  {
    customer_has: '已写好的剧本(有场景头 + 对白行结构)',
    use: [
      'set_script',
      'rewrite_script(auto 路由→两步保真:台词逐句机器锁定、AI 不加戏)',
      'get_script(dramaturgy_suggestions 是 AI 识别到但没自动补的剧作缺口,转述给客户定)',
      'review_script',
    ],
    note: '客户要求逐句保留 → `update_project_settings` 设 rewrite_pipeline=two_pass + fidelity_enforce=1。改写仍是必经步:把稿子直接塞进 `edit_rewritten_script` 会 400。',
  },
  {
    customer_has: '想拿到别的 AI 平台自己改写 / 反馈「你们的 AI 改动太大」',
    use: [
      'get_script_format_spec(把 external_prompt + filled_example + markdown 连同原稿一起交给那个平台;务必带 filled_example)',
      'check_script_format(拿回整理稿先自查;errors 清零再往下;免费可反复跑)',
      'adopt_external_script(出口 A:外部稿含制作层标注 → 直接采用为可拍稿,我方 AI 不介入、秒级、不计费)',
      'set_script(出口 B:外部只做了剧情层 → 灌回原稿位,再 rewrite_script 走保真两步补标注)',
    ],
    avoid: '别把外部整理稿塞进 `edit_rewritten_script`(未跑过改写会 400);也别跳过 `check_script_format` 直接灌——格式不合规照样被闸拦,白跑一轮。',
    free: true,
    flow: 'get_script_format_spec → 交给外部平台改 → check_script_format(errors 清零) → 出口A adopt_external_script(含标注·直接采用·免费) 或 出口B set_script + rewrite_script(只有剧情层·平台补标注)',
  },
  {
    customer_has: '做完的成品分镜表(逐镜写了秒数 / 景别 / 运镜;常见于样片、交给电视台或品牌方的表)',
    use: [
      'get_storyboard_table_spec(先取契约:景别/运镜白名单、正文落点、字卡语法、给外部 AI 的提示词与成品示例)',
      'check_storyboard_table(导入前自检:与导入同一个解析器,errors 清零、warnings 逐条看——缺秒数/景别没认出/没画面叙述都会原样建进去)',
      'import_storyboard_table(不传 content 则读本集原始内容;本集已有分镜要 confirm_replace:true)',
    ],
    avoid: '绝不走 set_script→rewrite_script→generate_storyboards:改写会把秒数/景别/运镜/STYLE/字卡当非剧情内容剥掉(生产实测 8 镜 36 秒被拆成 20 镜 109 秒)。',
    note: '导入默认带 auto_complete(后台 AI 填专业字段 + 把每镜基础描述扩写成出图/视频提示词,文本步后付、调用前告知客户;auto_complete:false 只导入,但**不会生成构图契约**,回执 contract_coverage 会报缺几镜和可行补法,按它的 note 处理)——回执 started 后用 `get_autofill_status` 轮询到 done 再 `review_storyboards`;`[字卡 9s] 行一 | 行二` 会建成卡镜(成片层直接渲,不出图不出视频)。',
    free: false,
    flow: 'get_storyboard_table_spec → 外部工具按范本整理 → check_storyboard_table(errors 清零) → import_storyboard_table(默认 auto_complete) → get_autofill_status 到 done → review_storyboards',
  },
  {
    customer_has: '结构化数据(客户自己的工具 / 表格导出 / 第三方 AI 直接产 JSON,想一次建好本集分镜;角色/场景/道具仍由 extract_assets 提取)',
    use: [
      'get_bulk_import_spec(契约 + 模板 + 成品示例 + 枚举与上限,与校验器同源)',
      'check_bulk_import(同一份 zod 校验;引用不到的角色/场景、死镜、台词里的舞台指示都会报出来)',
      'bulk_import_storyboards(只建分镜、不建角色/场景/道具——先 extract_assets 再导,导入按名字绑定已有的;mode=merge 更新/保留,replace 替换全部需客户明确同意;自带的 image_prompt/video_prompt 逐字照用,没填的镜平台拼基础描述)',
    ],
    avoid: '别把 JSON 转成文本再走 import_storyboard_table,也别一条条 update_shot 手建——结构化数据就走结构化通道。',
    note: '自带 image_prompt/video_prompt 会逐字保留(只有 frame_visual_contract 这个内部帧契约被忽略),没填的镜平台拼基础描述;导入默认带 auto_complete(后台 AI 填专业字段,并只给平台拼基础描述的镜扩写出图/视频提示词,文本步后付、调用前告知客户)——回执 started 后 `get_autofill_status` 轮询到 done 再 `review_storyboards`。',
    free: false,
    flow: 'get_bulk_import_spec → check_bulk_import(errors 清零) → bulk_import_storyboards(默认 auto_complete) → get_autofill_status 到 done → review_storyboards',
  },
  {
    customer_has: '自有的定妆图 / 场景图 / 道具图 / 镜头图(客户真实素材)',
    use: [
      'upload_image',
      'set_character_portrait(须单人·单张单角度·无文字;换图后按 next_step 重出设定图,stale_frames 是要逐镜重生的镜;旧图只是解除引用不删除,old_assets 逐项列出)',
      'clear_shot_frame(清掉某镜旧尾帧再重生视频,免得旧人物被尾帧带回来;解除引用不删文件,still_referenced_by 列出仍用这张图的镜)',
      'upload_scene_image(须空景无人·无叠加文字)',
      'upload_prop_sheet',
      'upload_shot_frame(只用于客户自有真实素材)',
      'upload_shot_footage(客户自有整段视频当某镜成片:录屏/产品实拍/已有片段;登记后该镜不再 AI 出图出视频,终拼原样用,时长按素材回写;清除用 clear_shot_footage)',
    ],
    avoid: '要「改某一镜画面」走 `generate_shot_frame`(平台自动带该镜身份锚·场景道具参考·画风锚);只改一小块(修脸/闭嘴/去毛边/擦掉多余物件)走 `quote_local_frame_edit` → `local_frame_edit`(框外像素原样保留);别在外部工具画好再 `upload_shot_frame`——外部图没有任何锚,人物/服装/画风必漂。',
    flow: 'upload_image · set_character_portrait · upload_scene_image · upload_prop_sheet · upload_shot_frame(仅客户自有素材;要改画面走 generate_shot_frame) · upload_shot_footage(整段实拍/录屏当某镜成片)',
  },
  {
    customer_has: '自己的声音样本 / 指定音色',
    use: [
      'clone_voice(需客户对该声音有授权;按音色计费,失败自动退)',
      'speak_with_voice(任意文本试听)',
      'list_voices',
      'set_character_voice(绑到角色;传 voice_id 如 lib:12)',
      'set_narrator_voice(设为本剧旁白;没有旁白角色自动补建)/ get_narrator_voice(看旁白现在用的声音与来源)',
      'assign_voices',
    ],
    note: '所有项目默认视频原声(use_clip_audio=true,跳过 TTS);要配音把它设 false,并主动告诉客户可切换。' +
      '★原声剧里 set_character_voice 绑客户自己的授权音色 = 锁声线:之后出的视频把它交给厂商当参考音频,前后镜声线一致;' +
      '代价是该角色的镜不再喂定妆视频锚、身份靠定妆图/设定图。只对绑定之后出的视频生效——先绑再出视频;' +
      '已出好的视频用 repair_episode_dialogue(only_flagged=false)换轨统一,别整集重生。',
    flow: 'clone_voice → speak_with_voice(试听) → set_character_voice(原声剧:在 generate_videos 之前) / assign_voices',
  },
  {
    customer_has: '没有外部音源,想用片子里某个角色已经念出来的声音当基准',
    use: [
      'set_voice_anchor_from_shot(从本剧某一镜选定角色声线;免费;选该角色独自说话、台词较长、无配乐的镜)',
      'get_pipeline_status(native_voice_anchor:unanchored_speakers=还没锁的角色,stale_shots=锁之前出的、要重出的镜)',
      'regenerate_shot_video(重出 stale_shots)',
    ],
    note: '原声剧里这就是锁声线:之后出的视频把这段声音交给厂商当参考音频。只对之后出的视频生效——' +
      '最省的顺序是每个说话角色先出一镜、选定声线,再批量出其余镜。',
    flow: 'generate_videos(每个说话角色先出一镜) → set_voice_anchor_from_shot → generate_videos(其余镜) → get_pipeline_status 看 stale_shots',
  },
  {
    customer_has: '歌曲 + 歌词(MV)',
    use: [
      'create_drama(project_type=mv)',
      'set_mv_lyrics',
      'generate_mv_story',
      'generate_mv_script',
      'get_mv',
    ],
    note: 'MV 不走标准 `rewrite_script`(会被拦),之后回到 extract_assets → 分镜 → 出图的标准链。',
  },
  {
    customer_has: '只有歌词、没有歌曲(想做 MV)',
    use: [
      'create_drama(project_type=mv)',
      'set_mv_lyrics',
      'suggest_mv_song_styles',
      'quote_mv_song',
      'generate_mv_song',
      'get_mv_song',
      'select_mv_song',
    ],
    note: 'AI 作曲:用歌词生成带人声的整曲(每首按首计费,末尾带约 1 秒 AI 生成标识音)。' +
      '生成前必须问用户是否拥有歌词的使用权利,不能替用户确认;质检只是提示,让用户试听后再选。灰度中,未开放的剧返回 403。',
    flow: 'set_mv_lyrics → suggest_mv_song_styles → quote_mv_song(用户同意) → generate_mv_song → get_mv_song(试听) → select_mv_song → generate_mv_story → generate_mv_script',
  },
  {
    customer_has: '产品 / 品牌(广告、品牌微电影)',
    use: [
      'create_drama(project_type=ad 或 brand_film)',
      'add_product',
      'generate_product_sheet',
      'list_products',
      'render_multi_aspect(成片一源多画幅)',
    ],
    note: '广告改写自动走广告改写 agent;文字卡/品牌文案别写成台词(会被念出来)。',
  },
  {
    customer_has: '已生成的镜头 / 成片要改(改台词、裁剪、拆镜、重生某镜、换引擎)',
    use: [
      'scan_dialogue_coverage(先定病因:话没说完/念错/走到别的镜;免费)',
      'scan_intra_shot_cuts(「切太快」先看厂商有没有在单镜内自行硬切;免费)',
      'get_shot_prompts(读某镜的出图/视频提示词正文,免费;改提示词前先读现值)',
      'update_shot(景别/动作/台词/运镜等文本字段;image_prompt/video_prompt 提示词正文;character_ids 全量覆盖)',
      'replace_shot_dialogue',
      'repair_episode_dialogue(换音频不重生视频,按 TTS 费率,比重生便宜几个数量级)',
      'split_shot',
      'trim_shot',
      'set_shot_post(镜级终拼后期,免费:过轴镜水平镜像连声道对调 / 调色分组与参考镜拉平曝光白平衡 / J-cut 声音先于画面进;改完 compose_episode 重新合成)',
      'set_ambient_bed(整场环境声床,免费:一组镜共用一条连续底噪,跨镜不断、说话时自动压低;改完 compose_episode 重新合成)',
      'recommend_trim_window',
      'preview_seams / get_seam_previews(每道接缝一段 2 秒短片 + 边缘帧对照,与终拼同逻辑;查转场不必导整片;免费)',
      'build_av_timing_contract / get_av_timing_contract(逐镜音画时长契约:实测源片时长/入出点/定格与低运动尾段/人声混入视频还是独立轨/终拼起止与转场;与终拼同逻辑;免费)',
      'regenerate_shot_video',
      'edit_video_shot(就地编辑;get_edit_capabilities 先看当前引擎支持什么)',
      'repaint_shot_video / reskin_shot_video(保留原片动作、整体换人换装;get_repaint_capabilities 先看本剧开没开)',
      'rerender_episode(改完后免费重拼;换过音频的镜用 compose_episode)',
    ],
    note: '改了台词而视频已存在 → 视频仍念旧词,必须 `regenerate_shot_video`,重拼救不了。' +
      '换过音频的镜(replace_shot_dialogue / repair_episode_dialogue / revoice_narration / unify_voices / restore_original_audio)用 `compose_episode` 重拼,别用 `rerender_episode`——后者可能沿用旧时间轴仍播旧音频,字幕也不会按新音频重新对齐。',
    flow: 'scan_dialogue_coverage / scan_intra_shot_cuts 先定病因 → update_shot / replace_shot_dialogue / repair_episode_dialogue / split_shot / trim_shot / regenerate_shot_video / edit_video_shot → rerender_episode',
  },
  {
    customer_has: '一段现成视频(自有素材或已出的镜头),想保留动作、把人物 / 服装整体换掉(视频转绘)',
    use: [
      'get_repaint_capabilities(看本剧开没开、长镜头接力最多几段)',
      'upload_shot_footage(自有视频先登记成某镜实拍素材;已是本剧镜头则跳过)',
      'quote_repaint_shot_video → repaint_shot_video(按描述 + 参考图重画)',
      'quote_reskin_shot_video → reskin_shot_video(给一张换好装、与原片首帧构图对齐的首帧)',
      'get_repaint_status(按返回 id 查到完成)',
      'restore_repaint_original(不满意切回原片,免费)',
    ],
    avoid: '别拿 edit_video_shot 做整体换人换装(那是按指令局部改);超过约 14 秒先 split_shot。',
    flow: 'get_repaint_capabilities → upload_shot_footage(自有视频) → quote_repaint_shot_video / quote_reskin_shot_video → repaint_shot_video / reskin_shot_video → get_repaint_status',
  },
  {
    customer_has: '想自己剪:要逐镜素材包(裸片 / 对白轨 / 音效 / 配乐 / 字幕)',
    use: ['export_handoff_pack', 'get_handoff_toolchain', 'save_handoff_toolchain'],
    note: '与 `compose_episode` 二选一。★人声在哪要**逐镜**看 voice_track.location——整集的 audio_contract.mode 只是声明,' +
      '不是逐镜真值(全画外旁白镜的旁白是平台在完成侧混进裸片的);逐句核对看 spoken_lines,有字幕不等于有声音。' +
      '拼之前跑 build_av_timing_contract(免费):逐镜实测源片时长、平台终拼的入出点与转场占用、哪几镜旁白已混进视频(别再配音),拿它核对总时长。' +
      '完整流程见 local_postproduction 段。',
  },
  {
    customer_has: '多语言发行',
    use: ['translate_subtitles', 'update_project_settings(subtitle_secondary_lang 双语烧录 / subtitle_translation_only 仅译文)'],
  },
]

export interface PipelineStep {
  step: string
  tools: string[]
  billing: '免费' | '文本按 token 后付' | '报价确认后扣点' | '混合'
  gate?: string
  note?: string
}

/** 10 步产线(与 get_pipeline_status 的步序一致;不跳步)。 */
export const PIPELINE: PipelineStep[] = [
  {
    step: '1 建剧与项目设定',
    tools: ['list_project_options', 'create_drama', 'update_project_settings'],
    billing: '免费',
    note: 'setting_brief(世界观/ERA LOCK)、画幅、video_engine、image_model、cinematography_prompt/art_bible/visual_lock 都在这一步定;收费步前服务端会要求 setting_brief≥30 字 + aspect_ratio。' + FREE_ASPECT_NOTE + '。',
  },
  {
    step: '2 灌本',
    tools: ['set_script', 'import_storyboard_table(直通道:已有分镜表;先 get_storyboard_table_spec + check_storyboard_table)', 'bulk_import_storyboards(直通道:结构化 JSON;先 get_bulk_import_spec + check_bulk_import)', 'adopt_external_script(直通道:外部按范本产出的稿)'],
    billing: '免费',
  },
  {
    step: '3 AI 改写',
    tools: ['rewrite_script', 'get_script', 'edit_rewritten_script'],
    billing: '文本按 token 后付',
    gate: 'review_script(改写稿审查;免费;extract_assets / generate_storyboards 前必过)',
    note: '典型 2~4 分钟;60 秒内查不到不是失败,用 `get_run_status` 判断。',
  },
  {
    step: '4 提取资产(角色/场景/道具)',
    tools: ['extract_assets', 'get_characters', 'get_scenes', 'get_scene_variants', 'get_props', 'update_character', 'update_scene', 'update_prop', 'create_prop', 'mark_signature_prop'],
    billing: '文本按 token 后付',
    note: '角色外观唯一真相源 = 人物档案(`update_character` 改;客户确认后 profile_locked=1 锁定);别把角色外观写进 visual_lock/art_bible。' +
      '提取会自动建场景变体(光位/天气/破坏状态):出图只匹配已有图的变体,没图的不起作用、可以不出;光位变体会让同场不同镜背景不一,一致性优先时别批量出(`get_scene_variants` 看明细)。',
  },
  {
    step: '5 拆镜(纯文本,先于任何出图)',
    tools: ['quote_storyboards', 'generate_storyboards', 'get_storyboards', 'get_health_report', 'quote_autofill', 'autofill_storyboards', 'enhance_shot_prompts', 'complete_ending_motifs'],
    billing: '报价确认后扣点',
    gate: 'review_storyboards(分镜审查;免费;generate_frames 前必过)',
    note: '每镜 5-7 秒是对 AI 出视频优化的正常时长,别因「镜偏长」重拆;`generate_storyboards` 替换整集分镜,已有分镜需 confirm_replace。',
  },
  {
    step: '6 剧目级一致性资产(分镜后、出图前)',
    tools: [
      'generate_portraits_and_sheets(定妆图+设定图,一致性锚·两者都要:调一次推进一步,定妆图齐了再调一次出设定图)', 'quote_character_portraits(只报定妆图;设定图无需报价)',
      'generate_world_concept(默认必做,仍走报价)', 'generate_color_script',
      'generate_art_bible', 'extract_visual_lock', 'extract_setting_brief', 'generate_video_style',
      'set_episode_style(某一集用与剧级不同的画风:一部片两种画风时分成同剧两集,免费;设完先给本集出设定图)', 'get_episode_style',
      'quote_scene_images', 'generate_scene_images', 'generate_prop_sheet',
      'get_scene_prompt(读某场空景图的提示词正文,免费)', 'update_scene(image_prompt 改正文)', 'quote_regenerate_scene_image(单场重出报价,含可能派生的打光参考图)', 'regenerate_scene_image(单场重出,带 quote_id)',
    ],
    billing: '报价确认后扣点',
    note: '分镜后建只给出场角色出图更省。' +
      '★色彩脚本(generate_color_script)是主干步:出图/出视频按它注入调色指令,文本步无 quote_*,按用量后付。' +
      '★这一步的两个锚缺一不可:定妆图锚人(generate_portraits_and_sheets)、空景基板锚景(generate_scene_images)。' +
      '基板长期被第三方漏掉——跳过不报错、不被拦,但每个场景的第一镜会完全没有背景锚' +
      '(平台的兜底补图只惠及同场景后续镜),而首镜往往定调。',
  },
  {
    step: '7 出帧(镜头图)',
    tools: ['run_precheck(免费,揪出必被厂商拒的镜)', 'quote_frames', 'generate_frames', 'tail_frame_plan(免费,首帧出完必调)', 'quote_shot_frame', 'generate_shot_frame(单镜重生)', 'quote_local_frame_edit', 'local_frame_edit(局部返修·只改框内,灰度剧)', 'get_local_frame_edit', 'adopt_local_frame_edit', 'chain_frames(先 dry_run:true 看计划与预估)', 'cancel_images(停批量出图:已派的照常出完扣费,未派的不再派·免费)', 'plan_shot_keyframes(可选·中间关键帧,先 dry_run)', 'quote_shot_keyframes', 'generate_shot_keyframes', 'chain_shot_from_prev(免费,单道接缝)', 'quote_chain_shot_from', 'chain_shot_from', 'quote_align_prev_shot', 'align_prev_shot', 'upload_shot_frame'],
    billing: '报价确认后扣点',
    gate: 'review_frames(镜头图审查;免费;generate_videos 前必过)',
    note: '★出帧是**两趟**:generate_frames 默认只出首帧,首帧出完必须调一次免费的 `tail_frame_plan` ' +
      '——它告诉你哪几镜需要独立尾帧(末态≠首态,判据在平台侧,你猜不出来),再 frame_type=last_frame 补上。' +
      '生产实测 32 集里 30 集整集只出了首帧,其中 23 集一路出完了视频;那些镜出视频时只有首帧一个锚,末态由模型自由发挥。' +
      'pending=还在生成,别重复调 `generate_frames`(重复扣费)。' +
      '★可选·中间关键帧:`tail_frame_plan` / `review_frames` 回 keyframe_advisory.candidates 时,那几镜动作有多个节点、只靠首尾帧中段会由模型自由发挥——' +
      '讲给客户、问要不要加;同意后 `plan_shot_keyframes`(dry_run:true)→ 客户确认 → 逐镜 `set_shot_keyframes` 写入确认的预览(免费;预览不写库)→ `quote_shot_keyframes` → `generate_shot_keyframes`(首帧先定稿,再出中间帧;出视频点数不变)。' +
      '★开跑前用 `get_pipeline_status` 核对 generate_scene_images 的 completed/total——缺基板照样能出帧,' +
      '但背景从每个场景的首镜起就开始漂;`review_storyboards` 也会把缺口报成 scene_plate_missing。' +
      '★首尾帧补齐后、出视频前**接缝**:逐镜出帧不会触发平台的自动帧链,镜与镜之间多半没接过。' +
      '`get_storyboards` 看每镜 seam_state(unchained=标了连续却没接、或衔接重生没落地,broken=接过没接上或上镜尾帧后来又重生过),' +
      '整集用 `chain_frames` 先 dry_run:true 报计划与预估(copy 免费、reframe 每道一张图)、客户确认后执行——' +
      '已接好的缝不进计划,重复执行不重复扣费;只补个别缝用 `chain_shot_from_prev`(免费,同景别延续)' +
      '或 `chain_shot_from` mode=reframe(报价后执行,保景别)。`review_frames` 会把两类缝报成 seam_unchained / seam_broken。',
  },
  {
    step: '8 出视频',
    tools: ['quote_videos', 'generate_videos', 'cancel_videos(停整集出视频:已派的照常出完扣费,未派的不再派·免费)', 'get_scene_group_plan', 'generate_scene_groups', 'quote_regenerate_shot_video', 'regenerate_shot_video', 'quote_edit_video_shot', 'edit_video_shot', 'upload_shot_footage(实拍素材镜:客户录屏/产品实拍直接当该镜视频,不出视频不扣费)', 'get_edit_capabilities', 'get_repaint_capabilities', 'quote_repaint_shot_video', 'repaint_shot_video', 'quote_reskin_shot_video', 'reskin_shot_video', 'get_repaint_status', 'restore_repaint_original', 'get_av_anchors(定妆视频锚现况:挂锚的镜首尾帧不送)', 'clear_character_av_anchor(客户确认后摘锚·免费)', 'set_shot_storyboard_grid(宫格分镜参考·内测·2.5:线稿宫格一次出一段多镜头,不严格对齐)', 'get_shot_storyboard_grid', 'clear_shot_storyboard_grid'],
    billing: '报价确认后扣点',
    note: 'video_engine 必须在出视频前定(写实真人剧 seedance-2.5 或降本 hailuo-3 / 动漫·风格化 seedance-2.5 或 wan3.0·wan 绝不用于写实真人;' + MODEL_AVAILABILITY_NOTE + ');切换不回溯已生成镜头。',
  },
  {
    step: '9 音频',
    tools: ['assign_voices', 'generate_tts(仅 use_clip_audio=false)', 'clone_voice', 'generate_bgm', 'set_own_bgm(客户自有/已获授权的音乐挂成配乐)', 'remove_own_bgm', 'get_bgm_plan', 'set_bgm_structure(按镜号指定换曲点/骤停静音段)', 'quote_bgm_candidates', 'select_bgm_candidate', 'get_bgm_status', 'generate_sfx', 'lipsync_shot', 'lipsync_episode', 'get_lipsync_status', 'set_shot_voiceover(画外音讲解·任意镜按时间点挂 TTS 旁白·不影响视频)', 'get_shot_voiceover', 'set_shot_name_card', 'set_shot_verse_cards(诗句/歌词字卡·黑底结语卡·滚动片尾名单)', 'set_theme_songs(带人声的片头/片尾/插曲,台词时压低或切伴奏)'],
    billing: '混合',
    note: '默认视频原声跳过 TTS 三步(pipeline-status 里显示 not_required,不是没做完)。国风电影感短片的诗句字卡与主题曲在平台内完成(compose_episode 时烧录/混音),别下载成片外挂后期。',
  },
  {
    step: '10 成片与交付',
    tools: ['compose_episode', 'get_final_cut', 'concat_episodes(几集成片按顺序拼成一条,免费;cross_drama=true 可跨客户本人名下的不同剧)', 'get_episode_concat', 'get_export', 'rerender_episode', 'get_deliverables', 'generate_deliverables', 'render_multi_aspect', 'generate_effects', 'generate_transitions', 'set_drama_logo', 'get_drama_logo', 'set_drama_watermark(片角文字角标:书法片名/署名,可限时段淡入淡出)', 'get_drama_watermark', 'update_project_settings(color_lut 整片调色:预设或自带 .cube)', 'match_color_lut(按参考图生成匹配的 .cube,免费)', 'generate_episode_poster', 'get_episode_poster_card', 'set_episode_poster_card(片尾海报卡:片尾 logo / KV / 二维码 + CTA)', 'generate_drama_poster', 'generate_cover', 'translate_subtitles', 'get_pipeline_status'],
    billing: '免费',
    note: '终拼免费(ffmpeg+COS);成片前用 `get_pipeline_status` 确认没有缺镜;配乐晚于成片(bgm_stale)重新 compose 即可。',
  },
]

export const REVIEW_GATES = [
  { after: '改写稿产出', run: 'review_script', before: ['extract_assets', 'generate_storyboards'] },
  { after: '分镜产出', run: 'review_storyboards', before: ['generate_frames', 'generate_shot_frame'] },
  { after: '定妆图/设定图/场景图/道具图产出', run: 'review_assets', before: ['generate_frames', 'generate_shot_frame'] },
  { after: '镜头图产出', run: 'review_frames', before: ['generate_videos', 'regenerate_shot_video'] },
  { after: '视频/配音/配乐产出', run: 'review_videos', before: ['compose_episode'] },
] as const

export const REVIEW_GATE_RULE =
  '五道闸全部免费、服务端强制(跳过 → 400;资产层与视频层两道按剧灰度)。每次审查返回 review_token,把它随下游收费工具一起传' +
  '(资产层那张作为 asset_review_token,与分镜层 review_token 一起传给出图工具);' +
  'findings 逐条原样告诉客户(code=问题类型 · shots=命中镜号 · action=该调哪个工具修),按 action 修完复审再走。' +
  '审查后又改了内容 → token 自动失效,复审一次即可。有 error 时默认拦截;专业模式只有客户知情并坚持才带 acknowledge_review:true——不要替客户做这个决定;' +
  '一键 / 混合模式的托管环节里,白名单内的启发式 error 带 auto_acknowledge:true 放行(平台判、写决策日志),其余自修后复审,修不好就汇总问客户(get_autopilot_log)。' +
  '`review_all` 是整集体检、不发 token。' +
  '★每一层审查之后你(agent)还要**亲自质检**:按返回的 agent_qc 清单逐件看素材(图下载看、视频抽帧看、文本通读),' +
  '调 submit_qc_report 提交报告;灰度剧没交报告 token 不能用,报告有问题与 error 同样默认拦。平台判有没有,你判像不像、对不对。' +
  '★客户对某一镜/整集提了具体要求(身份、服装、道具颜色、嘴型、画面瑕疵等)→ add_acceptance_criteria 登记;review_frames / review_videos 会把它追加进 agent_qc.checklist(req: 开头)逐条核对,'
  + '平台自动审查、你的结论、客户确认三个状态分开记(get_acceptance_criteria);客户确认用 confirm_acceptance_criterion,只能在客户本人表态后调。'

export interface QaTool { symptom: string; run: string; then: string[] }
export const QA_TOOLS: QaTool[] = [
  { symptom: '话没说完就切 / 台词跑到别的镜上', run: 'scan_dialogue_coverage', then: ['repair_episode_dialogue(首选:换音频不重生,便宜)', 'regenerate_shot_video(特写镜或画面也错时)', 'compose_episode'] },
  { symptom: '切太快 / 一个镜头里画面跳来跳去', run: 'scan_intra_shot_cuts', then: ['update_project_settings(video_engine 改 seedance-2.5 或 hailuo-3,以 get_production_menu 当前可用为准)', 'regenerate_shot_video'] },
  // 「动作太慢」的判据全部来自实测(同剧同镜多版对照):删 slow/缓慢这类措辞没有可测效果;
  // 远景镜的运动量整体只有中景的几分之一;把更多节拍放进同样秒数才真的更有动感。
  // ★只作为逐镜修法给 agent,平台默认拆镜规则不在这里改(等运动量基线攒够再裁决)。
  { symptom: '动作太慢 / 没演出来 / 像快进', run: 'get_shot_prompts(先读 video_prompt 与 first_frame_prompt,看首帧画的是哪一刻)', then: [
    'update_shot(shot_type:远景/全景演不出表情、手部这类细微动作——要看清就改成中景或更近,再 generate_shot_frame 重出首帧;这是分镜问题,改措辞没用)',
    'update_shot(video_prompt:按节拍写——约 5 秒写 3 拍、3 秒写 2 拍,「第一拍…第二拍…第三拍…」,让这几秒里发生更多事;只删 slow/缓慢/轻轻这类词实测没有效果;动作必须从首帧画的那一刻往后接,起点与首帧矛盾时厂商会自己剪一刀;可加一句「一镜到底、不切镜」)',
    'update_shot(duration:动作量与时长同向调——3 拍塞进 3 秒就是「像快进」;反过来,只加长不加拍只会更慢)',
    'regenerate_shot_video(改完 prompt/时长要重出视频才生效,走报价)',
    'update_shot(speed_factor:只是成片里变速播放,不改厂商生成的内容——做慢镜氛围用,治不了「没演出来」)',
  ] },
  { symptom: '动作发生在裁剪窗口之外', run: 'recommend_trim_window', then: ['trim_shot'] },
  { symptom: '镜头过轴(人物左右站位 / 伸手方向与前后镜相反)', run: 'set_shot_post(mirror_h=true,免费;画面翻转同时对调左右声道;画面里有字的镜别用)', then: ['compose_episode'] },
  { symptom: '成片里某个动作镜中途「顿一下再跳」/ 像卡顿', run: 'get_final_cut(看 hit_stop_shots:剪辑层命中定格加在哪些镜、落在第几毫秒)', then: ['set_shot_post(hit_stop=false 关掉本镜,或 hit_stop_at_ms 挪到真正打中那一下;免费)', 'compose_episode'] },
  { symptom: '一个镜头里画面中途硬切 / 机位突然倒转', run: 'review_videos(看 intra_shot_cut_advisory 的切点与 suggested_trim;没扫过的旧视频先 scan_intra_shot_cuts)', then: ['trim_shot(按 suggested_trim 裁,免费)', 'compose_episode'] },
  { symptom: '同一段戏相邻镜头忽明忽暗 / 冷暖不一', run: 'set_shot_post(grade_group 给同一时段的镜起同一个组名,grade_ref=true 指定参考镜;免费)', then: ['compose_episode'] },
  { symptom: '一切镜环境声 / 底噪就跳、听着不连续', run: 'set_ambient_bed(同一段戏的镜挂同一条环境声素材,免费)', then: ['compose_episode'] },
  { symptom: '切镜太生硬,想让下一镜的声音先进来(J-cut)', run: 'trim_shot(先给下一镜设入点 in_ms ≥ 提前量)', then: ['set_shot_post(audio_lead_in_ms=300~500)', 'compose_episode'] },
  { symptom: '转场 / 接缝看着不对(跳、重影、接不上)', run: 'preview_seams(免费;get_seam_previews 轮询,逐道缝看短片与对照图,别反复导出整片)', then: ['recommend_trim_window → trim_shot(动作没接上)', 'update_shot(transition_type / transition_duration_ms 改转场,免费;之后 compose_episode 重拼才生效)', 'preview_seams(改完只传那道缝的 seams 序号复查——叠化/插镜/遮挡这类补救常带出新问题)'] },
  { symptom: '画面多出一个人 / 多出一件道具', run: 'get_storyboards(先看该镜实际用的首帧)', then: ['local_frame_edit(首帧本身就有、其余都对→edit_kind=object_remove 只擦那一块;灰度剧)', 'generate_shot_frame(首帧本身就有→重生首帧再重生视频)', 'split_shot(帧干净、片中长出来→拆成 3~5 秒短镜)'] },
  { symptom: '镜头图只有一小块不对(脸不像 / 嘴张着 / 边缘毛边 / 手指畸形),其余已经确认', run: 'quote_local_frame_edit(框出那一块,报价免费)', then: ['local_frame_edit(框外像素原样保留;修脸带 character_id)', 'get_local_frame_edit(看 composited_url 与 verdict)', 'adopt_local_frame_edit(客户选定后才写帧)'] },
  { symptom: '出图 / 出视频前想知道哪些镜会被厂商拒', run: 'run_precheck', then: ['update_shot', 'generate_shot_frame'] },
  { symptom: '要跑全集 / 想知道整部剧有多少问题、该先修哪几集', run: 'run_drama_precheck', then: ['run_precheck(对 attention 里那几集拿逐条明细)', 'plan_precheck_fix', 'update_shot'] },
  { symptom: '场景图(空景基板)不对 / 重出还是同一类图', run: 'get_scene_prompt', then: ['update_scene(改 image_prompt 正文——只改地点/时段是让平台重拼,拧不过来)', 'quote_regenerate_scene_image(先报价)', 'regenerate_scene_image(单场重出,覆盖旧图)', 'upload_scene_image(客户自有实拍/外部精修图)', 'quote_scene_lighting_ref → generate_scene_lighting_ref(换图后补打光参考图,先报价)', 'generate_shot_frame(下游镜头帧不会自动跟着重出)'] },
  { symptom: '整集健康度 / 缺镜 / 进度', run: 'get_pipeline_status', then: ['get_health_report', 'review_all', 'get_storyboards', 'get_jobs', 'get_run_status', 'get_autofill_status(导入/一键填空的后台补全进度)'] },
  { symptom: '拆完分镜想核对台词有没有丢 / 谁说的 / 哪几镜是关键镜 / 情绪曲线', run: 'get_storyboards(每镜 dialogue_lines/is_key_moment/emotion_intensity,整集一次拿)', then: ['review_storyboards', 'update_shot(补漏句/改台词,改完回 get_storyboards 核对)', 'get_shot_prompts(看某镜画面与首尾帧提示词)'] },
  { symptom: '预算 / 余额', run: 'get_budget_status', then: ['get_cost_estimate'] },
]

export const OPTIONAL_BOOSTS = [
  { what: '动作模板（可选实验）', tool: 'generate_motion_templates', when: '仅客户明确要求时，已有分镜后手动提取；按用量后付。首尾帧默认不注入，缺失无需补做；不保证视频送达或增益' },
  { what: '世界观概念图', tool: 'generate_world_concept', when: '分镜后默认做(提升整剧一致性),仍走报价确认' },
  { what: '美术圣经 / 视觉锁 / 世界观 Brief 抽取', tool: 'generate_art_bible', when: '建剧后;或 `extract_visual_lock` / `extract_setting_brief` 从剧本反推' },
  { what: '场景组(同场景多镜一次成组出视频)', tool: 'generate_scene_groups', when: '先 `get_scene_group_plan` 看方案' },
  { what: '口型同步', tool: 'lipsync_episode', when: 'TTS 配音项目需要对口型时' },
  { what: '海报 / 封面', tool: 'generate_episode_poster', when: '成片后;`generate_drama_poster` / `generate_cover` 同族' },
  { what: '片尾海报卡(片尾 logo / 主视觉 / 二维码 + CTA,接在成片最末尾)', tool: 'set_episode_poster_card', when: '终拼前;先 upload_image 传图,分集用它、全剧默认用 update_project_settings 的 poster_card_default(JSON);别拿旁白卡镜 + upload_shot_footage 做片尾 logo(会被拒)' },
  { what: '音效 / 特效 / 转场(本地库匹配)', tool: 'generate_sfx', when: '免费;`generate_effects` / `generate_transitions` 同族' },
  { what: '配乐', tool: 'generate_bgm', when: '按整集情绪弧线生成;终拼自动接管。客户想指定音乐方向就带 prompt(整集一条),写法先读 `get_bgm_prompt_guide`(免费);不带 prompt 就是全自动。客户给了明确参数(情绪/主奏配器/BPM/大小调)用 director 锁定(硬约束,按集保存、下次不传沿用,可按幕;按幕前先 get_bgm_plan 免费看分幕)。客户想先听几版再定:candidates=2~3 出完整候选(每首单独计费,先 quote_bgm_candidates 报价),select_bgm_candidate 挑' },
  { what: '字幕翻译', tool: 'translate_subtitles', when: '出海;双语烧录在项目设定里开' },
]

export const BILLING = {
  prepaid: '预付费、永不透支。余额不足返回 402(带 needed),停下来让客户充值,绝不循环重试。',
  quote_flow:
    '大额步(定妆图 / 分镜 / 出帧 / 出视频 / 场景图)一律 quote_* → 把 estimated_points **原样**告诉客户 → 客户明确同意 → generate_*(带 quote_id)。' +
    '★出图类报价给两个数:estimated_points 是**上界**(拿它准备余额就不会中途 402)、typical_points 是**通常花费**,两个都要说;' +
    '固定价模型下两者相等,出视频的报价与扣费同函数、不存在区间。' +
    'quote_id 一次性、约 15 分钟过期;绝不擅自确认,视频报价可能上万点。' +
    '★出帧类(quote_frames/generate_frames、quote_shot_frame/generate_shot_frame)若要临时换图片模型,' +
    '**两边必须传同一个 image_model**——不一致会被直接拒(400 IMAGE_MODEL_MISMATCH),' +
    '因为模型决定计费档,不同源就是「预估≠扣费」。两边都不传也算一致(用该剧设定的模型)。' +
    '已下架的型号(FLUX 全系列)两端都拒收。',
  pay_as_you_go: '文本步(改写 / 提取 / 自动填充 / 增强提示词)按 token 后付,无需报价但要事先告知。',
  free_families: [
    '所有 get_* / list_* / scan_* / review_* / check_* / recommend_* / get_capabilities_guide / get_autofill_status / get_bgm_prompt_guide',
    'compose_episode / rerender_episode / render_multi_aspect / generate_sfx / generate_effects / generate_transitions',
    'import_storyboard_table / adopt_external_script / get_script_format_spec / check_script_format',
    'get_storyboard_table_spec / check_storyboard_table / get_bulk_import_spec / check_bulk_import / bulk_import_storyboards',
    'update_* / edit_rewritten_script / split_shot / trim_shot / set_character_portrait / upload_*',
  ],
  tools: ['get_budget_status', 'get_cost_estimate'],
}

export interface CommonRequest { customer_says: string; do: string }
export const COMMON_REQUESTS: CommonRequest[] = [
  { customer_says: '你们能做什么 / 我该从哪开始', do: '先问客户手上有什么材料,对照 entry_points 选通道;建剧前 `list_project_options` 把项目类型/画幅/分辨率/引擎给客户挑。' },
  { customer_says: 'AI 把我的剧本改偏了 / 改动太大', do: '① 确认完整原稿已进 `set_script`;② `update_project_settings` 设 rewrite_pipeline=two_pass 后重跑 `rewrite_script`;③ 客户确认外观后 `update_character` profile_locked=1。客户想自己掌控 → 走格式范本三步(`get_script_format_spec` → 外部改 → `check_script_format`)。' },
  { customer_says: '我有分镜表了,直接出片', do: '先 `get_storyboard_table_spec` 把契约给客户/外部工具,`check_storyboard_table` 自检全绿再 `import_storyboard_table`(默认 auto_complete,告知客户按文本计费),不要走改写;`get_autofill_status` 到 done 后 `review_storyboards` 再出图。' },
  { customer_says: '我的工具能导出表格 / 我想让别的 AI 直接生成结构化数据', do: '`get_bulk_import_spec`(契约 + 模板 + 成品示例给对方)→ `check_bulk_import`(errors 清零)→ `bulk_import_storyboards`;replace 模式先取得客户同意。' },
  { customer_says: '换了定妆图 / 换脸后镜头没变', do: '`set_character_portrait` 响应里的 stale_frames 逐镜 `generate_shot_frame`,再重生视频。' },
  { customer_says: '角色受伤 / 损毁 / 肢体缺失后，下一镜又被画回完好状态', do: '建形态变体并按镜绑定：`create_character_form_variant(character_id, name, description=与定妆图相比的可见差异)` → `quote_character_form_variant` → 客户同意 → `derive_character_form_variant` → `get_character_form_variants` 看图 → `bind_character_form_variant(variant_id, shot_ranges=[{episode_id, from_shot}])`（逐步加重就建多个、各绑一段）→ 命中区间已出的首帧/视频逐镜重出。' },
  { customer_says: '同一人物不同年龄建成了几个角色,定妆图脸不像同一个人 / 痣换了边', do: '选定妆图合格的那个当参考:`quote_derive_character_portrait(character_id=目标, reference_character_id=参考, age_stage)` → 客户同意 → `derive_character_portrait` → `get_derived_portrait_candidates` 逐张看 → 客户挑中 `adopt_derived_portrait` → 按 next_step `generate_character_sheet`。派生前先核对目标角色 appearance 写的是该年龄的穿着。' },
  { customer_says: '图片一直没出来', do: '`get_storyboards` 看 frame_status:pending=在生成(每张几十秒到数分钟、整集十几分钟),别重复调 `generate_frames`;failed=没出成,读 fail_reason / fail_hint 判下一步;对客户转述用 frame_status_label(未通过质检 / 未通过内容审核 / 随批结束 / 未出图 / 人脸授权中),别照枚举说「失败」。' },
  { customer_says: '预算多少 / 怎么更便宜', do: '各步 quote_* + `get_cost_estimate`;降本:hailuo-3(约 1/3)或 wan3.0(约 4 折,仅风格化/空镜/产品镜,写实真人绝不选)+ 草稿期低分辨率。' },
  { customer_says: '镜头之间接不上 / 画面跳 / 衔接不顺', do: '`get_storyboards` 看 seam_state:unchained / broken 才要修(unknown 是系统没判、intended 是有意切换,都别动)。还没出视频:整集 `chain_frames`(先 dry_run),单道同景别 `chain_shot_from_prev`(免费)、景别有变化 `quote_chain_shot_from` → `chain_shot_from` mode=reframe。上一镜视频已出好、不想动本镜首帧:`quote_align_prev_shot` → `align_prev_shot`(重生上一镜视频)。改了首帧的镜视频要重生。' },
  { customer_says: '成片里话没说完 / 切太快', do: '先 `scan_dialogue_coverage` / `scan_intra_shot_cuts` 定病因,再按 qa_tools 的 then 修;别默认去加长镜头。' },
  { customer_says: '下载原图或视频到本地调色、用第三方 AI 后期', do: '`export_handoff_pack` purpose=local_color；只有图片传 media_type=images；按 local_postproduction.color_handoff 执行。' },
  { customer_says: '我想自己剪', do: '`export_handoff_pack` + `build_av_timing_contract`(音画时长契约) + `get_handoff_toolchain`,不走 `compose_episode`。' },
  { customer_says: '做动作片 / 打斗 / 技能展示 / 这条参考动作片我们能不能做', do: '先 `get_capabilities_guide` section=action_film:资产照常走 `rewrite_script` → `review_script` → `extract_assets`,分镜改用自己写的表(`import_storyboard_table`)而不是 AI 拆镜,首帧停在起势,拖沓尾段用 `trim_shot` 剪;蓄力→命中→落地这类多节点动作可在一镜内加中间关键帧钉住关键一拍(`plan_shot_keyframes`,seedance-2.5 按秒 / kling-4.0 按顺序);平台不支持镜内分段变速。' },
  { customer_says: '我有白模 / 3D 预演视频 / 想让某镜照一段视频的动作和运镜重新生成', do: '`create_motion_reference`(白模选 kind=greybox_coarse / greybox_fine)→ `attach_motion_reference`(多个色块传 greybox_bindings 写明哪个色块是哪个角色)→ `get_shot_motion_reference` 核对 → 照常 `review_frames` → `quote_videos` → `generate_videos`。别用 `upload_shot_footage`(那是把视频直接当成片);白模别带轨迹线 / 坐标轴 / 相机锥,四肢不建或建全动作。' },
  { customer_says: '镜头景别 / 运镜 / 站位总是不听话、想先做白模预演但手上没有白模', do: '`generate_greybox_previs`(先 `dry_run=true` 看平台用了哪些字段、做了哪些假设,字段不对先 `update_shot`)→ 平台按分镜字段自动渲粗粒度白模并写好色块绑定 → `get_greybox_previs` 核对 → 照常 `review_frames` → `quote_videos` → `generate_videos`。先告诉客户:白模镜不送首尾帧、视频报价约贵两成;插入镜 / 无角色 / 超 15 秒 / 状态变化镜不适用。' },
  { customer_says: '要配音 / 不要视频原声', do: '`update_project_settings` use_clip_audio=false → `assign_voices` → `generate_tts` → `compose_episode`。' },
]

export interface PostProductionStage {
  stage: string
  do: string
  /** 这一步最容易翻车的地方 */
  gotcha?: string
}

/**
 * v0.9.1371 — 本地后期引导:客户把镜头下载到**自己电脑**上剪。
 * 与 `compose_episode` 二选一——那条是「平台替你拼、带平台级质量闸」,这条是「素材给你、你自己拼」。
 * 不单开一个 guide 工具:入口越多,agent 越要先猜「该调哪个」。
 */
export const LOCAL_POSTPRODUCTION = {
  when:
    '客户要把镜头下载到自己电脑上调色、使用第三方 AI 后期、剪辑、配乐、烧字幕、优化转场、做字卡、补旁白时走这条;' +
    '想让平台代拼并要平台级质量闸(终拼预检 / 音画等长 / 响度母带)用 `compose_episode`。两条二选一。',
  where_it_runs:
    '★脚本与 ffmpeg 全部跑在**客户自己的机器**上,平台只发素材 URL 与工具链源码。' +
    'manifest 里是远程 URL,不是服务器上的本地路径;`save_handoff_toolchain` 的 dir 也是客户机器上的绝对路径。' +
    '别把服务器路径当成客户电脑上的路径,也别替客户声称"已经在本地跑完了"——真正执行的是客户那侧。',
  tools: ['export_handoff_pack', 'save_handoff_toolchain', 'get_handoff_toolchain'],
  color_handoff: {
    entry: 'export_handoff_pack(purpose=local_color)；图片用 media_type=images，无需出视频。color_goal 填客户目标和保护项。',
    download: 'save_handoff_toolchain → python3 fetch_pack.py manifest.json -o ./pack；得到源素材、POSTPRODUCTION.md、comparison.html。',
    reference: '客户在本地选择参考图，批准本项目试调样张后再扩到其他镜头；色彩脚本作为后期交接说明，不承诺精准控制。',
    tools: '客户选择第三方 AI 或传统调色软件；仅调色优先非生成式处理，重绘需核对身份与构图变化。上传或收费须明确授权。',
    verify: '保留源文件，另存版本；逐镜检查肤色、高光与蒙版，视频检查闪烁、时长与音轨；下载与退出码不代表验收。',
    lut: 'local_color 包禁用自动 LUT，仅记录平台原设置，避免重复调色；不更改平台项目。',
    delivery: '本地交付并记录采用版本；不自动回传覆盖，不承诺尚未支持的回传流程。',
  },
  stages: [
    {
      stage: '1 对需求',
      do: '先问清:哪一集、目标时长、客户有没有自带配乐、字幕样式与排版要求。' +
        '画幅、字幕样式这些项目里已经定过的,用 `get_drama` 读出来直接沿用——客户上一版确认过的偏好别每版重问。',
    },
    {
      stage: '2 查环境',
      do: '确认客户机器上有 ffmpeg(烧字幕要带 libass)、ffprobe、jq、python3,以及够放整集素材的磁盘。',
      gotcha: '缺 libass 时字幕会**静默不烧**——成片看着正常,只是没有字幕。先查再跑,别等出片才发现。',
    },
    {
      stage: '3 取包',
      do: '`export_handoff_pack` 拿 manifest → `save_handoff_toolchain` 把三个脚本落到客户目录 → 跑 fetch_pack.py 下载素材并把内联字幕落成 SRT。',
      gotcha: '素材 URL 到 expires_at 就失效;过期重新调 `export_handoff_pack`,别拿旧 manifest 硬跑。',
    },
    {
      stage: '4 核声音',
      do: '★动剪辑前先核对声音。**逐镜**读 voice_track.location 决定这镜该不该铺对白轨、能不能叠;' +
        '**逐行**读 spoken_lines 逐句核对。location=unknown 的镜必须实际试听裸片。',
      gotcha: '**有字幕不等于有声音**:字幕是逐句的、音频是逐镜的,粒度本来就对不上,' +
        '别按「这镜有字幕」推定每句都有人念。voice_status=caption_no_voice 的行是字卡,本来就没有配音,不是缺失。',
    },
    {
      stage: '5 判接缝',
      do: '逐个接缝看前后画面,结合动作、景别、视线与声音选切点。scene_boundary="start" 是换场(适合给转场),' +
        '"continue" 是同场景(平台默认硬切)。',
      gotcha: '同场景逐镜叠化是"幻灯片拼凑感"的主因;缺失的交接动作**拉长叠化也补不出来**,该重生成就重生成。',
    },
    {
      stage: '6 装配',
      do: '先做代表性样段(字卡、混音各挑一两处)给客户看,再整集出片:compile_timeline.py 展开时间轴 → assemble.sh 装配。',
      gotcha: '裁剪与重叠转场都会移动入点——字幕/对白/音效的绝对时间一律交给 compile_timeline.py 算,**别手算累加**。' +
        '只改声音时保留视频码流(-c:v copy),别整片重编码。',
    },
    {
      stage: '7 验收',
      do: '看**真实成片**:画面、字幕位置、旁白完整性、每个接缝、峰值与音画同步。交付可播放文件 + 版本 + 检查结果。',
      gotcha: '没做的试听或视觉检查要**明说没做**,不许默认通过。',
    },
  ] as PostProductionStage[],
  voice_rules: [
    'location=separate_file:对白在 dialogue_audio,必须自己铺轨,不铺这镜就没台词。',
    'location=baked_in_clip:人声已在裸片音轨里,**再叠一遍是同一句说两遍**(全画外旁白镜最常见)。',
    'location=missing:平台侧确认缺失。正解是回平台 `regenerate_shot_video` 重生成,或 `generate_tts` 补这句,' +
      '音色复用已授权的克隆音(`list_voices` / `set_character_voice`),别在本地硬凑,也别拿转场掩盖。',
    '人声与配乐分开控制:客户说"这句小一点"是调那句的对白轨增益,不是压整条 BGM;' +
      '整体响度达标**不代表**每句都听得清。',
    'clip.probed_has_audio_stream=false 表示平台实测这条裸片连音轨流都没有;反过来不成立——' +
      '有音轨不代表有人声,全旁白镜的环境音本来就是要求厂商出的。',
  ],
  not_verified_until: [
    '「素材下载完成」不是验收。',
    '「脚本退出码 0 / 执行成功」不是验收——ffmpeg 跑完不等于成片对。',
    '「自动转写通过」不等于试听过,别拿它冒充人工听过。',
    '只有看过真实成片(画面 / 字幕位置 / 旁白完整 / 接缝 / 音画同步)才算验收完成;' +
      '平台侧成片用 `get_final_cut` 取。',
  ],
}

export interface ModelCard {
  /** 传给 image_model / video_engine 的取值 */
  id: string
  name: string
  is_default?: boolean
  /** 条件默认:只对这一类剧是默认(视频引擎按画风分流时用,不传 video_engine 时平台据此自动选) */
  default_for?: string
  price: string
  strengths: string[]
  weaknesses: string[]
  best_for: string
  avoid_for?: string
  /** 本卡实测数字的取样日期(YYYY-MM-DD);数字是生产统计快照,不随厂商升级自动更新 */
  measured_at: string
}
export interface ModelCombo { scenario: string; image_model: string; video_engine: string; resolution: string; why: string }
/** 单镜 / 单组 / 单次换模型的入口。param_tools 是真正收该参数的工具(哨兵与 produce.ts 双向比对);then_tools 是凭 quote_id 派发、自己不再收参数的工具。 */
export interface ModelOverrideEntry { scope: string; param: 'image_model' | 'video_engine' | 'model' | 'shot_engines'; param_tools: string[]; then_tools?: string[]; persists: boolean; caveat: string }
/** 某类资产用哪个模型、能不能单独换。override_param=null 表示这些工具不收模型参数(哨兵钉住)。 */
export interface AssetModelRoute { asset: string; tools: string[]; override_param: 'image_model' | 'video_engine' | 'model' | 'shot_engines' | null; model_source: string; advice: string }

/**
 * v0.9.2018 — 模型选型指南。工具参数描述只列「型号 + 价格」,这里回答「哪个好、好在哪、坑在哪、该怎么配」。
 * ★数字全部来自平台生产实测(带样本量),样本不足的维度如实写「未系统实测」,别替它补结论。
 * ★型号集合与工具参数可选值由 test/mcp-model-guide.test.ts 双向钉住——新增/下架型号两处一起改。
 */
export const MODEL_GUIDE = {
  principle:
    '模型是 drama 级设置(create_drama / update_project_settings 的 image_model、video_engine),整剧统一画风与身份;' +
    '单镜可临时覆盖(图:`generate_shot_frame` 传 image_model,且须与 `quote_shot_frame` 传的同一个;视频编辑:`edit_video_shot` 传 model)。' +
    '全部单镜 / 单组 / 单次的换模型入口见 override_entry_points;定妆、场景、道具、封面等各类资产用的是哪个模型、能不能单独换,见 asset_routing;数字的取样日期见各卡 measured_at 与 freshness。' +
    '选型要主动讲给客户:把价差与优劣摆出来,让客户定,别默默用默认值。' +
    '比较模型「贵不贵」要按**每张可用图/每条可用镜头**算,不是按单张单价——重抽次数差几倍时,单价低的反而更贵。',
  image_models: [
    {
      id: 'gpt-image-2.5-flare', name: 'ChatGPT Image 2.5 Flare', is_default: true,
      measured_at: '2026-09-25',
      price: '基础 11 点 + 每张参考图 18 点(按实际送出的参考图计;常见 4~6 张 ≈ 80~120 点/张);报价是区间,按 estimated_points 备余额',
      strengths: [
        '一次过率最高:同期实测 60.1%(223 个镜位),中位 1 张就出可用图;Nano Banana 2 同口径 4.9%',
        '手部、手持器物、接触关系结构明显更稳(同镜同参考图配对比较,6 对里 4 对明显胜出)',
        '参考图最多 16 张:多人同框时每个角色的身份锚都送得到',
        '竖屏出图 1088×1920,最贴近 9:16',
        '算上重抽,每张可用图的实际花费约为 Nano Banana 2 的 1/3~1/4',
      ],
      weaknesses: [
        '厂商安全拒绝率最高:约 2.61%(Nano Banana 2 约 0.83%),打斗/流血/武器场景更容易触发;平台会自动换 gemini-3.1-flash-image 重出一次',
        '写实电影感剧偶发画风漂成日式动漫 CG(配对样本 6 对里 1 对)',
        '单价随参考图张数浮动,报价只能给区间',
      ],
      best_for: '绝大多数剧的默认选择;近景/特写、手部动作、手持道具、多人同框镜尤其该用它',
      avoid_for: '暴力场面密集且反复被安全拒的镜(那几镜单独换 gemini-3.1-flash-image)',
    },
    {
      id: 'gpt-image-2.5-sunburst', name: 'ChatGPT Image 2.5 Sunburst',
      measured_at: '2026-09-25',
      price: '与 flare 同价(11 + 18/参考图)',
      strengths: ['编辑精度优先,中文字形与细部更准', '其余能力同 flare(16 张参考图、1088×1920)'],
      weaknesses: ['比 flare 慢约 5 秒/张', '平台内样本少,一次过率未单独实测;安全拒绝特性按同厂商同代推定与 flare 相近'],
      best_for: '画面里要出现可读中文(招牌、字卡、屏幕、文件、海报)或细部特写要求高的镜',
      avoid_for: '没有文字需求的整集批量——多等时间、无额外收益',
    },
    {
      id: 'gemini-3.1-flash-image', name: 'Nano Banana 2',
      measured_at: '2026-09-25',
      price: '一口价:镜头帧 71 点/张(1K);定妆照、设定图等身份锚 119 点/张(2K);参考图不另收(最多 14 张)',
      strengths: [
        '画风锚定稳:写实电影感剧不容易漂成动漫风',
        '安全拒绝率低(约 0.83%),GPT 2.5 被拒的镜换它通常能过',
        '固定价,预算好算',
      ],
      weaknesses: [
        '一次过率低:实测 4.9%(123 个镜位),中位要烧 6 张才出一张可用图——单价便宜但总花费反而高',
        '手指、手持器物容易融合或崩坏,且平台的解剖审计对手部覆盖不足,坏手可能被放行,要人工看',
        '≤720p 剧的镜头帧按 1K 档出(768×1376),细节上限低于 GPT 2.5',
      ],
      best_for: '群像/远景/氛围镜、需要稳住写实画风的镜;GPT 2.5 被安全拒的镜的替补',
      avoid_for: '手部特写、手持道具、器物密集(托盘、线缆、算盘、卷轴一类)的近景',
    },
    {
      id: 'gemini-3-pro-image', name: 'Nano Banana Pro',
      measured_at: '2026-09-25',
      price: '175 点/张一口价(2K)',
      strengths: ['画面最精细', '安全拒绝实测 0 次(145 张)', '早期同口径成功率 88.2%,每镜位平均 2.4 张候选'],
      weaknesses: ['最贵,是 flare 常见单价的约 1.5~2 倍', '样本量小(34 个镜位),与 GPT 2.5 的一次过率未做同窗口对比'],
      best_for: '少量关键镜头帧要最精细时,逐镜 `quote_shot_frame` → `generate_shot_frame` 传 image_model=gemini-3-pro-image;或镜数很少的短片整剧设为它(定妆/场景/道具图也会跟着用它,按 175 点/张计)',
      avoid_for: '整集批量出镜头帧;也别对客户承诺「只有封面/海报/定妆图用 Pro」——这几类没有按张选模型的入口(见 asset_routing)',
    },
    {
      id: 'gemini-3.1-flash-lite-image', name: 'Nano Banana 2 Lite',
      measured_at: '2026-09-25',
      price: '31 点/张(经济档,厂商恒 1K)',
      strengths: ['最便宜档之一', '出图快,适合快速看构图'],
      weaknesses: ['分辨率固定 1K,细节上限最低', '平台内未系统实测质量,不建议作交付帧'],
      best_for: '草稿、试风格、分镜预览',
      avoid_for: '交付用的镜头帧与定妆锚——交付前切回 flare',
    },
    {
      id: 'doubao-seedream-5-0-260128', name: 'Seedream 5.0',
      measured_at: '2026-09-25',
      price: '31 点/张(经济档)',
      strengths: ['经济档价格', '出图像素高(厂商最低约 1920×1920 级)', '安全拒绝实测 0 次(170 张)', '参考图最多 10 张'],
      weaknesses: ['平台内样本少,一次过率与手部结构未系统实测', '与 GPT 2.5 / Nano Banana 画风差异明显,整剧中途换它会跳风格'],
      best_for: '预算敏感、想低价试另一种画风的项目(从第一张图就用它,别中途换)',
      avoid_for: '已经用别的模型出过大半集的剧',
    },
  ] as ModelCard[],
  image_decision: [
    '① 默认 gpt-image-2.5-flare,建剧时就定,整集统一。中途换模型会让同一集里出现两种画风和两种画幅。',
    '② 画面里要出现可读中文(招牌/字卡/屏幕/海报)→ 这些镜用 gpt-image-2.5-sunburst。',
    '③ 某镜反复被安全拒(打斗、流血、武器)→ 平台已自动换 Nano Banana 2 重出一次;仍不行就对那一镜 `quote_shot_frame` → `generate_shot_frame` 显式传 image_model=gemini-3.1-flash-image(两次必须同值,否则 400 IMAGE_MODEL_MISMATCH),同时把措辞中性化。',
    '④ 写实电影感剧里某镜画风漂成动漫 → 这一镜换 gemini-3.1-flash-image 重画。',
    '⑤ 手部/持物/多人同框镜出现坏手、手物融合 → 用(或换回) gpt-image-2.5-flare 重画;Nano Banana 系列在这类镜上明显更差。',
    '⑥ 只是试风格、看构图 → gemini-3.1-flash-lite-image 或 Seedream 5.0(31 点),交付前切回主模型重出。',
    '⑦ 个别关键镜要最精细 → 那几镜单独 `quote_shot_frame` → `generate_shot_frame` 传 image_model=gemini-3-pro-image(175 点/张)。定妆/场景/道具图与封面海报**没有**按张选模型的入口(前者跟随剧级 image_model,后者工具不收模型参数):想让它们也用 Pro 只能整剧设 Pro,只适合镜数很少的短片。',
  ],
  video_engines: [
    {
      id: 'seedance-2.5', name: 'Seedance 2.5', default_for: '动漫/风格化剧;写实真人剧在该题材可用时也默认它',  // 视频引擎无全局默认:不传时后端按画风 + 2.5 写实开关兜底盖章(new-drama-video-engine.ts),不查菜单题材可用性
      measured_at: '2026-09-25',
      price: '价格基准:480p/720p/1080p 约 0.45×/1×/2.5×(以本引擎 720p 为 1×,无 4K;实价以 quote_* 报价为准);单镜 2~30 秒',
      strengths: [
        '指令遵循与人脸细节最强,写实真人剧首选(以菜单当前可用为准)',
        '能力最全:首尾帧链、场景组、关键帧组(组内每镜都送自己的首帧,只有它支持)、就地编辑含时间区间、延长、参考图锚',
        '镜内自行跳切少(实测 1/6 镜),单镜叙事稳',
        '台词念不全的比例最低:23%(294 镜)',
      ],
      weaknesses: [
        '最贵:约为 hailuo-3 的 3 倍、wan3.0 的 2.5 倍',
        '文本审核最严:打斗、流血一类措辞容易直接被拒,要中性化描述',
        '写实角色要做一次虚拟人像核验(每个人物锁 200 点,只有本引擎收)',
      ],
      best_for: '写实真人剧、动漫/风格化剧、对白多的剧、要逐镜精确控制画面的剧(' + MODEL_AVAILABILITY_NOTE + ')',
    },
    {
      id: 'hailuo-3', name: 'MiniMax H3', default_for: '写实真人剧(含未定画风)在 seedance-2.5 写实题材不可用时的默认',
      measured_at: '2026-09-25',
      price: '720p(=768P)约 0.33×、1080p(=2K)约 0.53×(以 seedance-2.5 720p 为 1×,实价以报价为准);无独立 480p 档(选了也按 768P 计);单镜 4~15 秒',
      strengths: [
        '约 1/3 成本,还能出 2K',
        '就地编辑保真度高(改色调/改局部时人物服装构图保持得最好),可在 Seedance 剧里单镜借用它做编辑',
        '镜内自行跳切最少(实测 0/5 镜)',
        '原生对白与音效',
      ],
      weaknesses: [
        '慢:单镜约 6 分钟',
        '台词念不全的比例高:50%(26 镜),对白密集剧慎用',
        '不支持关键帧组与时间区间编辑',
        '提示词上限 7000 字符,平台会自动剥掉软性描述块,极长的镜头描述会丢细节',
      ],
      best_for: '写实真人剧但预算紧;seedance-2.5 写实题材不可用时的写实剧默认(按菜单选定后显式传 video_engine,别依赖不传时的画风兜底);单镜编辑(配合 `edit_video_shot` 的 model 参数)',
      avoid_for: '赶交付时间的项目;对白密集时注意台词念不全,先用 `scan_dialogue_coverage` 核查',
    },
    {
      id: 'wan3.0', name: 'WAN 3.0',
      measured_at: '2026-09-25',
      price: '480p/720p/1080p 约 0.2×/0.4×/0.8×(以 seedance-2.5 720p 为 1×,实价以报价为准);单镜 2~30 秒(2 秒起计费,无 4 秒地板)',
      strengths: [
        '约 4 折成本,2~3 秒短镜更省',
        '快:单镜约 2 分钟,并发好',
        '文本审核宽松,动作/打斗措辞基本能过',
        '有首尾帧双锚或参考图时,风格化角色的风格、服装、道具都跟得住',
      ],
      weaknesses: [
        '输出侧真人脸审核:写实人脸在 720p 及以上一致被拒,重试救不回',
        '会在单个镜头内自行换机位硬切(实测 11/12 镜),叙事镜观感是「画面跳来跳去」,提示词拦不住',
        '只有单张首帧时,强场景描述会把风格化角色拉向写实(漂移)',
        '道具形状锁不住;台词完整度样本不足未测',
      ],
      best_for: '动画/3D 卡通/风格化剧、空镜、产品镜、短平快的剪辑节奏',
      avoid_for: '写实真人剧(绝不选);对白多、要单镜稳定叙事的剧',
    },
    {
      id: 'wan3.0-prime', name: 'WAN 3.0 Prime(高速版)',
      measured_at: '2026-09-25',
      price: '480p/720p/1080p 约 0.3×/0.6×/1.2×(wan3.0 的 1.5 倍,以 seedance-2.5 720p 为 1×,实价以报价为准)',
      strengths: ['能力同 wan3.0,出片快约一倍(单镜约 1 分钟)'],
      weaknesses: ['同 wan3.0:写实人脸 720p+ 被拒、镜内自剪', '价格是 wan3.0 的 1.5 倍'],
      best_for: '风格化项目赶交付',
      avoid_for: '同 wan3.0;不赶时间就用 wan3.0',
    },
    {
      id: 'kling-4.0', name: '可灵 4.0(内测·按剧开放)',
      measured_at: '2026-10-29',
      price: '720p/1080p 约 0.66×/1×(以 seedance-2.5 720p 为 1×,报价 = 实扣已实测,实价以报价为准);无 480p(按 720p 计);单镜 3~30 秒',
      strengths: [
        '大场面动作强:坠击、爆裂一类镜的过程与终态完整(单次样本)',
        '能保持夸张造型(如能量化的巨拳),带立体声',
        '原生支持首帧 + 中间帧 + 尾帧:中间关键帧近乎像素级还原(整帧相似度 0.95~0.97)',
      ],
      weaknesses: [
        '内测:只在开放名单内的剧可选,未开放的剧选它会 400',
        '不守秒数:中间帧落在哪一秒不受控制,只保证顺序',
        '只做图生视频:不进场景组、不续拍、不收参考视频 / 声画锚,单镜编辑与单组重出不可用',
        '单次样本里出现过人物中途消失;关键帧之间机位不一致会镜内硬切',
      ],
      best_for: '动作 / 特效大场面的单镜,配合首帧起势 + 中间关键帧钉住关键一拍',
      avoid_for: '要组视频 / 续拍 / 编辑的剧;要按秒精确对点的镜(用 seedance-2.5)',
    },
  ] as ModelCard[],
  video_decision: [
    '① 先定「是不是写实真人」:是 → seedance-2.5 或降本 hailuo-3(' + MODEL_AVAILABILITY_NOTE + ';菜单里不可用的别推荐);绝不选 wan3.0 / wan3.0-prime。',
    '② 写实真人 + 对白密集 → 优先 seedance-2.5(台词念不全 23% vs hailuo-3 50%);只能用 hailuo-3 时出完先跑 `scan_dialogue_coverage`,念不全的用 `repair_episode_dialogue` 修。',
    '③ 风格化/动画/3D/空镜/产品镜 → wan3.0,赶交付用 wan3.0-prime;但讲连贯故事、要单镜稳定的叙事剧仍优先 seedance-2.5(WAN 镜内自剪 11/12)。',
    '④ 想让每一镜的首帧都进组视频(关键帧组)→ 只有 seedance-2.5 支持;其他引擎的场景组只送组首镜首帧。',
    '⑤ 出视频前就把引擎定好:切换不会重做已生成的镜头,同一剧混用引擎会有风格/身份跳变。',
    '⑥ 分辨率:草稿迭代用低档(WAN 剧 480p,其余 720p);交付 seedance-2.5 维持 720p、hailuo-3 用 1080p(=2K)、WAN 用 1080p。',
    '⑦ 单镜保持 3~5 秒:镜头越长模型自由发挥越多,所有引擎通用,WAN 上最明显。生成后可用 `scan_intra_shot_cuts` 查镜内跳切。',
    '⑧ 只想改一镜的色调/局部 → `edit_video_shot` 可以单独选 model=hailuo-3(保真、便宜),不用改剧引擎;但它不支持 start_sec/end_sec 区间。',
    '⑨ 想知道换引擎能省多少 → 看 `quote_videos` 回执的 engine_comparison(各可用引擎同口径重报的点数、不适用的镜与原因、每个引擎的实测卡片)与 recommendation(场景组整组留原引擎、其余单镜换更便宜且适用的引擎,可直接把 shot_engines 传回重新报价);`quote_regenerate_shot_video` / `quote_regenerate_scene_group` 同样附带。只是对比,不替客户换引擎。',
  ],
  combos: [
    { scenario: '写实真人短剧(标准配置)', image_model: 'gpt-image-2.5-flare', video_engine: 'seedance-2.5', resolution: '720p', why: '出图一次过率最高 + 视频人脸与指令遵循最强,返工最少(' + MODEL_AVAILABILITY_NOTE + ';不可用就按下一行选 hailuo-3)' },
    { scenario: '写实真人短剧 · 预算紧、对白不多', image_model: 'gpt-image-2.5-flare', video_engine: 'hailuo-3', resolution: '草稿 720p / 交付 1080p', why: '视频成本约 1/3、可出 2K;对白多就回到 seedance-2.5(若菜单里可用)' },
    { scenario: '动画 / 3D 卡通 / 风格化剧', image_model: 'gpt-image-2.5-flare', video_engine: 'wan3.0', resolution: '草稿 480p / 交付 1080p', why: '视频约 4 折且快;记得出尾帧给双锚,风格才锁得住' },
    { scenario: '广告 / 产品片 / 空镜为主', image_model: 'gpt-image-2.5-flare', video_engine: 'wan3.0', resolution: '480p 试片 / 1080p 交付', why: '无真人脸审核问题,短镜 2 秒起计费最省;赶工换 wan3.0-prime' },
    { scenario: '画面文字多(招牌、屏幕、文件、字卡)', image_model: 'gpt-image-2.5-sunburst', video_engine: 'seedance-2.5', resolution: '720p', why: '中文字形更准;视频按剧的真人/风格化再按上面选(以 get_production_menu 当前可用为准)' },
    { scenario: '打斗、流血场面多的写实剧', image_model: 'gpt-image-2.5-flare', video_engine: 'seedance-2.5', resolution: '720p', why: '图被安全拒的镜平台自动换 Nano Banana 2;视频侧把血腥措辞改成中性描述(Seedance 文本审核严)。不要为了过审换 WAN——写实人脸会被拒(' + MODEL_AVAILABILITY_NOTE + ')' },
  ] as ModelCombo[],
  override_entry_points: [
    { scope: '一批首帧/尾帧(本集批量)', param: 'image_model', param_tools: ['quote_frames', 'generate_frames'], persists: false,
      caveat: '只影响这一批,不改剧级设置;报价与出图必须传同一个,否则 400。`chain_frames` 的自动重构图(reframe)仍用剧级模型,不吃这个参数。' },
    { scope: '单镜重画一张帧', param: 'image_model', param_tools: ['quote_shot_frame', 'generate_shot_frame'], persists: false,
      caveat: '两次必须同值,否则 400 IMAGE_MODEL_MISMATCH;下次批量出图照旧用剧级模型。同一集混用模型会出现两种画风与画幅(Flare 竖屏 1088×1920、Nano Banana 2 竖屏 768×1376),只用在个别镜上。' },
    { scope: '单镜中间关键帧', param: 'image_model', param_tools: ['quote_shot_keyframes', 'generate_shot_keyframes'], persists: false,
      caveat: '报价与出图同值;建议与这一镜首尾帧用同一个模型,否则中段画风会跳。中间关键帧只对 seedance-2.5 / kling-4.0 且 ≥5 秒的镜开放。' },
    { scope: '整集批量出视频里个别镜换引擎(只这一次)', param: 'shot_engines', param_tools: ['quote_videos'], then_tools: ['generate_videos'], persists: false,
      caveat: '传 {分镜id: 引擎},只对这一次整集生成生效,不改剧级与镜头设置;引擎由 quote_id 钉死,要改就重新报价。含指定镜的场景组会**拆成逐镜出**(回执 shot_engines_ungrouped),组内其余镜失去一次成片的连贯——先看 `get_scene_group_plan`,别为一镜拆一个好好的组。引擎须支持本剧分辨率与本镜时长;指定的镜必须这次会出视频(已出过的给它指定 ⇒ 400,改用 quote_regenerate_shot_video 的 model)。' },
    { scope: '单镜视频引擎(存为镜头设置)', param: 'video_engine', param_tools: ['update_shot'], persists: true,
      caveat: '之后这一镜的批量出视频、单镜出视频、重生都按它,传 null 恢复跟随剧级。设了引擎的镜**不进场景组**,失去与相邻镜一次成片的连贯;须支持本剧分辨率与本镜时长,否则 400。' },
    { scope: '单镜重出视频(只这一次)', param: 'model', param_tools: ['quote_regenerate_shot_video'], then_tools: ['regenerate_shot_video'], persists: false,
      caveat: '引擎由 quote_id 钉死,`regenerate_shot_video` 不再收模型参数;不改镜头设置,下次出视频回到剧级或 update_shot 设的引擎。适合「同一镜换个引擎各出一版比一比」。' },
    { scope: '整组重出(只这一次)', param: 'video_engine', param_tools: ['quote_regenerate_scene_group'], then_tools: ['regenerate_scene_group'], persists: false,
      caveat: '整组仍一次成片,组总时长须在该引擎单段上限内(hailuo-3 15 秒;seedance-2.5 / wan3.0 30 秒)且支持本剧分辨率,否则 400——那时改用 update_shot 给个别镜设引擎。引擎由 quote_id 钉死。' },
    { scope: '单镜就地编辑(改色调/局部)', param: 'model', param_tools: ['quote_edit_video_shot', 'edit_video_shot'], persists: false,
      caveat: '报价与编辑同值;只有 seedance-2.5 支持 start_sec / end_sec 区间编辑;hailuo-3 保真度高且便宜,Seedance 剧也可单镜借它编辑;kling-4.0 编辑内测,未开放的剧 400。' },
    { scope: '成片续写', param: 'model', param_tools: ['quote_extend_final', 'extend_final'], persists: false,
      caveat: '报价与发起传同一个;续写要求本剧开放(引擎需 2.5 系),403 = 没开,别重试。' },
  ] as ModelOverrideEntry[],
  asset_routing: [
    { asset: '定妆图 / 设定图(角色身份锚)', tools: ['generate_character_portraits', 'generate_character_sheets', 'generate_portraits_and_sheets', 'derive_character_portrait'], override_param: null,
      model_source: '跟随剧级 image_model,没有按张换模型的入口',
      advice: '身份锚一张有瑕疵会传染全集:剧级模型先定好再出定妆,出完别换剧级模型(换了要重出定妆,否则锚和镜头帧是两种画风)。Nano Banana 2 出这类图按 2K 档计(119 点/张)。' },
    { asset: '场景基板 / 场景变体 / 光照参考', tools: ['generate_scene_images', 'generate_scene_variant_image', 'generate_scene_lighting_ref'], override_param: null,
      model_source: '跟随剧级 image_model,没有按张换模型的入口',
      advice: '空景基板是镜头帧的环境参考,与镜头帧同一模型最稳;想试别的画风应在建剧时整剧定,不要中途改。' },
    { asset: '道具图 / 产品图', tools: ['generate_prop_sheet', 'generate_product_sheet'], override_param: null,
      model_source: '跟随剧级 image_model,没有按张换模型的入口',
      advice: '画面里要出现可读文字(包装、商标、说明)的产品片,建剧时整剧选 gpt-image-2.5-sunburst。' },
    { asset: '镜头帧(首帧 / 尾帧)', tools: ['quote_frames', 'generate_frames', 'quote_shot_frame', 'generate_shot_frame'], override_param: 'image_model',
      model_source: '默认跟随剧级 image_model;可整批或逐镜临时覆盖(见 override_entry_points)',
      advice: '按 image_decision 选:默认 Flare;可读中文用 Sunburst;反复被安全拒或画风漂成动漫的镜换 Nano Banana 2;个别关键镜要最精细换 Pro。' },
    { asset: '中间关键帧', tools: ['quote_shot_keyframes', 'generate_shot_keyframes'], override_param: 'image_model',
      model_source: '默认跟随剧级 image_model,可临时覆盖',
      advice: '与本镜首尾帧保持同一模型。' },
    { asset: '封面 / 剧海报 / 分集海报', tools: ['generate_cover', 'generate_drama_poster', 'generate_episode_poster'], override_param: null,
      model_source: '工具不收模型参数,不能单独指定',
      advice: '别对客户承诺「封面用最贵的模型」;想要更精细只能整剧换模型。' },
    { asset: '整集批量出视频', tools: ['quote_videos', 'generate_videos'], override_param: 'shot_engines',
      model_source: '剧级 video_engine;优先级:quote_videos 的 shot_engines(只这一次)> `update_shot` 存的镜头设置 > 剧级',
      advice: '出视频前就把引擎定好(video_decision ⑤);个别镜这一次换引擎用 shot_engines(含它的场景组会拆成逐镜出),要长期换用 update_shot(会退出场景组)。' },
    { asset: '局部返修 / 视频转绘', tools: ['local_frame_edit', 'repaint_shot_video', 'reskin_shot_video'], override_param: null,
      model_source: '工具不收模型参数,由平台选定(转绘能力见 `get_repaint_capabilities`)',
      advice: '这几步不受 image_model / video_engine 选择影响,不需要也不能为它们换模型。' },
  ] as AssetModelRoute[],
  freshness:
    '每张卡的 measured_at 是那批实测数字的取样日期(生产统计快照,厂商升级后不会自动更新)。转述给客户时带上日期(如「9 月底实测」);' +
    '距今超过约 60 天的数字只当方向参考,不当保证。模型当前能不能用以 get_production_menu 的 availability 为准,价格以 quote_* 报价为准,都不以本段为准。',
}

/**
 * 动作片 / 打斗 / 技能展示片的制作引导。
 * 出处:2026-10-13 内部测试剧实测(单角色、3 镜 18 秒、无对白的高速动作展示,MiniMax 出视频)。
 * 叙事剧那条路(改写 → AI 拆镜)会把动作镜拆碎;下面每一条都是那次实测踩出来的。
 * ★只写通用方法,不写任何具体角色/招式/剧名(通用 SaaS:钉死的内容会以 few-shot 污染所有租户)。
 */
export const ACTION_FILM = {
  when:
    '客户要做动作 / 打斗 / 技能展示 / 特效爆发类短片(无对白或极少对白,看点是动作与特效),或拿来一条参考动作片问「能不能做出来」时走这条。' +
    '有对白、讲连贯故事的剧仍按 pipeline 正常走,只把其中的打斗镜按下面 shot_design 写。',
  setup: [
    '建剧:`create_drama` 一次设好——画幅照参考片(横屏动作片 16:9);art_bible / video_style_prompt 写画风与特效质感(如「2D 动画质感、速度线、动态模糊、能量辉光」);video_negative_prompt 写要压掉的(「画面静止、动作缓慢」);**完全无人声**的片才设 creative_contract speech=forbidden(防厂商自己加台词)——有哪怕一句对白/旁白就别设,否则含台词的镜被预检拦下、视频被强制静音、TTS 也被拒;无配乐需求关 bgm_enabled,无台词再关 show_subtitles。',
    '画风:动画/风格化动作片记得 `update_project_settings` 把 style 从默认 realistic 改成**平台认识的档位键**——日式 2D 动画 anime、国漫 guoman、3D 卡通 c3d、油画 oil(实测 anime 出图即为 2D 动画质感)。别填「2D 动画质感」这类自由描述:认不出的值会退回 realistic,出图提示词仍带着「写实照片」与画风圣经打架。奇幻/仙侠题材先 `set_era_contract` era=fantasy(发光能量、悬浮碎石不会被判「不合时代」)。',
    '入口:资产照常走剧本主干,**只把分镜换成自己写的表**。① `set_script` 写一段动作梗概(人物外观 + 动作经过)→ `rewrite_script` → `review_script` → `extract_assets`(带 review_token;新剧不经改写稿提取会被 400 拒,这一段不能省)——这样才有角色与场景供导入按名字绑定;② 分镜**不调 `generate_storyboards`**(AI 拆镜会把一个连贯动作拆成多个碎镜),改走 `get_storyboard_table_spec` → `check_storyboard_table`(errors 清零)→ `import_storyboard_table`,镜数、秒数、景别、运镜由你定;场景头地点名要与提取出的场景名一致才绑得上。③ 导入默认后台自动补全:`get_autofill_status` 轮询到 done → 再按 shot_design 用 `update_shot` 改首帧/尾帧提示词 → **最后**才 `review_storyboards` 拿 review_token 去出帧(补全或改镜都会让先拿的 token 失效,出帧被 400 拒;改完再审一次即可,免费)。',
    '资产照常齐备:定妆图 + 设定图(`generate_portraits_and_sheets`)、空景基板(`quote_scene_images` → `generate_scene_images`)、`generate_color_script`。提取后先 `get_scenes` 核对:改写可能给一段**连续**动作自行编出时间推进(如同一地点拆出两个时段),这种多出来的场景用 `delete_scene` 删掉、分镜表场景头统一用留下的那个(每个场景都要单独付费出一张基板);剧情里**真有**不同时段(昼夜变化)就保留各自的场景与基板,分镜表场景头的地点和时段要与之对应,否则绑不上或套错光照。',
  ],
  /** 从头到尾的完整调用顺序——三道审查闸与每次改镜后的复审都在里面;各条细节见下面几段。 */
  sequence:
    '★通则:下面每个 rewrite / extract / generate_* 都是**异步**的,调完立即返回;一律轮询到完成再走下一步——文本 agent 看 `get_run_status`,图看 `get_characters` / `get_storyboards`,基板看 `get_pipeline_status`,视频看 `get_storyboards` 的 video_status。' +
    '`create_drama`(+ `update_project_settings` style / `set_era_contract`)→ `set_script`(动作梗概)→ `rewrite_script` → `get_run_status` 到结束 → `review_script` → `extract_assets`(带 token)→ `get_run_status` 到结束 → `get_scenes` 核对场景 → ' +
    '`check_storyboard_table` → `import_storyboard_table` → `get_autofill_status` 到 done → `update_shot`(首帧起势等)→ `review_storyboards` → ' +
    '`generate_portraits_and_sheets`(第一次只派定妆图)→ `get_characters` 轮询到定妆图 ready → 再调一次 `generate_portraits_and_sheets` 出设定图 → 轮询到 sheet ready;基板 `quote_scene_images` → `generate_scene_images`;`generate_color_script` → `quote_frames` → `generate_frames`(首帧,带分镜 token)→ `get_storyboards` 轮询到首帧全部 ready(出图是异步的)→ ' +
    '`tail_frame_plan`(已剔除组内镜等出视频时尾帧送不到的镜,见 not_delivered)→ `update_shot`(last_frame_prompt)→ `review_storyboards`(复审拿新 token)→ 逐镜 `quote_shot_frame` → `generate_shot_frame`(frame_type=last_frame;要批量也可 `quote_frames`+`generate_frames` 带 frame_type=last_frame,只出 tail_frame_plan 列出的镜)→ `get_storyboards` 轮询到尾帧全部落地(还在生成时审查,拿到的 token 会在图落地后失效)→ ' +
    '`review_frames`(★出视频前必过,拿帧层 token)→ `quote_videos` → `generate_videos`(带帧层 token)→ `get_storyboards` 轮询到全部 video_status=ready → `scan_intra_shot_cuts` → `trim_shot` 剪拖沓尾段 → `compose_episode` → `get_final_cut`。' +
    '任何一步之后改了镜,下一个收费步之前都要把对应的 review_* 再跑一次。',
  shot_design: [
    // ★拍子数字与后端判据 action-pace.ts 同源(TARGET_SEC_PER_BEAT / SPARSE_SEC_PER_BEAT / PACE_*_SEC_PER_BEAT),
    // 后端测试 action-pace-mcp-guide-sync.test.ts 逐个比对——改判据数字时这里跟着改,否则那条测试红。
    '★按节拍写,别按秒数塞一个动作:动作镜约 1.3 秒一拍,4 秒写 2~3 拍连续动作(BEAT 1 起势 → BEAT 2 主动作 → BEAT 3 收势 / 下一招),每拍一个看得见的动作、拍与拍首尾相接;拍数与时长同向调(加一拍约加 1.3 秒),别把三拍塞进 2 秒。' +
      '6~7 秒只写一个动作,视频模型会把它拉成慢动作,或前几秒定住再赶最后一拍——`review_storyboards` 会报 action_beat_sparse(自己写的分镜表平均超过 2.5 秒一拍就报)。' +
      'AI 拆镜(`generate_storyboards`)会逐镜标节奏档 pace,按档判:fast 约 1.3 秒一拍、frenzy 约 1 秒一拍、normal 约 2 秒一拍(超过 3 秒一拍算稀疏),slow / pause 留给对峙、反应、留白镜,不评拍子,别为了凑拍硬塞动作。' +
      '例外:大位移动作(俯冲、坠向、冲向这类主体从一处到另一处的整段位移)一个动作就能撑满一镜,不判稀疏。' +
      '一镜只演一个招式从起势到收势,别把三个不同招式塞进一镜;特效约束写进分镜表的 [VFX: …] 行(一条一行),会硬注入出图。',
    '★首帧停在**起势**,别停在**命中**瞬间:实测「出拳击碎岩壁」一镜的首帧被画成了拳已命中,视频只能从命中往后演,蓄力和出拳过程消失。出帧前用 `update_shot` 写 first_frame_prompt(「拳收在腰侧蓄力、身体前压」这类起势姿态),命中与碎裂留给视频去演。',
    '★连续动作段里,上一镜的**尾帧**停在**下一击即将启动的前一瞬**(蓄力、低姿态、重心前压、兵器回到出手位),别停在收招或摆姿势:这样尾帧能直接当下一镜首帧(`chain_frames` 帧链),两镜接上就是一招接一招,不会在接缝处「收招—重新起手」断一下。写 last_frame_prompt 时按这个写,与上面的首帧起势配成一对;孤立的单个动作镜、段里最后一镜照常停在收势 / 落定。只写停在什么姿态,别写停顿或定格多久——时序句会让模型先定格再硬切。',
    '夸张造型(能量包覆的肢体、巨大化的拳头等)只靠首帧维持不住——实测首帧画出来了,视频里退回成普通手臂缠着能量。要它贯穿全镜,首帧与尾帧都要画出该造型,并在 video_prompt 里写明全程保持。',
    '瞬移 / 闪现类效果模型能做(实测:近景 → 能量闪光 → 人消失 → 远处出现 → 冲回近景,4 秒内循环 3~4 次),在画面叙述里写清「消失—出现—留下光迹」三段即可。',
    '大场面(坠击、冲击波、能量柱)用远景 + 拉远:实测能量柱、强闪白、环形冲击波、碎石与镜头后撤都做出来了;人物在画面里会很小,身份一致性靠定妆图与设定图兜住。',
  ],
  continuity: [
    '相邻的连续动作镜会被自动并成**一组**一次生成(场景组),组内时长会按内容重分:实测 6 秒 + 5 秒两镜生成后变成约 8 秒 + 3.7 秒。这是好事——组内动作衔接最顺——但别拿报价时的秒数去卡剪辑点;出视频前用 `get_scene_group_plan` 看分组。',
    '★尾帧只对**单独生成**的镜有用:先看 `get_scene_group_plan`——被并进组的镜,组视频只送组首镜首帧(唯一例外是 seedance-2.5 的关键帧组),给它出的尾帧根本不会送到视频模型,出了白扣费(实测那次就有一张尾帧落在组内、没被用上)。某镜确实需要终态锚,就让它单独出:`update_shot` 给该镜设 video_engine(设了引擎的镜不进场景组,代价是失去与相邻镜一次成片的连贯),否则接受组内由模型自由衔接、不出尾帧。' +
      '单独生成的镜:首帧出完必调 `tail_frame_plan`:冲刺类「从 A 点到 B 点」的镜会被判为状态改变、需要独立尾帧。出尾帧前先看 `get_storyboards` 的 terminal_desc_missing,为 true 的镜用 `update_shot` 写 last_frame_prompt(结束时人在哪、什么姿态、身后留下什么痕迹),否则尾帧大概率被终态闸拒且照常扣费。写完**再跑一次 `review_storyboards`**,用新 token 逐镜 `quote_shot_frame` → `generate_shot_frame`(frame_type=last_frame)出尾帧——改镜会让出首帧时那个 token 失效;组内镜的尾帧出视频时送不到,`tail_frame_plan` 与批量出尾帧都已剔除(见 not_delivered)。报价一次只能用一次,出首帧用掉的 quote_id 不能再拿来出尾帧。首尾帧都出齐后跑 `review_frames`,用它的 token 才能 `generate_videos`(分镜层 token 只放行出帧)。',
    '出完视频用 `scan_intra_shot_cuts` 查镜内乱切;瞬移类的闪切是有意的,别当成故障去重生。',
    // ★门槛数字与后端 shot-keyframes.ts 同源(shotKeyframeWindow 的最短秒数、shotKeyframeEngineKind 的引擎),
    // 后端测试 mcp-usability-drama784.test.ts 逐个比对——改判据时这里跟着改,否则那条测试红。
    '★单镜中间关键帧(`plan_shot_keyframes` → `quote_shot_keyframes` → `generate_shot_keyframes`,在一镜中段钉住某一秒的画面)按剧开放,`get_shot_keyframes` 的 enabled=false 就是本剧没开;' +
      '而且中间关键帧只对 seedance-2.5(以及 kling-4.0)且 ≥5 秒的镜开放(窗口从第 2 秒到结束前 1 秒、相邻至少隔 2 秒、每镜最多 3 张)。' +
      '快节奏动作片多是 2~4 秒的短镜,用不上它——短镜的动作过程靠首帧起势 + 尾帧收势(或下一击的预备姿态)两头钉住;确实要在中段钉住一个画面,就把那一镜写成 ≥5 秒再用。',
  ],
  engines:
    '实测样本(单次,3 镜):hailuo-3 720p,3 镜 18 秒视频 1501 点,无镜内乱切,瞬移 / 碎物 / 冲击波都做出;短板是每镜结尾有 2~3 秒「余韵」(蓄力、烟尘扩散)偏慢,夸张造型不保持。' +
    'seedance-2.5 同题报价约为 hailuo-3 的 3 倍,动作片未单独实测;wan3.0 最省且动作措辞容易过审,但会在镜内自行换机位(叙事剧实测 11/12 镜)——动作片里这有时反而像剪辑,有时是乱切,先出 1 镜看。' +
    '只出 1 次样本不足以下定论,给客户推荐时说明这是单次实测;要比较引擎就同镜各出一版(`quote_regenerate_shot_video` 传 model)。',
  pacing: [
    '动作片的命门是节奏:参考片几乎每一秒都有动作,生成镜头的结尾常拖 2~3 秒。先抽帧看清楚哪一段在拖,再处理。',
    '★拖沓的**尾段用 `trim_shot` 剪掉**(免费,in_ms/out_ms,之后 `compose_episode` 重拼):把镜头在动作结束、余韵刚起时收住。剪之前先确认保留窗口覆盖全部动作:独立生成的镜用 `recommend_trim_window` 看片内活动点(返回 applicable=true 时);**组内镜它返回 applicable=false**,改为下载该镜视频按 0.25~0.5 秒抽帧人工看动作在哪结束再定 out_ms;终拼预检报 trim_truncation_risk 只是提醒,活动点都在窗口内就可以照拼。',
    'speed_factor(`update_shot`,0.5~2.0,免费不重生)只能**整镜**统一变速:会把大招本身一起加快,冲击感变飘。只在整镜都偏慢时用。',
    '★平台**不支持镜内分段变速**(同一镜里大招原速、余韵快放)。客户要那种效果:要么接受 `trim_shot` 剪掉余韵(时长相近,只是剪掉而不是快放),要么 `export_handoff_pack` 把镜头交给客户在本地剪辑软件里做分段变速。`split_shot` 不是解法——拆出来的新镜要重出视频、要花钱。',
    '0.1~0.3 秒级的快切蒙太奇平台不会自动做,走 `export_handoff_pack` 交本地后期。',
  ],
  cost_reference:
    '同一次实测的总花费约 3360 点:视频 1501(hailuo-3,与报价一致)、图片约 1050(定妆 + 设定 + 场景基板 + 3 首帧 + 1 尾帧,落在报价区间内;其中那张尾帧所在镜被并进了组,事后看是白花的)、文本约 810(改写 + 提取 + 导入补全 + 色彩脚本,调用约 60 次)。' +
    '文本步按 token 后付、没有报价,但在这种短片里占比不小,事先要告诉客户。',
}

export const HOW_TO_READ =
  '先按 entry_points 判客户手上的材料该走哪条通道(这是最常被跳过的一步),再按 pipeline 顺序推进、每道 review_gates 必过;' +
  '收费步按 billing.quote_flow 报价确认;遇到质量投诉按 qa_tools 的 symptom 选检测工具先定病因。'

export function buildGuide() {
  return {
    version: GUIDE_VERSION,
    how_to_read: HOW_TO_READ,
    entry_points: ENTRY_POINTS,
    pipeline: PIPELINE,
    review_gates: { rule: REVIEW_GATE_RULE, gates: REVIEW_GATES },
    qa_tools: QA_TOOLS,
    optional_boosts: OPTIONAL_BOOSTS,
    billing: BILLING,
    common_requests: COMMON_REQUESTS,
    local_postproduction: LOCAL_POSTPRODUCTION,
    model_guide: MODEL_GUIDE,
    action_film: ACTION_FILM,
  }
}
export type GuideSection = Exclude<keyof ReturnType<typeof buildGuide>, 'version' | 'how_to_read'>
export const GUIDE_SECTIONS = ['entry_points', 'pipeline', 'review_gates', 'qa_tools', 'optional_boosts', 'billing', 'common_requests', 'local_postproduction', 'model_guide', 'action_film'] as const

const head = (s: string) => /^[a-z][a-z0-9_]*/.exec(s.trim())?.[0] ?? null
const inProse = (s: string | undefined) => [...(s ?? '').matchAll(/`([a-z][a-z0-9_]*)`/g)].map((m) => m[1])

/** 引导里引用到的全部工具名(去重)——哨兵测试用:每一个都必须真的注册了。 */
export function referencedTools(): string[] {
  const out = new Set<string>()
  const add = (v: string | null) => { if (v) out.add(v) }
  for (const e of ENTRY_POINTS) { e.use.forEach((u) => add(head(u))); [...inProse(e.avoid), ...inProse(e.note)].forEach(add) }
  for (const p of PIPELINE) { p.tools.forEach((t) => add(head(t))); if (p.gate) add(head(p.gate)); inProse(p.note).forEach(add) }
  for (const g of REVIEW_GATES) { add(g.run); g.before.forEach(add) }
  inProse(REVIEW_GATE_RULE).forEach(add)
  for (const q of QA_TOOLS) { add(head(q.run)); q.then.forEach((t) => add(head(t))) }
  for (const b of OPTIONAL_BOOSTS) { add(b.tool); inProse(b.when).forEach(add) }
  BILLING.tools.forEach(add)
  for (const c of COMMON_REQUESTS) inProse(c.do).forEach(add)
  // v0.9.1371 — 本地后期段同样纳入哨兵:漏了这几行,这段引导就能悄悄指向不存在的工具。
  LOCAL_POSTPRODUCTION.tools.forEach(add)
  ;[LOCAL_POSTPRODUCTION.when, LOCAL_POSTPRODUCTION.where_it_runs].forEach((s) => inProse(s).forEach(add))
  for (const s of LOCAL_POSTPRODUCTION.stages) { inProse(s.do).forEach(add); inProse(s.gotcha).forEach(add) }
  for (const r of [...LOCAL_POSTPRODUCTION.voice_rules, ...LOCAL_POSTPRODUCTION.not_verified_until]) inProse(r).forEach(add)
  // 模型选型段:正文里反引号包住的工具名同样纳入哨兵
  ;[MODEL_GUIDE.principle, ...MODEL_GUIDE.image_decision, ...MODEL_GUIDE.video_decision].forEach((s) => inProse(s).forEach(add))
  for (const m of [...MODEL_GUIDE.image_models, ...MODEL_GUIDE.video_engines]) {
    [...m.strengths, ...m.weaknesses, m.best_for, m.avoid_for].forEach((s) => inProse(s).forEach(add))
  }
  // 覆盖入口与资产路由:工具名是结构化字段,全部纳入;说明文字里反引号包住的也纳入
  for (const e of MODEL_GUIDE.override_entry_points) { [...e.param_tools, ...(e.then_tools ?? [])].forEach(add); inProse(e.caveat).forEach(add) }
  for (const a of MODEL_GUIDE.asset_routing) { a.tools.forEach(add); [a.model_source, a.advice].forEach((s) => inProse(s).forEach(add)) }
  inProse(MODEL_GUIDE.freshness).forEach(add)
  // 动作片段:全是散文,工具名都用反引号包住
  ;[ACTION_FILM.when, ACTION_FILM.sequence, ...ACTION_FILM.setup, ...ACTION_FILM.shot_design, ...ACTION_FILM.continuity, ACTION_FILM.engines, ...ACTION_FILM.pacing, ACTION_FILM.cost_reference]
    .forEach((s) => inProse(s).forEach(add))
  return [...out].sort()
}

/**
 * server 级 instructions:客户端 initialize 时拿到,多数客户端注入系统提示。
 * 要短——只放入口决策树、产线顺序、硬闸与计费纪律;细节让 agent 调 get_capabilities_guide。
 */
export function buildInstructions(): string {
  const entry = ENTRY_POINTS.map((e) => `· ${e.customer_has} → ${e.flow ?? e.use.map((u) => head(u)).filter(Boolean).join(' → ')}`).join('\n')
  return [
    'StarReel = 预付费 AI 短剧产线(剧本 → AI 改写 → 资产 → 分镜 → 镜头图 → 视频 → 音频 → 成片 .mp4),120+ 个工具,全部走本服务器。',
    '',
    '★第一步永远是判「客户手上有什么材料」——它决定入口,选错入口的返工都是真扣费(全表与要点:get_capabilities_guide):',
    entry,
    '',
    '产线顺序(不跳步):create_drama(建剧即设好世界观/画幅/引擎/模型/一致性锚,全免费) → set_script → rewrite_script → ★review_script → extract_assets → quote/generate_storyboards → ★review_storyboards → 定妆图+设定图 / 场景图 / 道具图 / 色彩脚本 → ★review_assets → run_precheck → quote/generate_frames(默认只出首帧) → tail_frame_plan(哪几镜要独立尾帧) → quote/generate_frames(last_frame) → chain_frames(dry_run→确认后执行)→get_jobs → ★review_frames → quote/generate_videos → 音频 → ★review_videos → 成片前自检(recommend_trim_window/audit_seams) → compose_episode → get_final_cut → review_final_cut。用 get_pipeline_status 查进度。',
    '五道免费硬闸(跳过 → 400):review_script(extract_assets/分镜前)· review_storyboards(出图前,含单镜 generate_shot_frame)· review_assets(出图前,token 作 asset_review_token)· review_frames(出视频前,含单镜 regenerate_shot_video)· review_videos(compose_episode 前);review_token 随下游收费工具传(批量与单镜工具都要),findings 逐条原样告诉客户。',
    '★每层审查之后你还要亲自质检:按返回的 agent_qc 逐件看素材,submit_qc_report 提交报告;灰度剧没交报告进不了下一步。',
    '计费纪律:预付费不透支;大额步 quote_* → 把 estimated_points 原样告诉客户 → 客户同意后 generate_*(quote_id),绝不擅自确认;' +
    '出图类报价给 estimated_points(上界,按它准备余额)与 typical_points(通常花费),两个都说;' +
    '文本步按 token 后付;402 就停下让客户充值,别重试。',
    '长任务异步:generate_* 立即返回,用 get_pipeline_status / get_storyboards / get_run_status 轮询;图片 pending=还在生成,别重复调(重复扣费)。',
    '改写成功后只 edit_rewritten_script 点改,别重跑 rewrite_script;角色外观唯一真相源是人物档案(update_character),别写进 visual_lock/art_bible。',
    '选图片模型/视频引擎、客户问「哪个模型好 / 怎么更省」→ get_capabilities_guide(section=model_guide):各模型实测优劣、价格、决策步骤与推荐组合;建剧时就主动讲给客户定。',
    '做动作 / 打斗 / 技能展示片 → get_capabilities_guide(section=action_film):分镜表直通道、首帧停在起势、并组与节奏剪裁。',
    '不确定该用哪个工具、客户问「你们能做什么」→ get_capabilities_guide(免费、本地)。',
  ].join('\n')
}
