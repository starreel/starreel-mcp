---
name: starreel-drama-production
description: >-
  Operating skill for any AI agent driving the StarReel short-drama production
  pipeline (script → rewrite → extract → storyboards → portraits + sheets → color
  script → scene images → frames → video → voiceover → final cut) over MCP or REST.
  Covers the ordered workflow,
  the entry-point decision table (which channel each kind of customer material
  takes), the eleven operating disciplines (prepaid billing, quote-before-spend, retryable
  failure handling, content compliance, tenancy), and a failure playbook.
license: MIT
homepage: https://api.shortreelai.com/docs/mcp
---

# StarReel Drama Production — Agent Skill

You are an agent driving **StarReel**, a prepaid AI short-drama production
pipeline. You turn a raw script into a finished, downloadable episode by
calling StarReel tools (over MCP) or endpoints (`/v1/produce/*` over REST). This
skill tells you the workflow and the non-negotiable disciplines. Read it before
you spend anything.

Never invent character names, titles, dialogue, or genre from your own
imagination and bake them into calls — the content comes from the user's script.
All examples below use placeholders like `<raw script>` and `<drama title>`.

Motion templates are optional experiments: call `generate_motion_templates` only when the
user explicitly requests it, after storyboards exist (text usage is billed). Missing templates
never require remediation. First/last frames do not inject template hints by default.
Existing templates and manual tools remain available; video delivery or benefit is not guaranteed.

## What you produce

One episode, the **full** pipeline — nothing skipped:

```
create_drama → set_script(raw) → rewrite_script(AI draft, user may edit)
  → [review_script] → extract_assets(cast/scenes/props)
  → storyboards → [review_storyboards]
  → generate_portraits_and_sheets(portraits + sheets = the shot consistency anchor)
  → generate_color_script(unified grading; text step billed by usage, no quote_*;
    regenerating retires the previous AI set in the same scope. Every active row is
    injected, so if an episode carries several sets: get_color_scripts →
    set_active_color_scripts to keep one, or delete_color_scripts)
  → scene-images(empty-set plates = the background anchor — every shot in a scene
    anchors on its plate; skip it and each scene's FIRST shot has no background
    anchor at all, and the backdrop drifts from shot to shot)
  → prop sheets(generate_prop_sheet per referenced prop = the prop anchor)
  → [review_assets]
  → frames(first frames → tail_frame_plan → tail frames)
  → seams(chain_frames dry_run → confirm → run → get_jobs until its reframe images finish;
    per-shot fixes via chain_shot_from*)
  → [review_frames] → videos → generate_tts(voiceover) → [review_videos]
  → pre-compose checks(assets changed? get_stale_portrait_frames / get_asset_versions
    → scan_intra_shot_cuts → per shot recommend_trim_window → trim_shot
    → audit_seams dry_run, run only after the customer accepts token billing)
  → compose_episode → final cut (.mp4 link) → review_final_cut
```

The five `[review_*]` steps are free and **enforced** — see discipline 11.
Nothing downstream of them runs until you have reviewed that layer **and done
your own QC of it** (look at the materials yourself, then `submit_qc_report`).

`project_type` picks the flavor at `create_drama`: `drama` / `ad` / `mv` /
`brand_film`. MV replaces `rewrite_script` with
`set_mv_lyrics → generate_mv_story → generate_mv_script`, then rejoins the
standard extract → storyboards → … flow. Call `list_project_options` first to
show the user the real project types, aspect ratios, and resolutions.

Free (DB + ffmpeg, no vendor call): `create_drama`, `set_script`, all `get_*`,
edits, `update_project_settings`, `compose_episode`, `render_multi_aspect`,
`generate_sfx` / `generate_effects` / `generate_transitions` (local-library
match), `generate_deliverables`, `add_product` / `list_products`.
Metered (every AI generation): all images, all video, TTS, and all LLM text
(`rewrite_script`, `extract_assets`, art-bible, visual-lock, setting-brief,
style/color/motion locks, MV story/script, subtitle translation). Only the
big-ticket image/video stages (portraits, storyboards, frames, videos,
scene-images) carry a `quote_*`; the other metered steps have no quote and bill
by usage — 402 mid-run if the balance can't cover them (never overdraft).

## Which entry point? — match the customer's material first

The most common agent mistake is not a wrong parameter but a wrong **entry
point**: everything gets pushed through `set_script → rewrite_script`, even
material that has its own channel. Decide this before calling anything. The
server ships the same table as `get_capabilities_guide` (free, local, no
network — call it whenever you are unsure what the platform can do) and
announces a condensed version as MCP `instructions` at connect time.

| The customer has | Use | Never |
|---|---|---|
| A novel / outline / synopsis (not yet a screenplay) | `set_script` → `rewrite_script` (creative rewrite builds hooks and beats) → `review_script` | — |
| A finished screenplay (scene headers + dialogue lines) | `set_script` → `rewrite_script` (auto two-pass fidelity: dialogue byte-locked) → `get_script` (read `rewrite_additions`: voice lines / edit directives the rewrite added that are not in the source — settle each before going on) → `review_script`; force with `rewrite_pipeline: "two_pass"`, `fidelity_enforce: 1` | pasting it into `edit_rewritten_script` (400) |
| Wants to rewrite on another AI / says our rewrite "changed too much" | `get_script_format_spec` → external rewrite → `check_script_format` → `adopt_external_script` (exit A) or `set_script` + `rewrite_script` (exit B) | skipping the check; `edit_rewritten_script` |
| A finished **shot list** (per-shot seconds / shot size / camera move) | `get_storyboard_table_spec` (the contract: shot-size / camera-move vocabulary, body layout, text-card syntax, a prompt for the external AI) → `check_storyboard_table` (same parser as the import; clear `errors`, read every `warning` — a missing duration, an unrecognised shot size or an empty body all get imported as-is) → `import_storyboard_table` (defaults to `auto_complete`: one background batch fills the professional fields and expands every shot's platform-built base description into full image / video prompts — metered text, tell the customer first; `auto_complete: false` imports only **and generates no composition contract** — read `contract_coverage` in the receipt and follow the remedy its `note` gives (normally `autofill_storyboards`) before generating frames) → `get_autofill_status` until `done` → `review_storyboards`. If the source shot list states camera angles (side / high / low / over-the-shoulder / reverse), which shot continues or cuts, or who stands where facing which way, carry them over with the spec's optional angle segment, `接`/`切` segment and `[站位]` line — without them `angle` stays empty and blocking is only inferred, so positions and camera setups jump between shots | `rewrite_script` + `generate_storyboards` — strips every production parameter (measured: 8 shots / 36 s became 20 shots / 109 s); importing without the check; reviewing before the completion batch finishes (the token expires when shots change) |
| **Structured data** — their own tool / spreadsheet export, or an external AI producing JSON (cast + scenes + shots in one go) | `get_bulk_import_spec` (contract + template + worked example + enums, same source as the validator) → `check_bulk_import` (same zod schema; unresolved character / scene references, dead shots and stage directions inside dialogue are surfaced) → `bulk_import_storyboards` (`mode: "replace"` only with the customer's explicit OK; defaults to `auto_complete`: professional fields for every shot, full image / video prompts only for shots that had no `image_prompt` — prompts you supply yourself are kept verbatim — metered text, tell the customer first; `auto_complete: false` imports only **and generates no composition contract** (visible head count, person / body-part / prop subject and shot size are then only inferred from text) — read `contract_coverage` in the receipt and follow the remedy its `note` gives (normally `autofill_storyboards`) before generating frames) → `get_autofill_status` until `done` → `review_storyboards` | converting the JSON to text for `import_storyboard_table`; hand-building shots with `update_shot`; reviewing before the completion batch finishes |
| Their own portraits / scene / prop / shot images | `upload_image` · `set_character_portrait` · `upload_scene_image` · `upload_prop_sheet` · `upload_shot_frame` — **check the image before uploading** (see *Customer-supplied images* below); after a portrait swap, `generate_character_sheet` for that character (the old sheet is invalidated and **not** regenerated automatically) | rendering a "fix" elsewhere and uploading it — use `generate_shot_frame`; uploading a group photo, a captioned/watermarked image, or a multi-view sheet as a portrait; uploading a scene photo with people in it |
| Their own **footage** for a shot (screen recording, product b-roll, an existing clip) | `upload_shot_footage` → that shot is no longer AI-generated (frames/video skipped, final cut uses the clip as-is, duration written back from the clip); **it overwrites whatever AI video that shot already had**, and afterwards every AI video call on it (including `edit_video_shot`) is refused with **409** until you `clear_shot_footage` or pass `replace_user_footage: true` | pasting an externally AI-generated clip to "fix" a shot — it carries none of this film's identity / style anchors; use `regenerate_shot_video` instead |
| A **greybox / 3D previs** or any clip whose motion, camera move and blocking a shot should be **generated from** | `create_motion_reference` (greybox: `kind` = `greybox_coarse` / `greybox_fine`) → `attach_motion_reference` — with several proxies pass `greybox_bindings` (which coloured proxy is which character) → `quote_videos` / `generate_videos` as usual; the shot's first/last frames are not sent and identity comes from the character references. Coarse greyboxes built from simple primitives work best; keep trail lines / axes / camera frustums out of fine greyboxes | `upload_shot_footage` (that makes the clip the finished shot); a greybox with several characters and no bindings — identities get swapped |
| Shot size / camera move / blocking keep coming out wrong and the client has **no greybox** | `generate_greybox_previs` (`dry_run=true` first to see which fields and fallbacks it uses; fix fields with `update_shot`) — the platform renders a coarse greybox from the storyboard fields and fills `greybox_bindings` → `get_greybox_previs` → `review_frames` → `quote_videos` / `generate_videos`. Tell the client first: first/last frames are not sent and the video quote rises by about 20% | Using it on insert shots, shots with no on-screen character, shots over 15 s or state-change shots (it returns the reason instead) |
| A clip that should **drive the motion** of an AI shot (a blocking/previz pass, a dance or action reference) | `edit_video_shot` with `reference_video_urls` — the shot keeps its AI video and borrows the clip's movement. To make the clip itself the source and restyle it in place, `upload_shot_footage` it first, then `edit_video_shot` with `replace_user_footage: true` | `upload_shot_footage` alone — that registers the clip as the finished shot, so nothing gets restyled and every later AI call on it returns 409 |
| A clip whose **motion should be kept while the people / outfits are redrawn** (video repaint) — their own footage or a shot already generated here | `get_repaint_capabilities` (is it enabled for this drama; `relayMaxSegments`) → for their own clip, `upload_shot_footage` it onto a shot first → `quote_repaint_shot_video` → `repaint_shot_video` (prompt + reference image; with no `reference_image_url` the shot's character portrait is used — without any reference the person is redrawn too) **or** `quote_reskin_shot_video` → `reskin_shot_video` (`first_frame_url` = an already-reskinned first frame that matches the original first frame's composition, pose and props exactly) → `get_repaint_status` with the returned id until `completed` → `restore_repaint_original` to switch back (free). Motion, lip timing and camera move follow the source and its audio is carried over. ≤5 s is one charge (billed as 5 s); with long-shot relay enabled, 5–~14 s is split into ≤3 relayed segments, one charge each, and the quote is the total and the charge cap. A quote is tied to the shot's current video — if that video changes, generating returns 409; re-quote (free) | `edit_video_shot` to swap the whole cast or wardrobe (it edits by instruction); clips longer than ~14 s (`split_shot` first) |
| `review_storyboards` reports `forbidden_term` (light / color-temperature / BGM wording in the shot text) | every hit is listed at once in the finding's `hits` (`shot`, `field`, `term`) → `get_shot_prompts` to read that field (`description` is returned there too) → `update_shot` to remove the term from that field; if the intent is lighting, move it to `update_shot`'s `lighting` field (not scanned, and video / image generation read it); a hit with `field=sound_effect` is fixed with `update_shot`'s `sound_effect` field (its current value is in `get_shot_prompts` too) → `review_storyboards` again | rewriting the whole shot blind, or putting the lighting back into `description` / prompts in other words |
| The delivered image prompt still carries old `[SHOT CONSTRAINTS]` / `[DO NOT GENERATE]` / `[DO NOT IN THIS SHOT]` requirements after you rewrote the shot, or a chained first frame keeps failing `seam-contract-mismatch` because an object from the previous shot's tail frame is missing even though this shot says it must not appear | `get_shot_prompts` (returns `shot_constraints` as the original lines and `negative_action`) → `update_shot` with `shot_constraints` (full replace; `null` / `[]` clears) and / or `negative_action` (full replace; `null` / `""` clears). Write "X is not in frame" / "do not show X" for anything this shot deliberately drops: the seam check then does not count X's absence as a discontinuity (rolled out per drama); anything else that disappears or moves is still rejected → regenerate the frame (quote first) | re-chaining or regenerating the same frame again and again without changing the shot's own declarations (every attempt is charged) |
| A shot/reverse-shot or over-the-shoulder pair (camera over A's shoulder onto B, then over B's shoulder onto A) | `update_shot` the second shot with `continuity_intent: "shot_change"` — it keeps the frame chain (re-framed first frame) but never takes the video-extension path, so the shot is rendered from its own first/last frames | `continuous_action` on a reverse shot: extension continues the previous clip's camera and the model invents the turned-around view |
| A scene plate that came out wrong (backdrop, era, light, layout) | `get_scene_prompt` → `update_scene` (`image_prompt`) → `quote_regenerate_scene_image` (tell the customer the points — it includes the lighting reference the platform auto-derives after a plate change when no wide-shot frame exists) → `regenerate_scene_image` with that `quote_id` (after `upload_scene_image` the platform does **not** auto-create the lighting reference — if the reply says `lighting_ref.needed`, quote it with `quote_scene_lighting_ref` and, once the customer agrees, `generate_scene_lighting_ref`); already-rendered shot frames still anchor on the old plate, so regenerate those shots too | re-running `generate_scene_images` (it only fills scenes that have **no** plate — it will not touch this one) |
| A voice sample / a required voice | `clone_voice` → `speak_with_voice` → `set_character_voice` / `assign_voices` | cloning without the rights-holder's consent |
| No sample, but a character already speaks in a rendered shot | `set_voice_anchor_from_shot` (free; native-audio dramas: locks the voice for later videos) → regenerate `stale_shots` | picking the voice after the whole episode is rendered |
| **No sample** — just an idea of the voice (a narrator, a character that deserves its own voice) | `design_voice` (one-sentence description, free) → `get_voice_design` until `done` (candidates arrive as local wav files — let the customer listen) → `save_designed_voice` (pick one; billed like a clone) → `set_character_voice` (or `set_narrator_voice` for the drama's narrator) | generating every line straight from the description — each generation is a different person; naming a real person to imitate their voice |
| A song + lyrics | `create_drama` (`project_type: "mv"`) → `set_mv_lyrics` → `generate_mv_story` → `generate_mv_script` | `rewrite_script` (blocked for MV) |
| Lyrics only, no song (MV) | `create_drama` (`project_type: "mv"`) → `set_mv_lyrics` → `suggest_mv_song_styles` → `quote_mv_song` → `generate_mv_song` → `get_mv_song` → `select_mv_song` → `generate_mv_story` → `generate_mv_script` | Confirming lyric rights on the user's behalf (`lyrics_rights_confirmed` must come from the user); picking a candidate by QC text alone without letting the user listen |
| A product / brand | `create_drama` (`project_type: "ad"` or `"brand_film"`) → `add_product` → `generate_product_sheet` | writing brand copy as dialogue (it gets spoken) |
| Generated shots / a cut that needs changes | `scan_dialogue_coverage` / `scan_intra_shot_cuts` first, then `get_shot_prompts` · `update_shot` · `replace_shot_dialogue` · `repair_episode_dialogue` · `split_shot` · `trim_shot` · `set_shot_post` (free per-shot finishing: mirror an axis-crossing shot incl. swapped L/R audio, grade groups + reference shot for matched exposure/white balance, J-cut lead; needs `compose_episode`, not `rerender_episode`) · `set_ambient_bed` (free continuous ambience bed across a run of shots, ducked under speech) · `regenerate_shot_video` · `edit_video_shot` → `rerender_episode`. To put **specific shots on a different video engine** in a whole-episode run, pass `shot_engines` (`{storyboard_id: engine}`) to `quote_videos` (a scene group that contains a picked shot is **split into per-shot generation** — listed in `shot_engines_ungrouped`; its other shots stay on the drama engine but lose the group's one-take continuity, so don't break a good group for one shot; a shot that already has a video is not re-run by the episode run, so picking an engine for it is rejected). Re-quoting after a partial run prices only the shots that will actually be dispatched (`shots_total`; already-finished ones are counted in `shots_already_done`, except that a scene group with any unfinished shot is re-run whole). To make a shot **always** use a different engine (single, batch and regen alike), set `video_engine` with `update_shot` (stored on the shot, shown in the web workbench; such a shot is never put in a scene group; explicit per-call parameters still win). To re-run **one scene group** (one request, keeps in-group continuity) — optionally on a different engine for that run — use `quote_regenerate_scene_group` (`shot_numbers` = exactly one group from `get_scene_group_plan`, optional `video_engine`; the whole group must fit that engine's single-clip limit) → `regenerate_scene_group`. A finished group video is **written back shot by shot** (~20 s per shot): meanwhile those shots show `video_status=slice_writeback` (and `get_pipeline_status` lists `slice_writeback_shots`) while `video_url` still shows the old clip — that is not a failure; regenerating them then returns 409 `SLICE_WRITEBACK_IN_PROGRESS` (nothing charged), so wait 1–3 minutes and check again. To retry **one shot on a different video engine**, pass `model` to `quote_regenerate_shot_video` (that shot, that regeneration only — the drama's `video_engine` is untouched; the quote pins the engine, so changing it means re-quoting). **Which engine is cheaper?** `quote_videos`, `quote_regenerate_shot_video` and `quote_regenerate_scene_group` attach `engine_comparison` by default: every available engine re-priced the same way (equal to re-quoting with it), shots it can't take with the reason, and its measured pros/cons from `model_guide`; `quote_videos` also gives a `recommendation` (scene groups stay on the current engine, other single shots move to a cheaper suitable engine) with ready-to-send `shot_engines`. It never changes the quote you got — tell the client the options and re-quote only with their consent. If the picked engine is unavailable (disabled in the console / closed for this content class / registry), the quote itself comes back as `http_status: 409`, `code: MODEL_UNAVAILABLE` with no `quote_id` and nothing charged: `blocked_shots` lists only the affected shots and `alternatives[]` prices each usable engine the same way (for `quote_videos`, send its `shot_engines` back as-is) — stop and let the client choose | re-composing to fix what a clip *says*; switching the whole drama's `video_engine` just to fix one shot |
| One person at several ages built as separate characters, and their portraits look like different people (or a mole switches sides) | pick the character whose portrait is right as the reference: `quote_derive_character_portrait` (`reference_character_id`, `age_stage`) → customer agrees → `derive_character_portrait` → `get_derived_portrait_candidates` (inspect each) → `adopt_derived_portrait` → `generate_character_sheet`. Check the target's `appearance` describes clothing for that age first — cross-character derivation dresses the target from its own profile, not the reference image | re-running batch portraits hoping the faces line up; editing the reference image elsewhere and uploading it |
| Finished first / last frames are not used by the video (`frame_delivery` says `reference_video_exclusive`, or the quote has an `av_anchor_strips_frames` advisory) | `get_av_anchors` → show the customer which shot the costume video anchor was cut from (open `anchor_url`) → with their OK `clear_character_av_anchor` → re-quote. Removing it means dialogue shots no longer anchor to the clip's voice; `allow_auto_rebuild: true` re-enables automatic anchoring | regenerating frames again (they will be stripped again); removing the anchor without telling the customer about the voice trade-off |
| Wants old portraits / sheets / a shot's old tail frame "deleted" | `set_character_portrait` (old assets listed in `old_assets`) · `clear_shot_frame` (old tail frame) → `regenerate_shot_video`; `list_unlinked_assets` lists the drama's unlinked old assets (a history list, not proof of ownership). Both only **unlink** — files are not deleted (`physically_deleted` is always empty; `in_history: false` means the platform kept no record, so save that URL if it matters). Tell the customer exactly that | telling the customer the old image was deleted; writing `last_frame_image: null` through the internal API |
| Customer explicitly accepted a shot's video, then its frames / scene / character changed (the platform now flags that video stale) | `lock_shot_video` (only after the customer confirms; locks the **current** video plus the inputs it was made from — frames, prompt, reference list). While locked: `review_videos` stops reporting `video_stale` for it (a `video_locked_frames_changed` warning instead), `get_asset_versions` shows `acceptance_locked`, native-voice `stale_shots` skip it, and every call that would replace it (`regenerate_shot_video`, `edit_video_shot`, repaint / reskin, footage upload / clear, a whole-episode `generate_videos` that would re-run its scene group) is refused with **409 VIDEO_LOCKED**. To replace it later, get the customer's OK and `unlock_shot_video` first. If the video is swapped by another path the lock lapses on its own (`video_lock.broken`) | regenerating an accepted shot just because it shows as stale; locking on your own judgement or because generation finished |
| Wants an old image **permanently** deleted from storage (not just unlinked) | `preview_delete_asset` → show the customer exactly what it says (blocking references, history that will break, copies) → only after an explicit "confirm delete" → `delete_asset` with the `confirm_token`. Irreversible; only the drama owner; only files with trusted provenance (generated for this drama, or uploaded through the platform with a grant record) | deleting without showing the preview; retrying automatically; treating `list_unlinked_assets` as proof the file is unused |
| Cross-era drama (scenes in different periods) — checking props fit their period | `get_props` → read each prop's `era_audit` (`form_consistent`, `conflicting_scopes`, `violations`); `audit_prop_era` to re-check after a new sheet. On a conflict: `update_prop` with a precise `era_lock` (dynasty + physical form) → `generate_prop_sheet`, or bind a different prop to those shots. `run_precheck` also lists shots whose bound prop conflicts (`prop-era-conflict`) | trusting the prop's name or description alone; regenerating shot frames before the prop sheet is fixed |
| Wants to assemble the cut themselves | `export_handoff_pack` → `build_av_timing_contract` → `get_handoff_toolchain` → **`register_external_delivery`** when the cut is final | `compose_episode` (pick one); delivering a cut the platform has no record of |
| A multi-language release | `translate_subtitles` · `subtitle_secondary_lang` in project settings | — |

### Customer-supplied images

The platform checks every `set_character_portrait` / `upload_scene_image`
image before registering it; a non-conforming image is refused with **422**
and is **not** registered. Look at the image first and ask the customer for a
better one rather than uploading and bouncing.

| Upload | Must be | Why |
|---|---|---|
| Portrait (`set_character_portrait`) | **only that one character**; a single image from a single angle (not a collage / grid / multi-view sheet); front or 3/4, face clear; clean background; **no text anywhere** (watermark, caption, name tag, logo, printed clothing) | it becomes the top-priority identity anchor and the face lock: a second person makes the anchor ambiguous (faces swap or blend), and any text is copied into every shot. The multi-view **sheet** is generated by the platform from the portrait — don't upload one as the portrait |
| Scene image (`upload_scene_image`) | **an empty set — no people at all** (including distant passers-by and people on posters / screens); a single image; no overlaid text / watermark / logo (signage that is part of the place is fine) | it is the background anchor for every shot in that scene; people in it get copied into the shots as extra bystanders or ghost characters |

When refused, relay the `message` to the customer as-is. Pass
`allow_issues: true` only when the customer has seen the issues and explicitly
insists on that image (the check is automatic and can be wrong).

## Opening plan — models, budget and execution mode, confirmed once

Right after `create_drama`, before any paid step:

1. Ask the basic video parameters: project type, aspect ratio, episodes ×
   minutes per episode, roughly how many shots per episode, subject class
   (`realistic_human` / `stylized` / `product`), original clip audio or TTS.
2. Call `get_production_menu` (free). Pass `shots_per_episode` (or
   `avg_shot_sec`) whenever you know or can estimate it from the script:
   video is billed per shot and a shot shorter than the engine's minimum is
   billed at that minimum (Seedance / MiniMax H3 4 s, Kling 4.0 3 s,
   WAN 3.0 2 s), so a film of 2-second shots costs about twice what minutes
   alone suggest. Pass the same value again to `confirm_production_plan`. It returns three packages built only
   from models that are **available right now for that subject class** — a
   model can be temporarily unavailable for one class (e.g. realistic humans)
   while fine for another. Never recommend models from memory. Relay each
   package's `effect`, live `estimate` (typical and upper bound), `warnings`,
   `substitutions` and the `not_included` list. `estimate: null` means live
   prices are unreachable — say so, don't invent numbers.
   The estimate already includes the text steps (script rewrite, shot
   breakdown, storyboard completion; `breakdown` item `text`, about 360 points
   per shot). QC re-takes are **not** in the upper bound — the overrun
   allowance covers them. Each package carries `recommended_budget`
   (upper bound without the `text` item × 1.2, plus the text estimate) and the menu carries `recommended_overrun_pct` (30) and
   `budget_advice`: by default suggest budget = `recommended_budget` and a 30 %
   overrun cap, and say it is only a suggestion — the customer decides.
   For a professional customer picking their own models, call it again with
   `custom` (image model + video engine + resolution): the response gains a
   `custom` preview (availability + live estimate) to relay before confirming.
   The platform does not currently publish how often past dramas needed the
   overrun allowance: never estimate such a percentage or number for the
   customer. If asked whether the allowance will be used, just explain it
   covers QC re-takes and re-runs after vendor rejections, and is not charged
   if unused.
3. Let the customer pick an execution mode (`pro` — they control every step;
   `auto` — one-click; `custom` — they pick which stages to delegate), a budget
   (`budget_points`, required for auto/custom; default suggestion is the
   package's `recommended_budget`) and an automatic overrun cap
   (0 / 10 / 20 / 30 / 50 %; default suggestion 30 %). If the customer picks
   other numbers, use theirs.
4. Summarize everything; only after the customer explicitly agrees call
   `confirm_production_plan` with `customer_confirmed: true`, passing the
   chosen package's `combo` back as `expected_combo` and its
   `estimate.total.upper` as `expected_total_upper` (for a custom combo, pass
   `custom.estimate.total.upper`; without it you get
   `409 CUSTOM_ESTIMATE_UNCONFIRMED`). Never confirm on their
   behalf. `409 PACKAGE_CHANGED` means the package changed after the menu was
   shown (fallback model or a price rise above 5%) — present the new combo and
   estimate from the response and ask again.

After confirmation, every paid dispatch is re-checked server-side: the model
must still be available (`409 MODEL_UNAVAILABLE`) and quote upper bound + spent
must stay within budget × (1 + overrun %) (`402 BUDGET_WOULD_EXCEED`). Nothing
is charged when blocked — stop and ask the customer; don't switch models or
raise the budget yourself. `get_production_plan` shows the plan, budget headroom
and whether the overrun allowance is in use.

### Executing by mode (`get_production_plan` → `autopilot`)

Read `autopilot` before working on a confirmed drama. `enabled: false` (rollout
`AUTOPILOT_DRAMAS` not open for this drama), `pro`, or no plan → every quote,
review verdict and suggestion goes to the customer first, exactly as below.
In a **delegated stage** (`auto` = all stages; `custom` = stages whose
`stage_control` is `agent`) don't ask the customer:

- follow `get_pipeline_status` → `next_action` (`run` / `wait_customer` /
  `ask_customer` / `done`); confirm quotes yourself while they fit the hard cap;
- review + agent QC every layer as usual, then do what `autopilot.next_step`
  says: errors that are all in `auto_ack_codes` (heuristics) → pass
  `auto_acknowledge: true` to the next paid step; anything else → fix and
  re-review, at most `max_fix_rounds` rounds (default 3, counted server-side);
- per-shot re-takes are capped server-side: the same shot can be re-generated
  at most 3 frame rounds (`generate_shot_frame`) and 3 video re-runs
  (`regenerate_shot_video` + `edit_video_shot` combined). Hitting the cap returns
  `409 AUTOPILOT_SHOT_REGEN_LIMIT` (nothing dispatched or charged) — don't route
  around it with another tool; ask the customer. If they approve more, quote as
  usual and pass `customer_approved_more_regens: true` on the generate call (one
  more full allowance); if they accept the shot as is, move on and pass
  `acknowledge_review: true` on the next paid step to record their decision;
- decisions follow `default_decisions` (adopt only `must` suggestions that keep
  the customer's lines, apply precheck proposals, first BGM candidate,
  auto-assigned voices, never delete characters); `never_auto_actions`
  (`mode=replace`, deleting assets, overwriting customer uploads,
  `allow_era_ref_conflict`, voice cloning, `confirm_delivery_acceptance`) always
  need the customer;
- `402` / `409` (incl. `AUTOPILOT_SHOT_REGEN_LIMIT`) / `400 AUTOPILOT_MUST_ASK` / non-empty `pending_questions` →
  pause and ask everything in `get_autopilot_log` → `pending_questions` **at
  once**. The log is written by the server; your own claims don't count.
- When done, present `get_autopilot_log` → `report`: spend, fix rounds per
  layer, per-shot re-takes (`shot_regens`), what was auto-acknowledged,
  leftover defects.
`403 PRODUCTION_PLAN_NOT_OPEN` means the drama isn't in the rollout yet —
follow the normal step-by-step flow.

## Execution tiers — when to just do it vs. when to ask

Don't ask the user at every step. Sort work into three tiers:

1. **Project settings — free; do them first; don't ask.** `project_type`,
   `setting_brief` (worldview / ERA LOCK), `ethnicity`, aspect & resolution, and
   the consistency anchors (`cinematography_prompt`, `art_bible`, `visual_lock`,
   `video_style_prompt`) are all free and the foundation that steers every later
   generation. Set them up front via `create_drama` / `update_project_settings`
   — don't build an empty shell, or all downstream generation drifts.
   **Free aspect ratio (Seedance 2.5 only, rolled out per drama).** Besides the
   fixed presets, `aspect_ratio` accepts a number such as `2.35` (or `"2.35:1"`
   / `"47:20"`, width÷height within 0.4–2.5). It requires `video_engine`
   `seedance-2.5`, a Seedream `image_model` and a non-4k resolution; the video
   follows the first-frame size, so every shot needs a first frame — scene
   groups, reference-to-video, keyframe groups and text-to-video can't use it.
   A drama that isn't enabled gets a 400: tell the user and pick a fixed preset.
   At creation it only works once fully rolled out — otherwise create with a
   fixed preset, then change it with `update_project_settings`.
   **Honor explicit creative requirements.** `creative_contract` on
   `create_drama` / `update_project_settings` accepts `version: 1`, optional
   `speech` (`unspecified` / `forbidden` / `required`), `music`
   (`unspecified` / `forbidden`), and `pacing` (`unspecified` / `quiet`).
   Set these only from the customer's explicit choice, never infer them from
   genre. Omission preserves settings; `null` clears; an object replaces the
   whole contract. Forbidden speech covers dialogue, narration and singing;
   environmental/action sounds remain allowed. Forbidden music applies to
   video output and final composition; customers may still generate, save and
   select music assets. Music already mixed into native clip audio needs
   separate handling. Quiet pacing suppresses generic climax/valley advice.
   **Set the structured era contract for anything non-contemporary or surreal.**
   `setting_brief` is free text: it supplies background but cannot hold the
   frame. The one mechanism that outranks the visual lock is the structured
   contract — `set_era_contract` per episode (`get_era_contract` reads it back),
   one of `modern` / `republican` / `historical` / `fantasy` / `surreal`. Leave it empty and
   the platform can only fight drift with prose in the prompt body; contemporary
   objects bleeding into period frames almost always traces back to an empty
   contract. **Xianxia / mythic-otherworld projects must use `fantasy`, not
   `historical`** — the latter demands period-accurate realism and will judge
   glowing energy, floating landforms and non-human forms as "wrong era",
   dragging the look toward literal historical drama. **A contemporary world
   with author-defined surreal elements (surreal bodies, urban anomalies) must
   use `surreal`, not `fantasy`** — list each element in `positive`; they are
   treated as world canon, body traits apply to every person in frame including
   crowds, environmental traits apply to the world only. A single scene can break
   away via `update_scene`'s `era_contract` (scene level outranks episode level).
   **When the era check conflicts with a customer-uploaded portrait** (the upload
   itself, or the body / hair / sheet images derived from it), frame generation
   stops with `400 ERA_USER_REF_CONFLICT` — nothing generated, nothing billed. Do
   not retry blindly and do not pass `allow_era_ref_conflict: true` on your own:
   tell the customer which character and image was flagged, and let them choose —
   keep the look (then pass `allow_era_ref_conflict: true` on `generate_shot_frame`
   / `generate_frames`; the images are kept, not dropped), fix the portrait, or fix
   the era contract. `generate_frames` dispatches in the background, so a shot
   blocked this way does not error the batch call — after it, read `get_jobs`:
   `frame_dispatch_rejections` lists every refused shot with its `code` and message.
   **Intentional cross-era shots** (time travel, heritage, a flashback figure in a
   modern scene): `allow_era_ref_conflict` only covers that one request, so every
   re-generation is blocked again (`era_identity_ref_blocked`). With the customer's
   consent, register the shot once with `update_shot` `era_crossover` (a short
   reason): from then on that shot keeps the character references and the frame
   audit no longer rejects it for era (other defects still reject). Unregistered
   shots are blocked as before; pass `null` to unregister.
   **Props are a separate chain and the era contract does not reach them.** The
   white-background prop sheet deliberately injects no visual lock and no era
   contract (long lock prose drowns the style words), so a prop's period rests
   entirely on its own text. Props whose names carry no period read (a ledger, a
   brush rest, a long table) get whatever era the model assumes. In a drama that
   spans eras, set `era_lock` per prop — `create_prop` takes it at creation
   (the sheet is generated right after the row lands, so filling it in later
   means regenerating), `update_prop` changes it. `get_props` does not read it
   back; that is intentional, not a bug.
   **Never pin a specific character's wardrobe / hair / look inside
   `visual_lock` or `art_bible`** — those hold scene-level and world-level locks
   only. The **single source of truth** for a character's appearance is the
   character profile that `extract_assets` produces (edit it via
   `update_character`). Writing appearance in both places guarantees they
   contradict: portraits follow the profile, sheets follow the lock, and the
   consistency gate then rejects the sheet against the portrait **every single
   retry** — a structural dead loop that only burns money.
2. **Pipeline backbone — metered; in order; quote-then-confirm.** storyboards
   (text-only, needs no image) → portraits → **character sheets** → color script
   → scene images → frames → videos → TTS → compose. Build portraits and sheets
   **after** storyboards, never before: storyboards need no image, and once they
   exist you can see which visual characters never appear and `delete_character`
   them first. `generate_portraits_and_sheets` renders **every undeleted visual
   character** that still lacks an image / sheet — it does not consult shot
   bindings — so an unused visual character left in the cast is billed like any
   other. Pruning is **drama-wide, not per episode**: characters belong to the
   drama, and `delete_character` removes the role from every episode's frame
   assembly, so delete only a character that appears in no shot of **any**
   episode and is not planned for a later one (confirm with the customer); when
   in doubt keep it — one portrait costs far less than a missing identity anchor
   in a later episode. Voice-only roles (`char_type` `voiceover`: narrator, phone
   voice) are skipped by the portrait step and have no shot binding by design —
   **keep them**, they still carry the dubbing. This is also the order
   `get_pipeline_status` reports.
   Spending stages follow the normal quote → show the user → confirm flow
   (discipline 2). `quote_character_portraits` quotes **portraits only**; the
   sheets that must follow have no quote tool (billed by usage) — tell the user
   about them in the same breath, don't stop after portraits.
3. **Optional boosts — metered; proactively offer them.** world concept,
   art-bible generation, scene groups, lipsync, posters/covers,
   SFX, BGM, subtitle translation. These lift consistency/quality but aren't
   required to finish an episode. **Proactively tell the user they're available
   and show a quote, then run on their OK** — neither silently skip them nor
   auto-charge.

## The eleven disciplines (hard rules)

These are not suggestions. Violating them wastes the user's money or produces
content that will be rejected.

1. **Prepaid — never overdraft.** The account can never go negative. Before a
   large spend, if unsure of balance, call `get_budget_status` /
   `get_cost_estimate`. On `402 insufficient_credits` (carries `needed`), STOP
   and tell the user to recharge. Never loop-retry a 402 — it will never
   succeed and only spins.

2. **Quote before you spend.** Big-ticket stages (portraits, storyboards,
   frames, videos, scene-images) are `quote_*` then `generate_*` — show the
   quote and get an explicit yes. For **video**, quote == actual charge.
   For **images**, the quote is a *range*, because models like gpt-image-2.5
   and FLUX.2 bill per reference image actually sent and the quote is computed
   before those are assembled: `estimated_points` is the **upper bound** (size
   the user's balance by this one and a run will never die half-way with a 402)
   and `typical_points` is what it usually costs. Give the user both — the upper
   bound alone reads as far more expensive than the job really is, and the
   typical figure alone under-funds the run. Fixed-price models (the Nano Banana
   family) return the two equal. **Storyboards** are a range for the same
   reason: the AI decides how many shots the script needs, so the shot count
   (`estimated_shots`) is an estimate. The storyboard quote also includes the
   work that runs **automatically** right after breaking (filling empty shot
   fields, one call per shot; a wardrobe timeline when the drama has wardrobe
   assets) — see `price_breakdown`; it is billed together with the breakdown,
   so quote the user the total. Other AI-generation steps (TTS, posters, sheets,
   style locks, MV story/script …) have no quote and bill by usage — still tell
   the user before running them. Never auto-approve large spends for the user.

3. **`retryable` decides retry-vs-change — never blind-retry.** On failure read
   the structured `fail_reason` / `retryable` (from `get_storyboards`) or the
   `message` / `error.type`. `retryable:false` (moderation, copyright, quota,
   overdue, `needs_content_fix`) → change the content or stop; retrying is useless.
   `retryable:true` (KYC-queuing, rate-limit, `transient`) → back off, then retry.
   `contract_rejected` is retryable **but is not a network blip**: it is a content
   or contract conflict that a re-roll clears about a third of the time. Retry once
   or twice, then read `fail_hint` and change the shot — do not keep re-rolling.

4. **Content must be compliant.** Do not generate copyrighted characters,
   trademarks, real-person likenesses, or sensitive content. On a moderation /
   copyright rejection, rewrite toward **generic, original** imagery — do not
   fight the gate by retrying the same prompt.

5. **Voice cloning requires consent.** Only clone a voice from a sample the
   user is authorized to use (their own voice, or a rights-holder's written
   consent). `clone_voice` is billed per voice (auto-refunded on failure).
   Never clone a public figure's or third party's voice without authorization.
   Cloning needs **no character and no drama** — `clone_voice` returns a
   `voice_id` (e.g. `lib:12`) you can immediately audition with
   `speak_with_voice` (any text → downloadable audio URL). Bind it to a
   character with `set_character_voice` only when you actually need it to
   dub a shot. Always pass that same `voice_id` — never a raw number from
   somewhere else.
   **In native-audio dramas (`use_clip_audio=true`, the default) binding the
   customer's own authorized voice is how you lock a character's voice**:
   videos generated *after* the binding hand that voice to the video vendor as
   a reference audio, so the character sounds the same in every shot (public
   library voices are TTS-only and are not sent). Trade-off: that character's
   shots stop using the portrait-video anchor, so identity rests on the
   portrait/sheet — have those ready first. Bind **before** `generate_videos`;
   for videos that already exist, use `repair_episode_dialogue`
   (`only_flagged=false`) rather than regenerating whole episodes.

   **No outside sample, but the film already has the voice?** Pick it from a
   shot: `set_voice_anchor_from_shot` (free) takes a shot where the character
   speaks alone, at length, without music, and locks that as the character's
   voice — no customer recording needed. It locks only videos generated
   *afterwards*, so the cheapest order is: generate one shot per speaking
   character with `quote_regenerate_shot_video` → `regenerate_shot_video`
   (`generate_videos` has no shot filter), pick the voice, then `generate_videos`
   the rest. `get_pipeline_status` →
   `native_voice_anchor` lists `unanchored_speakers` (not locked yet) and
   `stale_shots` (made before the lock — `regenerate_shot_video` them). Decide
   the voice reference early; picking it after the whole episode is rendered
   means redoing shots. The shot's line field may be empty — then the actual
   audio decides: a calibrated speech probe must hear a voice in the chosen
   window, and its transcript becomes the anchor text (`text_source:
   "transcript"`); no voice or no usable transcript is refused. Call it with
   `preview: true` first: you get `preview_url` and the anchor text without
   anything being written, then call again without `preview` (same
   `start_s` / `dur_s`) to lock it. Where the platform has sample hygiene
   enabled the response carries `hygiene`: pauses holding only ambient sound
   are cut out and the noise floor is measured before / after. `preview_url`
   is then the cleaned sample and `raw_preview_url` the original — have the
   customer compare both. `verdict: "fail"` means ambience or music sits under
   the voice itself (cutting pauses cannot fix it; cloning and video vendors
   would learn it as timbre), so the lock is refused: pick a cleaner shot or
   window, and pass `allow_issues: true` only after the customer has listened
   and insists.

   **No sample? Design one.** `design_voice` turns a one-sentence description
   (age, gender, timbre, pace, mood — say what you want, not what you don't)
   into a few candidate voices in 1-3 minutes, free. **Always make the
   customer pick one and `save_designed_voice` it before dubbing**: the same
   description gives a different person every time (measured: two lines from
   one description matched at 0.23 voice similarity), while a saved voice is
   cloned for every line (0.85-0.90). The narrator is a character too — this
   is how a drama stops sounding like a broadcast announcer. Saving is billed
   like `clone_voice`; the same candidate saved twice is charged once.
   For the narrator use `set_narrator_voice` (creates the narrator character if
   the cast has none); `get_narrator_voice` tells you whether the drama's
   narrator is the customer's own voice or a platform fallback — if it is a
   fallback, ask the customer whether to design one.

6. **Follow the pipeline order — do not skip.** `set_script` → `rewrite_script`
   → `extract_assets` → storyboards → portraits **+ sheets** → color script →
   scene images → frames → videos. Storyboards are a text-only step that needs
   no image, so build portraits / sheets / scene plates **after** them, once the
   cast is settled: prune **visual** characters that appear in no shot of **any
   episode** (and are not planned for a later one — characters are drama-wide,
   `delete_character` removes them from every episode; confirm with the
   customer, keep when in doubt) with `delete_character` before spending — the
   portrait step renders **every undeleted visual character** without an image,
   not just the ones bound to shots. Never prune voice-only roles (`char_type` `voiceover`: narrator, phone
   voice): they are skipped by the portrait step, have no shot binding by design,
   and the dubbing still needs them (motion templates must follow storyboards
   anyway).
   **The rewrite step is mandatory and server-enforced**: put your raw material
   (outline, synopsis, or even a finished script you wrote) into `set_script`,
   then run `rewrite_script` — the platform rewrite produces a shootable draft
   that stays self-consistent with the character profiles and storyboards built
   from it. Pasting your own script straight into `edit_rewritten_script` to
   skip the rewrite gets a 400 (no rewritten draft exists to edit), and
   `extract_assets` likewise requires the rewritten draft. While the drama's
   `auto_derive_assets` setting is on (the default), `extract_assets` also
   auto-generates a prop sheet for every described prop that has no image —
   billed per image with no separate quote — followed by an automatic prop
   shape analysis; tell the customer before extracting, and if they want to
   quote first, call `update_project_settings(auto_derive_assets=false)` and
   then `generate_prop_sheet` per prop. After the rewrite,
   make every change in the AI output's structured format: polish the draft with
   `edit_rewritten_script`, edit character profiles with `update_character`,
   edit shots with `update_shot` / `replace_shot_dialogue` — never rewrite the
   whole script out-of-band or duplicate its facts into settings fields. Always
   generate frames **before** videos; skipping frames degrades video into
   anchorless t2v — wasted money. Lock character portraits **and sheets** before
   video: a portrait is one image, but **character sheets (multi-view turnarounds)
   are the shot consistency anchor every frame references** — portraits alone
   leave characters drifting across angle / lighting / wardrobe.
   `generate_portraits_and_sheets` does both (portraits first, then sheets).
   **`generate_videos` has no per-shot parameter** — it renders every shot of
   the episode that still lacks a video, in one run. Track that run with
   `get_run_status` → `video_run` (shots with video / remaining; it survives a
   server restart and is resumed automatically where enabled — `status=interrupted`
   means re-quote and call `generate_videos` again, finished shots are skipped).
   To stop that run, call `cancel_videos` only when the customer asks: shots
   already sent to the vendor still finish and are still charged; the rest are
   not dispatched (re-quote later to continue).
   To stop a batch image job (frames, frame chain, portraits, sheets, scene
   images…), call `cancel_images` only when the customer asks: images already
   sent to the vendor still finish and are still charged; the rest are not sent.
   When a native-audio project
   needs one seed shot per speaking character before locking voices, render those
   seeds with the single-shot tools `quote_regenerate_shot_video` →
   `regenerate_shot_video` (they work on a shot that has no video yet), lock the
   voice with `set_voice_anchor_from_shot`, then `generate_videos` for the rest.
   **Frames take two passes.** `generate_frames` makes **first frames only** by
   default — never first + last in one call. Once the first frames have landed,
   **always call the free `tail_frame_plan`**: it names the shots that need their
   own **last frame** (terminal state ≠ opening state — a big camera move, an
   object being released, any state change; typically around a third of an
   episode). That verdict lives on the platform side and you cannot infer it from
   the storyboard text, so do not guess and do not skip the call — measured in
   production, 30 of 32 episodes driven through this API shipped **first frames
   only**, and 23 of them went all the way to finished video that way. Those shots
   reach the video model with a single anchor, leaving the ending to the model's
   own invention. `generate_frames`'s own response carries
   `shots_needing_last_frame` for the same reason: if it is not 0, fill those tail
   frames in (`generate_frames` with `frame_type=last_frame`, or
   `generate_shot_frame` for a single shot) before `review_frames`. That count only
   includes tail frames that actually reach the video model; shots listed under
   `last_frame_seam_anchor_only` (and marked `tail_delivered=false` in `tail_frame_plan`)
   never send their tail frame to video — they only help `chain_frames` as a seam anchor,
   so skip them unless that anchor is wanted. `generate_videos` needs at
   least one first frame in the episode.
   **A big camera move is the exception to "fill the tail frame to fix the ending".**
   The platform renders a big camera move from its first frame only (sending both
   frames makes the hard first→last interpolation warp), so a platform-generated tail
   frame for that shot never reaches the video and cannot stop it from drifting back to
   the opening composition. If the customer needs that ending pinned, there are two
   real options: make it a fixed-camera shot (`update_shot`: set `camera_movement` to
   "fixed" and remove push/pull/pan/tilt/track/crane/orbit/zoom wording from `action`
   and `video_prompt` as well — big camera moves are detected by keywords across those
   three fields, not by amplitude, so "slight pan" still counts), or have
   the customer supply their own ending image via `upload_shot_frame` with
   `frame_type=last_frame` — an uploaded last frame is exempt and is delivered.
   **If a tail frame is refused with `TERMINAL_DESC_GATE`** ("this shot is marked as a
   state change, but nothing says what it ends up looking like"), the fix is text, not a
   retry: write the ending state into that shot's `last_frame_prompt` via `update_shot`,
   then generate the tail frame again. Better still, do not hit the gate at all: call
   `get_storyboards` before generating tail frames — it flags every such shot in the
   episode at once (free) with `terminal_desc_missing: true`, so you can fill them all in
   first. (`get_shot_prompts` carries the same field per shot, but do not poll it across
   dozens of shots.) Retrying without filling it in cannot work — the prompt
   sent to the vendor has no terminal-state section at all, so the model paints the opening
   pose again and the terminal check rejects it, every time, and every attempt is billed.
   Measured in production: tail frames on shots with no terminal description succeed
   **9.4%** of the time versus **40.2%** with one. `generate_shot_frame` does accept
   `allow_missing_terminal: true` for the rare shot that genuinely should barely change,
   but reach for the text fix first.
   **If frames keep getting the head count or the subject wrong** (a hand / prop insert
   drawn or judged as a full person, an off-screen speaker counted as visible, precheck or
   frame review repeatedly complaining about how many people are in shot), the shot's
   composition contract is wrong. You cannot edit that contract directly (`get_shot_prompts`
   returns only its conclusion as `frame_contract`: `on_screen_count`, `subject_kind`, `stale`),
   and the completion passes only fill empty contracts, so editing text alone does not reach it.
   The platform tells you when an edit probably left it behind: after `update_shot` changes the
   shot type, bindings, voice-only marks, description, action or the first-frame prompt, the
   receipt carries `frame_contract_advisory`; `review_storyboards` reports `frame_contract_stale`
   (or `frame_contract_binding_conflict` when every bound character is voice-only but the
   contract still expects people), and frame quotes carry `frame_contract_advisory`. Treat any
   of these as the cue below. Read `action` with `get_shot_prompts` before rewriting it.
   Fix the shot with `update_shot` first (who is on screen; mark voice-only speakers with
   `character_presence: voice_only`; unbind people who should not appear), then call
   `rederive_shot_contract` (one metered text call — tell the customer). It returns only an
   `outcome`: `updated` means the new contract is live (regenerate that shot's frames, quote
   first); `unchanged` usually means the text still says the same thing; `rejected` /
   `no_candidate` keep the old contract — make the text more explicit and retry; `stale`
   means the shot was edited while it ran, so nothing was written — call it again. An
   `updated` result voids unconsumed frame / video quotes covering that shot (re-quote).
   **If an emotional shot comes out with a blank, neutral face**, set the expression
   explicitly: `update_shot` with `expression_hint` (one concrete sentence about the
   face, ≤120 characters, written as what the face *does* — not "don't smile"), then
   regenerate that shot's first frame (and its video). Without it the platform only
   infers an expression from emotion words in the dialogue / atmosphere, which most
   shots do not have — measured on 624 production shots with characters over 30 days,
   **96 rated emotion intensity ≥7 still got no expression at all**. The hint always
   overrides the inference in the **first-frame image** prompt and is read back by
   `get_shot_prompts`. Two enhancements — delivering it as its own block the identity
   locks do not discard, and sending it into the **video** prompt to hold the expression
   through the clip — are **rolled out per drama and not yet on everywhere** (elsewhere the
   video prompt does not carry it; the clip only inherits whatever face the first frame has),
   so on other dramas the face may still come out flat: regenerate one first frame and
   look before paying for more, and do not promise the customer it will take effect.
   **Then join the seams, before `review_frames`.** Each shot's first frame should pick
   up where the previous shot's last frame left off; otherwise the cut is a visible jump.
   The platform joins them automatically only when a batch runs from the website —
   frames generated through this API (`generate_frames` / `generate_shot_frame`) do not
   trigger it, so an API-driven episode has usually never been joined.
   `get_storyboards` reports every shot's `seam_state` (the seam between it and the shot
   before it): act on `unchained` (marked continuous and never joined — or a join the
   platform started whose regenerated first frame never landed: rejected, failed, or still
   generating — or whose checked first frame was regenerated afterwards) and `broken` (joined,
   but the platform's continuity check says it doesn't hold — `seam_failed_dims` names
   which of characters / wardrobe / props / lighting / scene broke — or the previous shot's
   last frame was regenerated after the join: `seam_audit_status: "stale"`, no dims, this
   shot still opens on the old last frame). Leave `intended`
   (hard cut, scene or time change, big shot-size jump, insert shot, customer upload) and
   `unknown` (never evaluated — not a defect) alone.
   Whole episode: `chain_frames` with `dry_run: true` first (free — no writes, no images)
   returns `planned_copy` / `planned_reframe` / `estimated_points`. *copy* makes the
   shot's first frame the previous shot's last frame (free, but the shot inherits the
   previous shot's framing); *reframe* regenerates the first frame anchored on that last
   frame (one image per seam, keeps the shot's own framing). Tell the customer, then run
   it without `dry_run`. Drama-wide switch: `update_project_settings` `frame_chain_mode`
   — `off` turns all cross-shot chaining off (the automatic join after frames settle,
   `chain_frames` and bookends; quotes stop counting them), `reframe` is the default,
   `strict` only copies across adjacent seams (bookends still regenerate and are
   still quoted — use `off` for no images at all). Switch back to `reframe`/`strict` before using `chain_frames`;
   changing the mode never regenerates existing frames. **Reframes render asynchronously** — the call returns as soon as
   they are dispatched. Before `review_frames`, watch `get_jobs` until those shots'
   `first_frame` jobs are no longer pending/processing (a failed one carries `error_msg`;
   re-join that seam with `chain_shot_from`), then re-check `seam_state` in
   `get_storyboards` — a replacement rejected at promotion leaves no job behind but keeps
   the seam `unchained`. While the old first frame is still in place, `get_storyboards`
   shows `frame_status: "ready"`, so it cannot tell you a reframe is still running.
   Reviewing early grades the old frames and the token goes stale when the new ones land.
   Seams that are already joined — the first frame *is* the
   previous last frame, or a reframe landed on the previous shot's **current** last
   frame — are left out of the plan, so running it again does not re-bill them; a seam
   reappears only when the previous shot's last frame was regenerated afterwards (then it
   really is broken). To fix individual seams: `chain_shot_from_prev` (free,
   same-framing continuation) or
   `quote_chain_shot_from` → `chain_shot_from` with `mode: "reframe"` (framing changes).
   A shot whose first frame the customer uploaded or locked is refused by all three
   (409 `reason: "user-locked-frame"`, nothing dispatched or billed, no quote issued):
   tell the customer; only after they explicitly agree to replace it pass `force: true`
   to both the quote and the call (it lifts the upload / lock protection).
   If the previous shot's video is already done and the customer does not want to touch
   this shot's first frame, `quote_align_prev_shot` → `align_prev_shot` regenerates the
   **previous** shot's video so it ends on this shot's opening frame (one video).
   Any shot whose first frame changes gets its video marked for regeneration.
   `review_frames` flags the two actionable states as `seam_unchained` / `seam_broken`
   (warnings — they do not block `generate_videos`, but this is the cheapest point to fix
   them: the video is generated from the first frame).
   `review_frames` / `generate_videos` may also return `unchained_seam_advisory`
   (`quote_videos`: an `advisories` entry with `code: "unchained_seams"`) — the seams the
   `chain_frames` plan would join but that are not joined yet, each with a `status`:
   `no_stamp` (never joined), `pending` (a join was dispatched but has not landed / no verdict
   yet), `stale_anchor` (the previous join's anchor is gone — the upstream last frame was
   regenerated after joining, so the seam must be re-joined), `join_failed` (the last joining
   regeneration was rejected / failed / superseded and never landed), `audit_failed` (it landed
   but the continuity audit judged it discontinuous — see `seam_failed_dims`),
   `first_frame_regenerated` (the next shot's first frame was regenerated after the join was
   reviewed, bypassing the joining path), `not_linked` (unchained per the planner, cause not
   evidenced). Re-join all of them per the plan. `video_locked` lists seams whose
   next shot already has a video: `chain_frames` leaves those alone, so fix them per shot
   (`chain_shot_from_prev` / `chain_shot_from`, then `regenerate_shot_video`, quote first).
   Advisory only — it never changes `review_token`, quotes or status codes.
   Joined seams can still jump when the same subject sits on opposite sides of the frame,
   moves in opposite directions, or the shot size leaps several steps. Optional, before videos:
   `audit_seam_directions` (`dry_run` first — quote, billed by text tokens; advisory,
   never blocks) compares each previous last frame with the next first frame; read the
   results with `get_seam_directions` (also summarised in `review_frames` as
   `seam_direction_advisory`) and let the customer pick which seams to fix.
   **Image model**: images use a drama-level model (default **ChatGPT Image 2.5
   Flare** = `gpt-image-2.5-flare`), set via `create_drama` /
   `update_project_settings` field `image_model` for one consistent look across
   the whole drama; `generate_frames` / `generate_shot_frame` may override per
   call. Options: `gpt-image-2.5-sunburst` (same price, sharper Chinese
   glyphs/detail), `gemini-3.1-flash-image` (Nano Banana 2), `gemini-3-pro-image`
   (Nano Banana Pro, finer, pricier), `gemini-3.1-flash-lite-image` (Lite, cheap),
   `doubao-seedream-5-0-260128` (Seedream 5.0). Note the 2.5 models bill by input
   volume (base 11 pts + 18 pts per reference image); the others are flat-rate.
   **Video engine**: videos use a drama-level engine, set via `create_drama` /
   `update_project_settings` field `video_engine`. Four options — surface the
   choice to the customer with the price gaps and let them decide:
   `seedance-2.5` (full capability: frame chain / scene groups / in-place
   edit / extend / reference anchors; 720p ≈ 212 pts/s); if `video_engine` is
   omitted the platform only applies a style-based fallback stamp — anime /
   stylized → `seedance-2.5`; realistic or unspecified → `seedance-2.5` while
   its realistic switch is open, otherwise `hailuo-3` — which does not check
   the menu's per-subject availability, so **pass the menu-selected
   `video_engine` explicitly**.
   **Which engine is available for which subject class changes at runtime** —
   always read `availability` from `get_production_menu`; an unavailable entry
   carries `customer_note` and `expected_until`, relay them to the customer as
   is. Never assume from this document that a given model is unavailable;
   `hailuo-3` (MiniMax H3; ≈1/3 cost at 70 pts/s for 720p; native dialogue &
   SFX baked in; up to 2K; ~6 min per shot; in-place edit — high fidelity —
   and episode extend supported, input video billed per second on top);
   `wan3.0` (WAN 3.0; ≈40% cost at 84 pts/s for 720p; native dialogue & SFX;
   up to 1080P; up to 30s per shot and bills from 2s — no 4s floor; ~2 min
   per shot; in-place edit — strong semantic, background may follow the
   instruction — and episode extend supported, input video billed per second;
   ⚠ realistic human faces at 720p+ may be rejected by vendor moderation, so
   prefer it for stylized/animated dramas, empty shots and product shots);
   `wan3.0-prime` (same capability as wan3.0, ~2× faster, 1.5× rate =
   126 pts/s at 720p). Keyframe groups and time-range edit are not available
   on hailuo-3 / wan3.0 / wan3.0-prime — `edit_video_shot` rejects
   `start_sec`/`end_sec` on them. `edit_video_shot` also takes a per-call
   `model` so one shot can be edited on a different engine than the drama's.
   **Negative phrasing backfires.** If the receipt carries
   `edit_instruction_negation_advisory`, the instruction contained phrases like
   "don't use X" / "不能采用X". Video models read nouns as positive cues, so the
   thing you forbade is often exactly what gets performed — the forbidden item is
   the most salient one in the model's prior. It is advisory only (the job was
   submitted), but on the next pass **replace the negation with a positive
   description** — state what the shot should do (the opening gesture, where the
   hands are, the beat timing). Measured: an instruction saying "do not use the
   reference image's raised-arm pose" produced exactly that raised arm at the
   opening, overriding the source video's motion.
   **How to choose (guide the customer proactively)**: ① realistic live-action
   dramas → `seedance-2.5` (best instruction-following and face detail), or
   `hailuo-3` to cut cost to ~1/3 (up to 2K, slower at ~6 min/shot) — only
   among the engines `get_production_menu` lists as available for
   `realistic_human`; ② stylized / animated /
   3D-cartoon dramas, empty shots and product shots → `wan3.0` (~40% cost,
   2s-minimum billing), or `wan3.0-prime` when delivery speed matters;
   ③ NEVER pick wan3.0/prime for realistic live-action — WAN's output
   moderation consistently rejects realistic human faces at 720p+ and retries
   don't help. **Resolution by engine** (`video_resolution`): drafts/iteration →
   480p on WAN dramas (cheapest) or 720p elsewhere; final delivery →
   seedance stays 720p (HD tiers off sale), hailuo-3 → 1080p (= 2K, 112 pts/s),
   WAN → 1080p (168 pts/s). hailuo-3 has no separate 480p tier (a 480p request
   still bills at 768P).
   **Model strengths & weaknesses — ask `get_capabilities_guide` with
   `section=model_guide`** before proposing a model: it carries measured data
   per image model and video engine, a step-by-step choice list and ready-made
   combos. The short version for images: `gpt-image-2.5-flare` has by far the
   best first-try rate (60% vs 5% for Nano Banana 2 in the same period) and much
   better hands / hand-held objects, so despite the higher unit price it costs
   roughly 1/3 as much per *usable* image; its weak spots are a ~3× higher vendor
   safety-refusal rate on violent scenes (the platform auto-retries once on
   `gemini-3.1-flash-image`) and occasional drift toward an anime look on
   photoreal dramas — redraw those single shots on `gemini-3.1-flash-image`.
   Use `gpt-image-2.5-sunburst` for shots with readable Chinese text, the 31-pt
   models (Lite / Seedream 5.0) only for drafts, and Nano Banana Pro for a few
   key images. Compare models by cost per usable image, never by unit price.
   **Set the drama engine before generating any video**:
   switching never re-renders existing shots, and mixing engines inside one
   drama risks style/identity drift.
   **Images are slow** (tens of seconds to minutes each; a whole episode can take
   10+ min): poll `get_storyboards` and read `frame_status` — `pending` = still
   generating (keep waiting, NEVER re-call generate_frames — that double-charges),
   `ready` = done, `failed` = the only case it was really not produced. Never treat a slow image as failed.
   When telling the customer, use the shot's `frame_status_label` (e.g. 未通过质检 /
   未出图) — never say "failed" from the enum; keep branching on `frame_status` /
   `fail_reason` / `retryable`.

   **Redraw on-platform, never off-platform.** When a shot's image is wrong,
   fix it with `quote_shot_frame` → `generate_shot_frame` (`frame_type`:
   `first_frame` / `last_frame` / `both`). That path carries the shot's character
   identity anchors, scene/prop references, style lock and frame audit, so the new
   image still matches the rest of the film. Do **not** render the image in another
   image tool and push it in with `upload_shot_frame` — that bypasses every anchor
   (faces, wardrobe and style drift) and makes you hostage to that tool's queue.
   `upload_shot_frame` is for art the customer already owns — the one exception is
   a **local touch-up of this shot's own platform candidate** (option 2 below).

   **Does this shot continue from the previous one?** For a first frame, the quote
   and the receipt carry `continuity`: `follows_previous_shot: true` means the
   previous shot's last frame will be pinned as reference #1, so its people, pose
   and camera position carry over (`note` says why). For a jump cut, a scene change
   or a detail close-up of only hands / an object, pass `continuity_mode:
   'independent'` on **both** `quote_shot_frame` and `generate_shot_frame`
   (`follow_previous` forces continuation even across a cut). The two calls must
   use the same value, otherwise 409 — re-quote.

   **Only a small part of the frame is wrong?** (a face, an open mouth, a fringe of
   halo pixels, a stray object) — use `quote_local_frame_edit` → `local_frame_edit`
   instead of redrawing the whole frame or fixing it in an outside tool. Box the area
   with normalized `regions` (≤ 40% of the frame) and say what it should become; the
   platform pastes only that area back onto the original, so everything outside the
   box stays pixel-identical. Face/mouth edits need `character_id`; the portrait is **not** sent
   (with it the model redraws the portrait instead of the frame), the instruction
   asks for the same person and the pasted-back face is compared with the original (and the portrait):
   a clear mismatch is rejected (`IDENTITY_MISMATCH`), an uncertain or unjudgeable one (side view,
   looking down, small face) comes back as `warn` for a human look — relay each candidate's `reason_text`
   to the customer as is, and still look at face edits yourself. Results are **candidates, not the new frame**: show `composited_url`
   from `get_local_frame_edit` to the customer, then `adopt_local_frame_edit` the one
   they pick. Each candidate is charged; candidates the platform rejects are **not
   refunded** — tell the customer that with the quote. Rolled out per drama and per `edit_kind`:
   a 403 `LOCAL_FRAME_EDIT_UNAVAILABLE` lists `open_kinds`; for any other kind fall
   back to `generate_shot_frame`.

   **When a shot frame fails, offer the customer three choices** (both
   `get_frame_candidates` and `get_frame_retry_diagnosis` return them as
   `recovery_options`, ordered free → free → paid; `needs_attention=false` means
   leave the customer alone):
   1. `adopt_rejected` — look through the rejected / unselected candidates for one
      the audit got wrong, then `adopt_frame_candidate` (free; customer must agree).
   2. `upload_fixed` — take one of this shot's platform candidates, fix small flaws
      locally (crop, colour, a stray object, slight distortion) and `upload_shot_frame`
      it (free; customer confirms the edited image). Never generate the frame from
      scratch in an outside tool — uploaded frames skip the identity / reference audit.
   3. `regenerate` — change the shot or references per the diagnosis, then
      `quote_shot_frame` → `generate_shot_frame` (paid; quote first, never re-roll
      the same inputs unchanged).

7. **Poll, don't block; don't hammer.** Long steps return immediately as
   `status:generating`. Poll `get_pipeline_status` / `get_jobs` /
   `get_storyboards` with a backoff (start ~5–10s, widen on no change). Stable
   counts = done. Do not tight-loop the API.

8. **Idempotency — don't double-charge.** A `quote_id` is one-time and expires
   in ~15 min; never reuse it or call `generate_*` twice for the same intent.
   Before regenerating an asset, read its current state first — don't re-pay for
   something already produced.
   **Edit first, then quote.** Any `update_shot` on a shot — successful *or
   rejected* — voids every outstanding quote covering that shot (and the
   episode-level frames/videos quotes); generating with it returns
   `409 QUOTE_INVALIDATED` with the reason. If an edit was rejected, fix it and
   read the shot back (`get_storyboards`) before quoting again — never push the
   old content through on an old quote.

9. **Stay in your tenant.** You only ever see your own resources. Someone
   else's id returns `404` by design (cross-tenant probes never leak
   existence). Do not guess ids.

10. **Be transparent; keep secrets safe.** Report the quote, the failure
    reason, and what was actually spent — never fabricate success. Keep the API
    key in an environment variable or secrets manager, never in code or logs.
    The 15-min token auto-re-exchanges; a leaked key is revoked in Settings.

11. **Review every layer before you spend on the next one — free, and five of
    them are enforced.** Never run the pipeline straight through from
    `rewrite_script` to `compose_episode`. A flaw in the rewritten draft gets
    copied into character profiles, then storyboards, then frames, then video —
    by the time you see it in the final cut, the whole episode has to be redone,
    and every redo is another real charge. Reviewing costs nothing.

    **Five hard gates** (the server returns `400` if you skip them; the assets
    and videos gates are rolled out per drama):

    | After you produce | Run | Before you call |
    |---|---|---|
    | the rewritten draft | `review_script` | `extract_assets`, `generate_storyboards` |
    | storyboards | `review_storyboards` | `generate_frames`, `generate_shot_frame` |
    | portraits, sheets, scene plates, prop sheets | `review_assets` | `generate_frames`, `generate_shot_frame` (pass its token as `asset_review_token`, alongside the storyboard `review_token`) |
    | shot frames | `review_frames` | `generate_videos`, `regenerate_shot_video` |
    | videos, voiceover, BGM | `review_videos` | `compose_episode` |

    **Your own QC, on top of the platform's.** The platform can tell whether an
    asset exists, is still generating, or was rejected; it cannot tell whether
    it *looks right*. Every `review_*` response carries `agent_qc`: a checklist
    for that layer and the materials to inspect (one `ref` each — script, every
    shot, every on-screen character's portrait and sheet, every scene plate and
    prop sheet, every frame, every video — with links). Open each one yourself
    (download and view images, sample at least the start, middle and end of each
    video, read text with the named tool), answer every checklist item
    (`ok` / `issue` / `na`, with a note for each issue), list every `ref` you
    inspected, and call `submit_qc_report`. The server only checks that the
    report is complete — every item answered, every material listed, no "pass"
    with issues in it — it does not judge your verdict. When
    `agent_qc.required` is true the `review_token` is unusable until the report
    is in, and a report with `verdict: "issues"` holds the gate exactly like a
    platform error (only the user's explicit OK + `acknowledge_review: true`
    lets it through). Relay your QC findings to the user verbatim. Listing a
    `ref` you never opened is signing off on the user's money.
    If a review (or `get_storyboards`) response is too large for your tool
    result limit, pass `materials_view: "summary"` (for `get_storyboards`:
    `view: "summary"`) first, then page with `materials_offset` /
    `materials_limit` (`offset` / `limit`). Re-calling is free; the token still
    covers every material, so `inspected` must list all refs across pages.

    **Check action and camera movement against the user's own script, not
    against the platform's description.** Shot materials carry `shot_spec`
    (shot type, `movement`, `action` with `action_in` / `action_out`, first and
    last frame prompts). At the storyboard layer compare every shot with the
    "picture" and "camera / movement" columns of the user's original
    (`get_script` → `original_content`, or the storyboard table they gave you)
    — `shot_action`, `camera_movement`. At the frame layer check that each first
    frame is the *start* of the action and camera move and each last frame its
    end (`frame_is_start_state`: a first frame that already shows the end state
    leaves the video with no action), and compare left/right position, facing
    and eyeline with the neighbouring shots (`screen_direction`). At the video
    layer sample the start, middle and end of every clip: the action is played
    out to the end, no extra limbs or objects appear, and the sound matches the
    script (`action_complete`). Say in each note what you compared against — a
    one-line summary is not a check.

    **The user's specific requirements are not covered by "the review passed".**
    When the user asks for something specific about a shot or the whole episode
    (identity, wardrobe, prop color, lip sync, visual artifacts…), register it in
    their own words with `add_acceptance_criteria`. `review_frames` /
    `review_videos` then append each item to `agent_qc.checklist` (ids start with
    `req:`) and return `acceptance_criteria`; answer every one of them in
    `submit_qc_report` after checking it yourself. Each item keeps three separate
    states — `auto_review` (the platform's own checks; `not_covered` means it has
    no check for that category, `no_related_finding` does not mean "met"),
    `agent_qc` (your answer, per layer) and `client` (the user's own word,
    recorded with `confirm_acceptance_criterion` and
    `confirm_client_statement: true` only after they say so). Read them back with
    `get_acceptance_criteria` before delivery. Registering or editing an item
    invalidates that layer's `review_token` — re-review.

    **Edited a shot or two? Re-review incrementally, not the whole episode.**
    The single-shot tools (`generate_shot_frame`, `regenerate_shot_video`) only
    check the target shot and its two neighbours, so edits elsewhere do not
    invalidate the token for them. When they do get rejected (the shot, a
    neighbour or a shared asset changed), call the same `review_storyboards` /
    `review_frames` / `review_assets` with `base_review_token` set to the
    previous token of that layer (its QC report must already be in with
    `verdict: "pass"`). Only the changed shots and their neighbours are listed
    in `agent_qc.materials` and `findings` (`incremental.applied: true`), and
    your report only has to cover those. If shared assets changed or the base
    is not eligible, the server falls back to a full review and says why in
    `incremental.reason`.

    **Script QC is an assessment with suggestions the user decides on.** At the
    script layer the materials include the user's own draft (`script:original`)
    as well as the rewrite (`script`). Assess the user's draft itself first —
    clarity of the main line, character motivation, conflict and reversals,
    pacing, plot holes, whether it can actually be shot — then check the
    rewrite. Every problem goes into `submit_qc_report.suggestions` with a
    `problem` and a concrete `proposal` (plus `before` / `after` when the fix is
    a text change); this is required at the script layer whenever you report
    issues (`agent_qc.suggestions_required`). The response numbers them
    (`s1`, `s2`, …). Present the assessment and each suggestion to the user and
    let them choose: adopt some, apply all directly, or change nothing and move
    on (`acknowledge_review: true` if the verdict was `issues`). Never choose
    for them and never edit without asking. Edits change the script, so run
    `review_script` and QC again afterwards.

    At the asset layer, besides "is it the same person", check the character
    sheet itself (all angles present, consistent proportions and outfit, sound
    anatomy, single figure, no text) and whether each prop and scene plate makes
    sense in the story — the materials carry `used_in_shots`; read those shots
    (`get_storyboards`) and the era contract (`get_era_contract`).

    The per-shot tools are gated too (since 2026-10-14). A whole episode driven
    shot by shot through `generate_shot_frame` / `regenerate_shot_video` used to
    touch none of the gates; now each takes the same `review_token` as its batch
    counterpart. A finished frame does **not** invalidate the storyboard token
    (that fingerprint covers storyboard content only — prompts, dialogue, shot
    size, bindings; not generated images). Only editing storyboards
    (`update_shot`, imports, adding/removing shots, character bindings) requires
    a fresh `review_storyboards`. A finished frame does change the *frames*
    fingerprint, so run `review_frames` again before the next
    `regenerate_shot_video`.

    Each review returns `{ pass, error_count, warning_count, findings[],
    review_token }`. Every finding carries `code` (problem type), `shots`
    (which shot numbers), and `action` (which tool fixes it) — relay them to the
    user verbatim, fix per `action`, then re-review. Pass the `review_token` to
    the downstream `generate_*` call. If the artifact changes after the review,
    the token expires by design — just re-review (still free). When a review has
    errors the gate holds; only pass `acknowledge_review: true` when the user
    knows what's wrong and explicitly chooses to proceed anyway. Never make that
    call for them.

    **Soft checkpoints** (not enforced, also free, still expected): `run_precheck`
    before any image or video generation (it catches shots the vendor will
    reject — pure wasted spend otherwise). **Running a whole drama? Start with
    `run_drama_precheck`** — one read-only call returns every episode's issue
    counts plus an `attention` list of the episodes to fix first, instead of
    calling `run_precheck` dozens of times and tallying it yourself. Triage on
    that, then drop to `run_precheck` per episode for the itemised detail. Note
    its `not_covered`: the drama-level roll-up skips the one image-inspecting
    lint (25s wall clock per episode), so **"zero issues" there means "nothing
    found in what was scanned", not "everything was checked"**. **When it flags contradictory
    instructions, don't patch them blind with `update_shot`.** Call
    `plan_precheck_fix` to have the platform work out what to change, walk the
    proposals through with the user shot by shot, and apply the ones they accept
    with `apply_precheck_fix`. That path keeps the optimistic lock and the
    pre-write re-checks; editing by hand skips both. The platform deliberately
    offers no one-click auto-fix — these heuristics carry false positives, and a
    silent rewrite would damage shots that were already correct. **A proposal
    carrying `requires_customer_consent: true`** (today: `forbidden_lighting_move`,
    which moves a lighting clause containing a restricted term into the
    `lighting` field) **must be confirmed by the customer in every execution
    mode, managed mode included** — show the old and new value per field and
    pass it to `apply_precheck_fix` only after they agree. Categories the
    platform will *not* touch come back under `blocked`; those are the ones that
    genuinely need a human. Issues that come back under `manual` (today:
    `tight_multi_person` — a close-up whose framing contract wants two or more
    people, which the shot-size gate keeps rejecting as too wide) carry three
    fix options instead of a proposal: widen to medium, `split_shot` into a
    shot/reverse-shot pair, or keep the close-up with the secondary person only
    partly visible or off-screen and then `rederive_shot_contract` so the
    contract asks for one person. Let the user pick; never send them to
    `apply_precheck_fix`. `get_health_report` after
    storyboards; `get_characters` after portraits to confirm every on-screen
    character has an image and a sheet; `get_storyboards` after frames and after
    videos to read `frame_status` / `video_status` / `fail_reason` / `fail_hint`
    and fix failed shots before moving on. `video_status=ready` means generation
    finished, not visual acceptance. Read `video_quality_issues`: `terminal_cut`
    with `suspected` blocks automatic tail promotion and chaining for that result;
    `unavailable` means the check failed, not that a defect was confirmed. A missing
    issue does not prove a scan happened. `scan_intra_shot_cuts` also reports
    `shots_with_terminal_cuts` and `detail.terminal_cut`, including individual
    clips split from a group. Review the footage before any paid regeneration.
    Use `get_pipeline_status` before the
    final cut to confirm no shot is missing. `review_all` gives a whole-episode
    checkup at any time (it issues no token — the gates want a review of the
    *current* artifact).

## Script fidelity — auto two-pass rewriting

`rewrite_script` routes automatically based on what the user put into
`set_script`:

- **Source is already a screenplay** (scene headers / dialogue-line structure):
  the platform runs a two-pass fidelity rewrite. The user's dialogue is
  byte-locked by machine gates (a missing line is rejected and redone
  internally — you never need to babysit this), and the AI adds **no** hooks,
  twists, or emotional beats of its own. Dramaturgy gaps it detects come back
  in `get_script` → `dramaturgy_suggestions`; relay them to the user and let
  the user decide. Ignoring them blocks nothing.
- **Source is a novel or outline**: the creative single-pass rewrite runs as
  before (the AI builds hooks and emotional beats).

Overrides via `update_project_settings`: `rewrite_pipeline`
(`auto` default / `two_pass` force fidelity / `single_forced` force creative)
and `fidelity_enforce: 1` (hard-reject any rewrite that drops a dialogue line,
a cast member, or an action beat).

When the user complains "the AI rewrote my script off course": ① confirm the
full original went into `set_script`; ② set `rewrite_pipeline: "two_pass"` and
rerun `rewrite_script`; ③ once the user approves a character's look, lock it
with `update_character` `profile_locked: 1` so later extractions can't
overwrite appearance (appearance anchors the portrait and face lock — an
overwrite means face drift across the whole drama).

## Rewriting on another AI platform — the format contract

Some users want to control how much the script changes themselves, or come
back saying a third-party model judged our rewrite "too far from the
original." The answer is not to argue about rewrite quality — it is to hand
them the format contract so **they** do the rewriting wherever they like, and
our pipeline only has to accept it.

First ask which of the two exits they want — it decides whether the external
model must produce the production annotations:

- **Exit A · adopt directly.** The external model produces the full draft
  *including* production annotations (`[角色档案]`, `[外貌]`, `[道具]`,
  `[SFX]/[BGM]/[VFX]`, the scene header's 4th lighting segment). Format check
  passes → `adopt_external_script` stores it as the shooting script. Our AI
  never touches it: instant, free, and what the user wrote stays byte-for-byte.
- **Exit B · send through AI rewrite.** The external model produces the story
  layer only (**no annotations at all**). `set_script` puts it in the source
  slot, `rewrite_script` runs the two-pass fidelity rewrite and adds the
  annotations. Note that on this path any annotation the user wrote is
  **stripped by G1 and rewritten** — so on Exit B, tell the external model not
  to write them.

Then, all free:

1. `get_script_format_spec` → returns `markdown` (the full contract),
   `external_prompt` (a ready-to-forward task prompt), `skeleton` (a template
   with 〈…〉 placeholders) and `filled_example` (a worked example). **Send the
   worked example along with the prompt** — format accuracy comes from a
   complete sample to imitate, not from rules prose. The prompt already carries
   the fidelity requirements: keep every line of dialogue verbatim, keep every
   character, keep every action beat, invent nothing.
2. `check_script_format` on what comes back → a per-issue list.
   `errors` are what the platform rejects unconditionally (empty / too short /
   no scene headers / camera-movement words / end-card markers) and must be
   cleared. `warnings` are advisory by default; the ones flagged
   `strictOnly` become rejections once the project turns on strict mode.
   Send the `message` list straight back to the external model and ask it to
   fix **only** those points, copying everything else verbatim. Re-check.
3. Take the exit the user picked. **Exit A**: `adopt_external_script`
   (the server re-runs the gate; `errors` non-empty → 400, so a draft that
   fails the check cannot slip through). **Exit B**: `set_script` with the
   cleaned draft, then `rewrite_script` as usual — because the source is now
   screenplay-shaped, the fidelity route takes over automatically.

Do **not** push an externally written draft into `edit_rewritten_script` — that
endpoint rejects (400) an episode that has never been rewritten, by design.
And do not skip step 2: a draft that fails the format gates is rejected at
`save_script` anyway, wasting a full rewrite cycle.

Two things about the checker worth knowing:

- It checks **format only**. Whether the dialogue survived line-for-line is
  judged against the original at rewrite time — the checker has no source-side
  input. On Exit A there is no such comparison at all, so fidelity there is
  whatever the external model delivered.
- Scene length is measured on the **story layer**: `[角色档案]` / `[外貌]` /
  `[道具]` / `[SFX]` lines do not count toward the 120-character budget. Never
  tell a user to delete annotations to get a scene under the limit.

## After the first rewrite — 点改优先 (point-edit, don't re-run)

**`rewrite_script` is "start over from the source", not "give me another
revision."** Once a draft exists, re-running it overwrites the current draft
together with every fix already made — and the new version does **not**
inherit what the previous one got right. Measured across three production
runs of the same episode: a long VO block correctly split in v2 was merged
back in v3, and era-correct wardrobe in v2 drifted a decade in v3. The
kickoff response says so explicitly via `overwrites_existing_script: true`.

So after the first successful rewrite, **every** change goes through
`edit_rewritten_script` — free, seconds, deterministic:

1. `get_script` → take the **full** `rewritten_script`.
2. Change **only the scenes that need changing** — split an over-long scene,
   fix a line, drop a `motif` that has no matching visual, add a missing
   `[SFX]`, move a hand-held object out of the wardrobe segment into the
   scene's `[道具]` line. Every other scene is copied back **verbatim**,
   punctuation included.
3. Submit the **whole** script to `edit_rewritten_script` (it is a full-text
   write, so untouched parts must come back unchanged — never send a fragment,
   and never let the model "tidy up" scenes it wasn't asked to touch).

Re-run `rewrite_script` only when the user genuinely wants a different take on
the whole episode. If a re-run (or an edit) went wrong,
`get_script` with `include_previous: true` returns the previous draft snapshot.

Point-editable by definition — anything the platform can already name: scene
length, cross-shot dialogue splits, wrong time-of-day or era, orphan motifs,
props in the wardrobe segment, missing `[SFX]`/`[BGM]`, group-shot head counts.
Storyboard-level issues do **not** need a script edit at all: use
`update_shot` / `replace_shot_dialogue`.

To audit a generated storyboard against the script (lines dropped? who says
what? which shots are key moments? where is the emotional valley?),
`get_storyboards` returns, per shot, `dialogue` (verbatim), `dialogue_lines`
(`{speaker, text}` per line — parsed by the same parser subtitles and voice-over
use, so the speaker you see is the one that will be voiced), `is_key_moment` and
`emotion_intensity`. One call covers the whole episode; the prompt bodies stay
per shot via `get_shot_prompts`, which is also where you read back `shot_type`,
`angle`, `camera_movement` and `continuity_intent` after changing them with
`update_shot`.

When the frame or the motion is off in a way the business text cannot express,
edit the shot's prompt bodies directly: `get_shot_prompts` reads the current
`image_prompt` / `video_prompt` for one shot, `update_shot` writes them back.
Keep the `@char:N` / `@scene:M` markers the response lists under `asset_tokens`
as they are — but know what they do. They are a supplementary reference channel
for frame rendering only. Which characters' portraits and which scene plate are
injected is decided by the shot's bindings, `character_ids` and `scene_id`, which
`get_storyboards` returns per shot (with `character_bindings`, `prop_ids`,
`active_wardrobe_id`). Dropping a marker does not take a bound character out of
the frame; writing a marker for an unbound character pulls that character's image
in; a `#variant` marker is the only source of that variant image. To take someone
out of a shot, change `character_ids` (it is a full overwrite — read the current
list first). If they only speak off-screen, keep them bound and mark them
`voice_only` through `update_shot`'s `character_presence`. Prop images work the
same way: they follow the shot's `prop_ids`. A prop that the storyboard import
missed is fixed with `update_shot`'s `prop_ids` (also a full overwrite — read the
current list, add to it, send the whole list back), not by re-importing the
episode, which would discard the autofilled fields. The prompt body
is only the part you write: the platform still layers identity anchors and
consistency constraints on top at generation time. Editing a prompt does not
re-generate anything — regenerate the shot afterwards.

The same applies one layer up, to the **scene plate** (the empty backdrop every
shot in that scene anchors on): `get_scene_prompt` reads one scene's prompt body,
`update_scene` writes it back as `image_prompt`, and `regenerate_scene_image`
re-renders that one scene — overwriting whatever plate it had, including an
uploaded one. Write the plate body as an environment with no people in it;
characters enter at the shot-frame layer. Shot frames already rendered are not
re-rendered with it: they still carry the old plate as their background anchor.

## Failure playbook

Failures surface as a human-readable `message` (MCP throws `Error(message)`;
REST returns `{ code, message }`, or on `/v1/ai/*`:
`{ error: { message, type, needed?, retryable? } }`). Per-shot, `get_storyboards`
gives structured `frame_status` / `video_status` / `fail_reason` / `retryable` /
`fail_hint`, plus `frame_status_label` (both full and `view=summary`): the
customer-facing wording for a frame that is not ready — 未通过质检 (failed QC) /
未通过内容审核 (failed content review) / 随批结束 (ended with its batch) / 未出图
(not produced) / 人脸授权中 (face authorization pending). Relay frame status to the
customer with it, never "failed"; branch on the enums. A status of `not_required` marks a narration/end-card shot: its frame
and video are rendered by the final-cut layer — count it as done, never retry it.
Map the reason to an action:

| fail_reason | retryable | What it means | Do |
|---|---|---|---|
| `sensitive` | false | Frame hit content moderation | Change the picture / swap reference, regenerate |
| `text_sensitive` | false | The **prompt text** was flagged (no charge) | Reword the prompt (not the image), retry |
| `copyright` | false | Copyright / trademark / real-person likeness | Switch to generic original imagery |
| `face_mismatch` | false | Portrait ≠ the authorized person | Swap the portrait / confirm same person |
| `account_overdue` | false | Upstream vendor account overdue (platform-level) | Not self-healable — tell the user; do **not** touch the prompt |
| `model_unavailable` | false | The chosen image/video model's vendor is paused or temporarily unavailable. `fail_hint` lists the models that are available right now. Whether anything was charged is stated only in the error text — do not promise the user a refund | Ask the user, then switch: `update_project_settings` (`video_engine` / `image_model`) for the whole drama, or `regenerate_shot_video` `model` / `generate_shot_frame` `image_model` for one shot. Retrying unchanged fails again |
| `quota_full` | false | Platform vendor-asset quota exhausted | Retry won't help — contact ops |
| `insufficient_credits` | false | Balance too low for this call | Stop, prompt to recharge (402) |
| `authorizing` | true | Face frame queuing for KYC (not a rejection) | Wait ~1 min, retry |
| `transient` | true | BestOfN / quality-gate / rate-limit / network, or the audit itself failed to run | Back off, retry |
| `contract_rejected` | true | A **content/contract** rejection (era, composition, shot size, head-count, readable text…) — **not** a network blip. Measured: a blind re-roll clears it about a third of the time | Retry once or twice; if the same reason keeps coming back, read `fail_hint` and change the shot (see *What you can actually change* below) instead of re-rolling |
| `needs_content_fix` | false | A content/contract conflict that a re-roll almost never clears (measured ≤10%) — most often the character's wardrobe/accessory record conflicting with the approved portrait | Change the shot description / character record **first**, then regenerate. A blind retry is a full-price repeat |
| `diagnosis_required` | false | Repeated same-input same-reason failures, or an existing candidate awaits a verdict | Call `get_frame_retry_diagnosis` with the image task ID. Reaudit the existing candidate for audit errors; review evidence for unknown reasons. Do not submit an unchanged paid retry or rewrite the script without authorization. |
| `repeat_rejected` | false | Same shot rejected for the same reason until the circuit breaker tripped (auto-clears after 24 h) | Change the prompt / references / shot design **first** (see *What you can actually change* below); a blind retry is a full-price repeat of the same rejection |
| `pair_collateral` | true | The **other** frame of this shot failed its audit; this frame was never judged bad — it was only closed out with the batch | Do **not** edit this frame. If the shot carries `reopen_pair_id`, pass it to `generate_shot_frame` to redo only the faulty side; otherwise regenerate the shot |
| `unknown` | false | Unclassified | Read `fail_hint`; don't auto-retry |

A shot may also carry `degraded_frames: [{ frame_type, reason, reason_label, since,
hint }]`. That frame was **released by the system after the same gate rejected it
repeatedly** (the verdict is recorded, not enforced) — the URL looks like any clean
frame, but it needs a human look. If it is not acceptable, fix the input the
`hint` names and regenerate that frame with `generate_shot_frame`.

### What you can actually change when a shot keeps getting rejected

**There is no tool that edits `frame_visual_contract`, and there is not meant to
be.** It is an internal per-frame contract (subject mode, visible head-count,
framing) derived by the platform; it drives a dozen downstream judgements, so the
facade deliberately strips it from every write path. Do not go looking for it,
and do not tell the customer to "fix the contract" — they cannot, and neither can
you. What you *can* change, in the order worth trying:

1. **`update_shot`** — `shot_type`, `description`, `action`, and the two prompt
   bodies. This is usually the real fix: a shot whose `image_prompt` describes a
   head-and-shoulders portrait but whose `shot_type` says 特写 will keep failing
   the shot-size gate until one of the two is corrected to match the other.
2. **`character_ids`** on that shot — binding is *narrative* attribution, but an
   over-bound shot inflates what the frame audit expects to see.
3. **References** — `set_character_portrait` / wardrobe records, when the
   rejection is identity- or costume-shaped.
4. **`run_precheck` — and run it *after* the failures too, not only before.**
   Its description sells it as a pre-flight check, but it is just as useful once
   a shot is already stuck: it reports the repeat-rejection circuit breaker and
   contract self-inconsistency for shots that have been failing. Then
   `plan_precheck_fix` → show the customer → `apply_precheck_fix`.

Two contract conflicts the platform now resolves **by itself** (v0.9.1868), so
they are never something to act on: a part/prop/environment shot that also
declares visible people, and a tight-framing shot that declares more people than
the frame can hold. Both are silently normalised at read time.

If a shot still will not come out, say so plainly and leave it — **do not send
the customer to an outside image tool.** Frames made elsewhere bypass the
identity anchor, reference assembly, best-of-N and frame audit, so faces,
wardrobe and art style drift; the customer will read that drift as *the
platform's* quality. `upload_shot_frame` exists for genuinely external artwork
and for local touch-ups of this shot's own platform candidate (`recovery_options`
choice 2), not as an escape hatch from a rejection loop. Before giving up, walk the
customer through the three `recovery_options`.

Three action classes, one decision: **moderation / identity / copyright → change
content**; **overdue / token → not self-healable (tell user / wait)**; **network
/ timeout / transient → retry**. Failed spends are auto-refunded (pre-hold →
refund on failure); you never compensate manually.

## Quality-complaint triage (the cut looks/sounds wrong)

The table above is for **generation failures**. A different class of report is
"the video generated fine, but the cut is wrong." These never surface as a
`fail_reason` — nothing failed. Diagnose by symptom:

### "成片里有两层字幕" / extra text burned into the picture

On native-audio projects (the clip carries the voices) the video vendor sometimes
ignores the "no subtitles" constraint and burns the spoken line into the picture —
small, usually in the lower half, and **only for the second or two while that line
is spoken**, so spot-checking a frame or two easily misses it. The platform then
renders its own subtitles on top, and the viewer sees the line twice.

Run **`scan_burned_subtitles`** before the final compose (or as soon as someone
reports doubled text). It samples 12 frames per shot and makes one small vision
call per shot (billed by usage). `matches_dialogue: true` means the text it read
*is* that shot's line — treat that as confirmed. Text that physically exists in
the scene (signs, book pages, screens) is not reported. Re-composing cannot remove
burned-in text; `regenerate_shot_video` the flagged shots. After a non-dry-run scan,
`compose_episode` lists them as advisory `vendor_burned_text`.

### "同一个角色前后换了衣服" / a character's outfit changes between shots

The image model sometimes draws a character's clothing differently from the
reference — most often a small figure in a wide shot — even when the reference
images, the shot text and the wardrobe lock were all correct. Run
**`scan_wardrobe_consistency`** (one vision call per shot, billed by usage): it
compares each shot's opening frame and a mid-clip frame with every bound
character's sheet (or portrait) and reports concrete `differences`. Overall
night/lamp color cast is not a mismatch. Re-composing cannot fix it: regenerate
the shot's frame (`generate_shot_frame`), then `regenerate_shot_video`.

### "同一个角色前后嗓音不一样" / a character's voice drifts between shots

On native-audio projects the voice comes from the video vendor, anchored by the
character's bound voice sample. Two different things look the same to the ear:
a shot generated **before** the voice was bound (it never had an anchor), and a
shot whose voice drifted despite the anchor. Check them in this order:

1. `get_pipeline_status` → `native_voice_anchor.stale_shots` lists shots whose
   final clip was generated without the speaker's current voice anchor
   (`not_attached` / `anchor_changed`). Regenerate those — no scan needed.
2. For the rest, `scan_voice_consistency` (free, runs in the background ~10 min
   per episode) then `get_voice_consistency`: `summary.voice_mismatch` are shots
   whose voice does not sound like the character's anchor. `uncertain` means the
   spoken part was too short to judge — not a defect.
3. **If regenerating would lose the first/last frames** (the vendor cannot take
   first/last frames and a reference voice in the same request, so frame-locked
   shots are voiced freely), unify the voice after the fact instead:
   `quote_voice_unify` → tell the customer `estimated_points` and `typical_points`
   → `unify_voices(quote_id)` → `get_voice_unify_status`. It converts only the
   drifted speaker's lines into the anchor's timbre (per-line duration change
   ≤0.05 s, so lip-sync and picture stay), skips shots that already carry the
   current anchor and match it, and keeps the original audio when QC fails.
   `preview_voice_unify` lets the customer listen to one shot first (free).
   Choose the target voice with `set_voice_unify_target` (the shot whose voice
   is right) rather than an IP voice anchor: the target is read only by voice
   unification, so generation keeps locking first/last frames.
   Recompose with `compose_episode` for `applied` shots to reach the final cut —
   not `rerender_episode`: it may reuse the old timeline (old audio), and even
   when it picks up the new audio the shot's subtitles fall back to a
   character-count estimate. `compose_episode` re-aligns subtitles to the new voice.

### "话没说完就切" / a line gets cut off mid-word

**By far the most common cause is #2 — the vendor's clip never said the whole
line.** Measured across the whole platform (2026-09-01, 282 audited shots with
dialogue): 28% have a real defect, and *half of those shots were long enough for
the line*. So do not start by lengthening shots.

Run **`scan_dialogue_coverage`** (free) first — it tells you which of the causes
below you actually have, per shot. `compose_episode` also reports the affected
shots as advisory `dialogue_truncated`. Both read the same measurement: a
word-level comparison of what the clip's audio says against the shot's line.
Note `never_audited` in the report — those shots have never been measured, which
is not the same as passing; `rescan: true` measures them (costs ASR time).

The report judges **what the final cut actually plays**, not just the source clip:
each shot carries `timeline_window_s` and `speech_span_s`, and a shot whose source
says the full line but whose in/out points (or MV-locked duration) cut it off is
reported as `truncated` with `window_truncated: true` and `suggestions` (move the
out point with `trim_shot`, move the in point, lengthen the shot, or — when the
source itself ends mid-line — regenerate at the suggested length / split). Those
need no regeneration. `narration_overflow` lists shots whose narration was longer
than the video so its tail got cut. When you preview or self-check audio, use
`effective_video_url` from `get_storyboards` — after `revoice_narration` (or voice
unification / dialogue replacement) `video_url` still holds the old audio.

**Two ways to fix, and the cheap one is not the obvious one.**
`repair_episode_dialogue` re-voices the line with the character's cloned voice
and mutes the original audio — **without regenerating the video**. It bills at
the TTS rate (per 1k characters) instead of the video rate (720p ≈ 212 pts/sec),
which is orders of magnitude cheaper, and it fixes causes 2 and 3 below. Its one
cost is lip sync: the picture was acted to the original audio. On shots where
the mouth isn't readable (back turned, wide, off-screen) that is invisible; on
sustained close-ups, regenerate instead. Reach for `regenerate_shot_video` when
the shot is a close-up, or when the picture itself is also wrong.
`repair_episode_dialogue` runs in the background — poll it with
`get_dialogue_repair_status`. If the status carries `aborted`, the batch stopped
early on an account-level failure (`credits` = out of points; `account_overdue` =
the platform's upstream vendor account, not yours; `model_unavailable` = the chosen
video model's vendor is paused or temporarily unavailable) and the `remaining` shots
never ran. Resubmitting unchanged will fail the same way — top up for `credits`; for
`account_overdue`, tell the user and retry later instead of looping; for
`model_unavailable`, the error lists the models available right now — ask the user,
switch the model, then resubmit. Full-episode video runs (`generate_videos`) stop at
the first shot for the same reason, so only that one shot shows the failure.
Every replaced shot is re-checked before it is written back (same test as
`scan_dialogue_coverage`): if the new audio is still cut off, repeats or adds
words, or isn't the line, the product is **not** written back and the charge is
refunded. Those shots show up as `verify_rejected` in the status (or as an
error from `replace_shot_dialogue`) — re-voicing can't fix them; regenerate the
shot instead.
Either way, `compose_episode` afterwards — the final cut still holds the old audio until you do.
Use `compose_episode`, not `rerender_episode`: re-voicing clears the shot's word timings,
and `rerender_episode` may reuse the old timeline (old audio) and never re-aligns
subtitles, so they fall back to a character-count estimate that drifts from the new
voice. The same holds after `revoice_narration`, `unify_voices` and `restore_original_audio`
(which removes any of these replacements and puts the vendor's original audio back, free).

**Narration / voice-over is a separate track — use `revoice_narration`, not
`replace_shot_dialogue`.** On clip-audio projects the narration is mixed into the
shot's video when it is generated, so `replace_shot_dialogue` refuses
narration-only shots ("no on-screen line to replace"). To change the narrator's
voice, set it first (`set_narrator_voice`, after `design_voice` /
`clone_voice` if needed), or edit the narration line with `update_shot`, then call
`revoice_narration`: it keeps the picture and on-screen lines, silences only the
narration spans, re-synthesises them in the current voice, mixes them back and
re-checks — no video regeneration. Shots that mix on-screen lines and narration
work only when the clause count matches the speech spans heard in the clip;
otherwise it refuses rather than guess (a wrong guess would silence an actor).
If the vendor *spoke on its own* in a shot with no lines at all, use
`replace_shot_dialogue` with `mute_only: true` (free; on clip-audio projects it
silences any narration in that shot too).

**Adding voice-over that the clip never had — documentary / promo commentary,
narration over scenery or empty shots — use `set_shot_voiceover`, not
`revoice_narration` and not `dialogue`.** `revoice_narration` can only replace
speech already present in the clip (a silent clip yields zero words and fails),
and writing a narration line into `dialogue` on a clip-audio shot marks the video
as needing regeneration. `set_shot_voiceover` attaches a TTS narration segment to
any shot at a time offset (`start_ms`), is free to write, never touches the video,
and is synthesised, mixed (ducked under by the music, pre-mixed into native-audio
clips without lowering other shots) and subtitled at the next `compose_episode`.
One segment per shot, up to 200 characters; split long commentary across
neighbouring shots and check `fits_in_shot` in the reply. Without `voice_id` it
uses the project's narrator voice (`get_narrator_voice` / `set_narrator_voice`).
`voice_id` accepts vendor preset voice ids only: to narrate with a library or
cloned voice (`lib:N`), make it the narrator with `set_narrator_voice` first and
omit `voice_id` — passing `lib:N` is rejected.
Read the current value with `get_shot_voiceover`; pass `text: null` to remove it.

Four distinct causes; they need **opposite** fixes, so identify the family first.

1. **The line moved after the video was made.** If you edited `dialogue` on a
   shot whose video already existed, the video still speaks the *old* line —
   for native-audio engines the voice is baked into the picture. Symptom that
   gives it away: the line seems to have "jumped to a different shot."
   `compose_episode` reports these as advisory `stale_video_after_edit`.
   **Fix:** `regenerate_shot_video` those shots, then compose. Never just
   re-compose — no amount of re-cutting can change what the video says.
2. **The vendor stopped partway through the line** (family `truncated` — the
   audio *is* the line, just not all of it). **Fix:** `regenerate_shot_video`;
   vendors are non-deterministic about how much they say, so a re-roll often
   lands the full line. Lengthening (`update_shot.duration`) is a second resort,
   not the first move: the platform already raises a shot's duration to fit its
   line whenever the shot is saved, so "too short for the line" is rarely what
   actually happened.
3. **The vendor said something other than the line** (family `off_script` — most
   of the audio does not match the script at all: invented lines, repeats of the
   previous shot, or just room tone). Lengthening does nothing here. **Fix:**
   `regenerate_shot_video`; if the same drama keeps producing this, switch
   engine. Measured rate of shots whose line was not delivered in full:
   `seedance-2.5` **23%** (294 shots) · `hailuo-3` **50%** (26 shots, all
   generated after the Aug-30 native-audio fix, so this is the engine itself).
   `wan3.0` is **not measured**: its 26 sampled shots (46%) all predate that
   same fix, and only 2 shots exist after it — treat WAN as unknown here, not
   as bad. For dialogue-heavy work prefer `seedance-2.5` when the menu lists it
   as available for the drama's subject class; on `hailuo-3` run
   `scan_dialogue_coverage` after generating and repair short lines with
   `repair_episode_dialogue`.
4. **The transition ate the tail.** A cross-fade pulls the *next* shot's start
   backwards, covering the end of the current one. The platform now shortens or
   drops that transition automatically so it can never cover a spoken word, so
   you should not see this any more — if you do, report it.

### "切太快" / "一个镜头里画面跳来跳去"

If the jump is *between* two shots (the picture changes abruptly at the cut), look at
`seam_state` in `get_storyboards` first — `unchained` / `broken` on that shot means the
two frames were never joined, and the fix is in the frames (see the seam step under the
disciplines), not in the edit.

Run **`scan_intra_shot_cuts`** (free) before touching anything. What a viewer
perceives as cutting speed is *shot seams + cuts the vendor made inside a single
shot*, and the second half is invisible in the shot list, in the timeline, and
in every duration number you can read back. If `shots_with_cuts` covers most of
the episode, re-cutting, re-pacing or changing transitions will not help — the
extra cuts are inside the clips themselves.

`engine_suspect: true` means the drama runs on WAN, the known high-rate source:
measured **11/12 shots** with intra-shot cuts, versus 1/6 on seedance-2.5 and
0/5 on hailuo-3. Prompt-level constraints do not stop it (the negative
constraint is already in the prompt and was measured ineffective). The only
real fix is `regenerate_shot_video` on those shots after switching the drama to
`seedance-2.5` or `hailuo-3`.

### "动作太慢" / "没演出来" / "像快进" — motion speed inside a shot

Everything here was measured by comparing versions of the same shot. Work
through it in this order, per shot (`get_shot_prompts` first — you need the
current `video_prompt` and what the first frame shows):

1. **Check the shot size before the wording.** Wide / full shots cannot show
   small motion (a face, a hand, an ear): measured motion on wide shots was a
   fraction of the same batch's medium shots. If the action is small, change
   `shot_type` to medium or closer (`update_shot`), then `generate_shot_frame`
   and regenerate the video. Rewording a wide shot was tried twice in the
   measured case and failed both times.
2. **Density comes from the number of beats, not verb strength.** Deleting
   "slow / gently / unhurried" was measured to have **no** effect. What worked:
   write the `video_prompt` as beats — about **3 beats for 5 seconds, 2 beats
   for 3 seconds** ("beat 1 … beat 2 … beat 3 …"), so more actually *happens*
   in those seconds. Adding "one continuous take, no cuts" helps keep the
   vendor from cutting inside the clip.
3. **Start from the first frame.** The action must continue from the exact
   moment the first frame shows. If the prompt's starting state contradicts the
   frame, the vendor cannot bridge it in one camera move and cuts instead.
4. **Move beats and `duration` together.** 3 beats squeezed into 3 seconds
   reads as fast-forward; lengthening a shot without adding beats only makes it
   slower. Then `regenerate_shot_video` (quote first).

`speed_factor` (`update_shot`, 0.5–2.0, `null` clears) is **playback speed in
the final cut only** — free, no regeneration, but it does not change what the
vendor animated, so it cannot fix "nothing happens". Use it for deliberate slow
motion; avoid it on dialogue shots (the voice speeds up / slows down too).

The platform's default shot breakdown still asks for one continuous action per
shot. Apply the beat approach shot by shot on complaints; don't rewrite a whole
episode this way unprompted.

### Action / fight / skill-showcase films (动作片 / 打斗 / 技能展示)

When the customer wants a short whose point is the action and the effects (little
or no dialogue), or brings a reference action clip and asks "can we make this",
call `get_capabilities_guide` with `section=action_film` first. The short version,
from an internal measured run (one character, 3 shots, 18 s, `hailuo-3`):

- **Assets go through the normal trunk; only the storyboard is yours.** Put a
  one-paragraph action synopsis in `set_script`, then `rewrite_script` →
  `review_script` → `extract_assets` (with the review token — extraction on a
  new drama is rejected without a rewritten script). Then skip
  `generate_storyboards` (AI breakdown splits one continuous move into
  fragments) and write the table yourself: `get_storyboard_table_spec` →
  `check_storyboard_table` → `import_storyboard_table`. Scene headers must use
  the extracted scene names to bind. The import auto-completes in the
  background: poll `get_autofill_status` until done, make your `update_shot`
  prompt edits, and only then run `review_storyboards` for the token that
  `generate_frames` needs (completion or edits invalidate an earlier token).
- **Write in beats, not one move per long shot.** About 1.3 s per beat: a 4 s
  action shot carries 2–3 continuous beats (BEAT 1 wind-up → BEAT 2 main move →
  BEAT 3 follow-through), and beats scale with duration (+1 beat ≈ +1.3 s). A
  6–7 s shot with a single move comes out as slow motion, and
  `review_storyboards` reports `action_beat_sparse` (over 2.5 s per beat on a
  hand-written table). AI breakdown tags each shot's `pace`: fast ≈ 1.3 s/beat,
  frenzy ≈ 1 s/beat, normal ≈ 2 s/beat (sparse past 3 s), slow / pause are not
  scored. Large-displacement moves (a dive, a plunge, a charge across the set)
  can fill a shot on their own. Still one technique per shot; effects go in
  `[VFX: …]` lines.
- **First frame = wind-up, not impact.** In the measured run the "punch shatters
  the wall" frame was drawn at the moment of impact, so the video could only
  play the aftermath. Set `first_frame_prompt` to the wind-up pose before
  generating frames.
- **Tail frame inside a fight run = the next strike's wind-up.** When another
  attack shot follows, end the shot (and its `last_frame_prompt`) a beat before
  the next strike starts — loaded, low, weight forward — not on a recovery or a
  posed finish, so the tail frame can serve directly as the next shot's first
  frame (`chain_frames`). An isolated action shot, or the last shot of the run,
  still ends on its follow-through. Describe the pose only; never add pause or
  freeze timings (they make the model hold, then hard-cut).
- **Adjacent continuous-action shots are generated as one group**, and their
  durations get re-split by content (6 s + 5 s came back as ~8 s + 3.7 s). Check
  `get_scene_group_plan` before generating videos. This only applies while
  long-take mode is on: if the plan's top-level `active` is `false`
  (`scene_group_mode` off), its `groups` are a preview only — every shot is
  generated and billed on its own.
- **Tail frames only help shots generated on their own.** Check
  `get_scene_group_plan` first: a grouped shot's tail frame is never sent to
  the video model (only the group head's first frame is, except Seedance 2.5
  keyframe groups), so generating it is wasted spend. If a shot truly needs an
  end-state anchor, give it its own `video_engine` via `update_shot` (that
  takes it out of the group). For standalone shots: after first frames, call
  `tail_frame_plan`; for shots with
  `terminal_desc_missing`, write `last_frame_prompt` via `update_shot`, then
  run `review_storyboards` **again**, then per shot `quote_shot_frame` →
  `generate_shot_frame(frame_type=last_frame)` — the edit invalidated the old
  token. Don't batch tails with `generate_frames`: it ignores grouping and
  bills grouped shots' tails too. Quotes are single-use; quote scene plates
  with `quote_scene_images` before `generate_scene_images`.
- **Wait between async steps:** `generate_portraits_and_sheets` needs two calls
  (portraits, poll `get_characters` until ready, then sheets); poll
  `get_storyboards` until first frames are ready before tail frames, and until
  tail frames land before reviewing.
- **Before videos, run `review_frames`** once all first and tail frames have
  settled, and pass its token to `generate_videos` (the storyboard token only
  authorizes frame generation). The guide's `sequence` field lists the whole
  call order with every gate.
- **Pacing:** generated shots tend to end with 2–3 s of lingering (charging,
  dust settling). Cut it with `trim_shot` (free). Confirm all activity stays
  inside the window: `recommend_trim_window` for independently generated
  shots; it returns `applicable=false` for grouped shots — sample frames every
  0.25–0.5 s instead and pick `out_ms` by eye.
  `speed_factor` only speeds up the **whole** shot, including the hit itself.
  **Per-segment speed ramps inside one shot are not supported**. Offer
  trimming, or hand off with `export_handoff_pack` for local editing.
- Cost reference for that run: about 3,360 points total (video 1,501, images
  ~1,050, text ~810). Text steps are billed after use and add up. Tell the
  customer in advance.

### Writing shots yourself — one main action per shot (动作过载 / "像快进")

When you write storyboards yourself (`bulk_import_storyboards`, `update_shot`,
`split_shot`), you bypass the platform's shot breakdown and its "one continuous
action" rule, so apply it yourself **before any frame or video is generated** —
post-production cannot fix it.

- **One main action per shot.** The beats above are the *phases of that one
  action* (wind-up → main action → settle), within the same budget: about
  2 beats in 3 s, 3 beats in 5 s.
- **A new thing is a new shot.** A discovery ("finds something in their hand",
  "the person is gone"), a new goal, or turning to address someone else each
  get their own shot — and the discovery shot needs room for the reaction.
  Four independent actions in one 4–5 s shot (look back, answer, turn, notice
  the other person has vanished) read as fast-forward or are simply not
  performed.
- **Write the joins.** State the pose the shot starts from and ends on
  (`action_in` / `action_out`), so the next shot can start from it.
- **Don't repair density with speed.** `speed_factor` slow-motion or longer
  crossfades only stretch what the vendor animated; they cannot un-cram a
  shot. Split it (`split_shot`) or cut actions, then regenerate.

`check_bulk_import` and `review_storyboards` flag this as `action_overload`
(advisory, never blocks). The count is word-based: several people each doing
one thing, or one continuous chain (bend → reach → pick up), can trigger it —
judge the flagged shot, don't split blindly.

### "画面里多出一个人 / 多出一件道具" — something appears that shouldn't be there

Two completely different causes with opposite fixes. **Look at the shot's own
first frame before doing anything** (`get_storyboards` → the frame image):

1. **The frame itself already contains the extra thing.** Then the vendor did
   nothing wrong — it faithfully animated what you gave it. This happens when a
   frame was regenerated but something downstream still held the older image.
   **Fix:** regenerate the frame until it's clean, then regenerate the video.
   Rewriting the shot text does *not* help here — a line like "keeps holding the
   same single sword" cannot argue a second sword out of the picture. (The
   platform now always anchors video on the shot's *current* stored frame, so a
   stale image can no longer sneak in from a caller's cached copy.)
2. **The frame is clean and the extra thing grows in mid-clip.** That's drift
   during generation, and **shot length is the biggest driver**: a long
   single-shot gives the model room to invent. Measured case — a 16-second shot
   whose neighbours were all 3–5 seconds: the room changed four times, the child
   vanished for four seconds and then regrew from the edge of frame as a new
   figure. **Fix:** split it (`split_shot`) into 3–5 second shots and regenerate;
   on WAN also consider switching engine (see below).

Keep single shots in the 3–5 second range unless you have a specific reason.
If you find yourself authoring a 15s+ shot, that is the thing to fix first —
no prompt wording compensates for handing the model that much freedom.

One more propagation path: when shots are generated as a continuation chain, a
shot can be anchored on the **previous shot's finished video**. A wrong shot
therefore infects the next one, and r2v copies it faithfully. So fix the
*earliest* bad shot in a run first, then regenerate the ones after it — don't
start in the middle.

### Choosing an engine so this never comes up

Pick the engine **before** generating video — switching does not retroactively
fix shots already made. For anything with dialogue and a story to follow, use
`seedance-2.5` (or `hailuo-3` to cut cost) — whichever `get_production_menu`
lists as available for the drama's subject class. Reach for `wan3.0` when the shots
are short and stylised — animation, 3D cartoon, empty/scenery shots, product
shots — where an extra angle change inside a shot does not read as a mistake.
Two hard limits on WAN: realistic human faces at 720p+ are rejected outright by
vendor moderation, and it re-cuts inside shots as described above.

Also: `cinematography_prompt` is injected into **every single shot**. Write
single-shot photographic properties there (lens, depth of field, lighting,
grade). Writing a whole-episode camera sequence ("aerial wide to open … silhouette
to close") tells the vendor to fit that entire sequence into each 3-second shot.

## Quick tool reference

- **Orientation (free, local)**: `get_capabilities_guide` — entry points by
  material, the 10-step pipeline with billing, the review gates, QA tools by
  symptom, and common customer requests
- **Discover / create**: `list_project_options`, `create_drama`,
  `update_project_settings`
- **Script**: `set_script`, `rewrite_script`, `get_script`,
  `edit_rewritten_script`, `extract_assets`,
  `get_script_format_spec` + `check_script_format` + `adopt_external_script`
  (free — the format contract to hand an external AI, the pre-paste self-check,
  and the "adopt it verbatim" exit), `get_storyboard_table_spec` +
  `check_storyboard_table` + `import_storyboard_table` (free — a finished shot
  list becomes shots directly, skipping rewrite and breakdown; contract first,
  self-check second), `get_bulk_import_spec` + `check_bulk_import` +
  `bulk_import_storyboards` (free — structured JSON builds cast, scenes and
  shots in one call)
- **Identity & consistency**: `generate_character_portraits`, `upload_image`,
  `set_character_portrait`, `generate_character_sheet`, `extract_visual_lock`
- **Wardrobe**: `list/create/get/update/delete_wardrobe`,
  `regenerate_wardrobe_image`, and the two-step timeline
  `build_wardrobe_timeline` (LLM, **billed** — computes per-shot change
  suggestions, changes nothing) → walk the diff past the user → `apply_wardrobe_timeline`
  (or `apply_wardrobe_appearances` when several characters share a frame).
  **What an outfit actually is here is a structured binding**
  (`active_wardrobe_id` / `appearances[].wardrobeAssetId`), not prose in the
  shot description — editing the text via `update_shot` and leaving the binding
  alone leaves the character in the old outfit.
  To set, **override or clear** one shot's binding directly (no LLM, free), use
  `update_shot`: `active_wardrobe_id` (one outfit for the whole shot; `null`
  clears it) for single-character shots, and `appearance_wardrobes:
  [{character_id, wardrobe_id|null}]` when several characters share the frame
  and each wears their own. The apply tools only *fill gaps* (they never
  overwrite an existing choice and cannot clear), and their `items` can also be
  written by hand without running `build_wardrobe_timeline`. Read the result
  back from `get_storyboards` (`active_wardrobe_id`, `appearance_wardrobes`);
  `appearance_wardrobes_effective: false` in the reply means the drama has not
  yet enabled per-character wardrobe reads, so prefer `active_wardrobe_id` for a
  single-character shot. Never send the customer to the web editor for this.
- **Continuity ledger**: `get_world_state` (which props / garments / injuries
  are tracked, and where two shots disagree), `rebuild_world_state` (LLM,
  **billed** — rerun it when `stale=true`), `add/delete_world_state_event`
  (explain away a conflict the AI mis-read instead of editing shots),
  `link_world_state_scene_variant` (its `variant_id` comes from
  `get_scene_variants`; the variant must already have an image), `derive_pose_chain`
  (LLM, **billed** — fills only the shots whose poses are blank, so cuts connect).
- **Scene variants**: the web app auto-creates variants per scene (time-of-day /
  lighting `lighting_*`, weather, destruction such as fire / destroyed); the
  customer sees them as "not generated" cards. `get_scenes` reports
  `variant_count` / `variants_with_image`; `get_scene_variants` lists them.
  Only variants that **already have an image** are matched at image generation —
  ungenerated ones have no effect and can be left alone. Lighting variants give
  different shots of one scene different backgrounds, so when shot consistency
  comes first don't batch them. To generate one: `quote_scene_variant_image` →
  tell the customer → `generate_scene_variant_image` (quote_id required).
- **Intermediate keyframes inside one shot (enabled per project; currently on for all)**: `plan_shot_keyframes`
  (LLM, **billed**; `dry_run:true` to preview) adds 1–3 "at second t the frame
  shows …" targets between a shot's first and last frame — wind-up, contact,
  landing — so the video passes those beats instead of skipping them. Only
  shots on `seedance-2.5` (it follows keyframe timing within about ±1 s) or
  `kling-4.0` (keyframes are kept in order but their timing is not
  honored, and the first frame stays hard-pinned), ≥5 s,
  marked state-change or key moment. Fills empty shots only. Shots that cannot
  deliver keyframes to the video are skipped with a reason in
  `skippedUndeliverable`: scene-group members, extension shots, and strict-seam
  `seedance-2.5` shots whose first frame copies the previous last frame (switch
  that shot to `kling-4.0` if it really needs keyframes). When to suggest it:
  `tail_frame_plan` and `review_frames` return `keyframe_advisory.candidates` —
  shots whose action has several beats, where first/last frames alone leave the
  middle to the model (skipped process, standing still then teleporting). Ask
  the customer; don't add keyframes to smooth single-arc, dialogue or subtle
  shots, to beats that change camera setup (use `split_shot`), or to actions
  scripted as teleports (fix the action text). Finalize the first frame before
  rendering keyframes — regenerating it makes them stale. A `dry_run:true` plan is
  not saved: after the customer confirms it, write each shot's previewed
  keyframes with `set_shot_keyframes` (free, identical to what they saw) before
  `quote_shot_keyframes`, which returns 400 when the shot has none. Read with
  `get_shot_keyframes` (returns the allowed window: t in [2, duration−1],
  ≥2 s apart, max 3) or the `keyframes` field of `get_storyboards`; overwrite
  with `set_shot_keyframes`. Prompts must describe a visible pose — no
  "about to / starting to" wording and no "no X" negations (both rejected).
  A 400 "未开启" means the project does not have this feature. Render the keyframe
  images with `quote_shot_keyframes` (free) → `generate_shot_keyframes`
  (**billed**, last-frame price tier, one candidate each; needs the shot's first
  frame; a `delivery_warning` in the quote means the shot's structure keeps the
  keyframes out of the video — tell the customer before spending). Each image keeps the first frame's camera setup (the shot's own last
  frame, when generated separately, is also sent as the action's end point) and
  moves the subject to the described instant; poll `get_shot_keyframes`: `ready`
  frames are used when the shot's video is regenerated, `framing_mismatch` means
  the framing drifted from the first frame and `no_progress` means the image is
  nearly identical to the first frame (both are not sent; rewrite the prompt to
  say where the subject is and how far the action has got, then regenerate),
  `failed` means the render failed. Rendering keyframes never touches the shot's first/last frame.
  On the next `quote_regenerate_shot_video`, `shot_keyframes.mode=keyframes`
  confirms the video will be sent first frame + ready keyframes (+ last frame)
  with their timestamps (first frame becomes a soft constraint; ±1 s timing; same
  price). Shots whose first frame is a copy of the previous shot's last frame keep
  first-frame mode (`reason: strict-continuity`) so the seam stays exact.
- **Storyboard grid reference (closed beta, `seedance-2.5` only)**:
  `set_shot_storyboard_grid` (free) mounts one multi-panel storyboard image
  (line art / stick figures, ideally ≤15 panels) on a shot; the video is then
  generated as one multi-shot clip following the grid's story, action, shot
  order, camera positions and blocking. The grid is sent as reference image 1,
  **not** as the first frame, and is **not** matched panel-by-panel — when the
  frames must match exactly, use keyframes instead. The platform drops the
  first/last frame (they are mutually exclusive with the grid), appends the
  shot's character portraits and scene image, and writes the asset-reference
  block at the top of the prompt; the grid never defines faces or art style.
  Write the shot's `video_prompt` as a synopsis plus per-panel details the
  sketch cannot show (shot size, camera move, action, materials, style).
  Advisories (>15 panels, more panels than seconds) do not block. Non-2.5
  engine → 400; grid shots never join scene groups; mounting marks the
  existing video stale. `quote_regenerate_shot_video` returns `storyboard_grid`
  when the grid will be used. Read with `get_shot_storyboard_grid`, remove with
  `clear_shot_storyboard_grid`. A 400 "未开启" means the project is not in the beta.
- **Era contract**: `set_era_contract` / `get_era_contract` — see the project
  settings tier above. Non-contemporary projects must set this before frames.
- **Lengthen a finished cut**: `quote_extend_final` (free, quote first) →
  `extend_final` (**billed** per round) → `get_extend_final` → `apply_extend_final`.
  The extension is *not* the episode cut until you apply it, and applying
  **replaces** the current cut. A 403 means the drama's video engine isn't
  eligible — don't retry.
- **Recover an older asset**: `get_asset_recovery` lists cuts and candidate
  frames that were superseded. Reach for it when the user says "the previous
  version was better". Apply them **one at a time, only after the user confirms
  each**: `apply_recovered_final`, or `apply_recovered_candidate` (which
  requires an explicit `target_storyboard_id` — the platform will not guess
  which shot a recovered frame belongs to). `rollback_asset_recovery` undoes one.
- **Final-cut review (advisory, not a gate)**: `review_final_cut` — unrendered
  shots, subtitles that won't fit on screen, characters without an identity
  anchor, axis jumps, plus one LLM proofreading pass (that pass **costs money**;
  send `proofread: false` to skip it). `can_export: false` only means something
  is worth a look — the platform will **not** block `compose_episode` or
  `get_export`. Walk the findings past the user and let them decide.
  It also decodes the final-cut file itself (free; `av_check: false` skips it):
  `qc.av_*` findings flag pure-black stretches (tail/head/mid), missing or silent
  audio, sudden pops over the ambient bed, audio dropouts and loudness jumps at
  shot cuts — each with `detail` and `segments` (seconds on the final-cut
  timeline). Read the timestamps to the user; after re-composing, run
  `review_final_cut` again to confirm they are gone.
  `audit_silent_shot_audio` catches reaction shots that should be silent but are
  louder than the speaking shots around them (only relevant when the drama uses
  clip audio); it is **slow** — 6–10s per shot — so run it once before the final
  cut, not repeatedly mid-pipeline.
- **Marketing export**: `export_sheet_compare` / `get_sheet_compare` — the
  character-sheet-vs-frame comparison sheet. **Off by default per drama**; a 403
  or `enabled: false` means the user has to switch it on in the drama settings.
- **Shots → video**: `quote/generate_storyboards`, `get_storyboards`,
  `quote/generate_frames`, `tail_frame_plan` (free — which shots need their own
  last frame), `chain_frames` (`dry_run: true` first), `chain_shot_from_prev` (free),
  `quote_chain_shot_from` / `chain_shot_from`, `quote_align_prev_shot` / `align_prev_shot`,
  `quote/generate_videos`
- **Audio**: `generate_tts` (required before final cut), `clone_voice`,
  `design_voice` → `get_voice_design` → `save_designed_voice` (no sample needed),
  `speak_with_voice`, `set_character_voice`, `get_narrator_voice` / `set_narrator_voice`, `list_voices`, `delete_voice`,
  `generate_bgm` (optional `prompt` steers the music; read `get_bgm_prompt_guide` first; optional `director` hard-locks mood / instruments / bpm / tonality for the whole episode or per act (saved per episode like `prompt`: omit it to reuse the last one, pass `null` to clear) — call the free read-only `get_bgm_plan` first to see the acts; if the client wants a new piece from a given shot or the music to stop dead / go silent on certain shots, save that by shot number with the free `set_bgm_structure` (act_breaks / silences, mode cut|fade) and then regenerate; if `get_bgm_status.last_run.status` is `failed`, report its `error` and `note` (whether the previous score was kept) instead of retrying blindly; to let the client pick between full-length versions, `quote_bgm_candidates` → `generate_bgm` with `candidates` 2–3 + `quote_id` → `select_bgm_candidate`, each candidate billed per song),
  `get_bgm_prompt_guide`, `replace_shot_dialogue`, `revoice_narration`,
  `set_own_bgm` (the client's **own or licensed** music as the episode/drama score — confirm the rights with the client
  first and pass `rights_confirmed: true`; `file_path` uploads automatically; default aligns to second 0 of the cut;
  never mix locally and `register_external_delivery` instead), `remove_own_bgm`
- **Mix** (free; settings only — `compose_episode` again to hear them, `rerender_episode`
  reuses the old timeline): whole drama via `update_project_settings`
  (`bgm_volume_preset` / `bgm_volume_db` / `lufs_target`); one episode via
  `set_episode_audio` (music level, plus `clip_audio_gain_db` for the clips' own sound and
  `voice_gain_db` for the TTS dialogue + narration track); one music section's level, fades,
  where in the track it starts (`track_offset_ms`) and how late after its first shot it comes in
  (`start_shift_ms`) via `list_bgm_cues` → `update_bgm_cue`. Don't download the cut to re-mix it locally.
- **Theme song with vocals** (free; settings only — `compose_episode` again): `get_theme_songs` →
  `set_theme_songs` attaches an opening / ending / insert song to an episode (the customer's own
  upload via `upload-url` kind=audio, or a `track_id`). Give the song's backing track as
  `instrumental_url` and dialogue lines automatically swap the vocal for the backing track;
  without it the whole song ducks by `duck_db` (default −18 dB) while someone speaks. Background
  music yields inside the song's range. `enabled=false` = the drama isn't switched on yet.
- **Poem / lyric text cards** (free; `compose_episode` again): `get_shot_verse_cards` →
  `set_shot_verse_cards` — up to 6 vertical or horizontal cards per shot (left / right / center,
  own fade-in/out and start time), a full-screen black closing card (`backdrop: "black"`) and
  scrolling end credits (`motion: "scroll_up"`). Cards stay out of the dialogue-subtitle band.
  Use only the text the customer supplied. Don't overlay text on a downloaded cut.
  `font_size` is a **cap** in output pixels (a 1080×1920 cut counts 1080 wide, not a 720p base);
  horizontal cards size to the widest line (CJK = 1 em, Latin letters ≈ 0.6 em), so one very long
  English line shrinks the whole card — break it into shorter lines instead of raising the cap.
- **End poster cards** (end logo / key visual / QR + one CTA line after the last shot; free;
  `compose_episode` again): `get_episode_poster_card` → `set_episode_poster_card` (full overwrite,
  up to 5, `[]` clears; upload the image with `upload_image` first). Invalid fields are a 400, not
  silently dropped. Drama-wide default: `update_project_settings` `poster_card_default` (a JSON
  string, same fields). Don't build an end logo from a narration-card shot + `upload_shot_footage`
  — narration-card shots ignore footage and the upload is rejected (`narration_card_no_footage`).
- **Finish**: `compose_episode`, `get_final_cut`, `get_export`,
  `generate_episode_poster`, `generate_cover`
- **Two art styles in one film**: split the film into two episodes of the **same** drama and give one of
  them its own style with `set_episode_style` (free; `style_override` — a standard style key is best —
  plus optional `art_bible_override` / `visual_lock_override` / `video_style_prompt_override`; empty
  string clears a field). That episode's shot frames, videos and character sheets then follow the
  episode style; other episodes are untouched. A style that is not a standard key gets **no** platform
  style anchor (`effective_style_resolution.anchored=false`), so the look must be spelled out in the
  three override texts. After setting it: `get_episode_style` → every on-screen character listed in
  `missing_episode_sheets` needs an episode sheet first (`generate_character_sheets` on that episode,
  billed) — otherwise frame generation returns 400 `episode_style.sheet_required` (no charge; add the
  sheets, don't retry). When the override is set and `video_style_prompt_override` is empty, the
  drama-level video style prompt is not carried into the episode. Props, scene plates and portraits
  still use the drama style. 403 `episode_style.gate_off` = not enabled for this drama. **Changing an
  episode's style after assets exist** (set, switch, or clear) does not regenerate anything, but the
  response lists what is now in the old style: `stale_style_frames` (first / last frames — shots that
  still have one cannot generate video: 400 `episode_style.frame_stale`, no charge, don't retry),
  `stale_style_sheets` (episode sheets made under the old style, treated as missing) and
  `stale_style_videos`. Platform-made frames must be regenerated in the new style (billed, quote
  first); for customer-uploaded frames (`can_confirm_keep=true`) ask the customer: re-upload, clear,
  or — only on their explicit say-so — keep it via `set_episode_style` `confirm_keep_frames`. Compose each
  episode, then join them with `concat_episodes`. Never switch style inside one episode.
- **Join several episodes of one drama into a single film**: `concat_episodes` (free; `drama_id` +
  `episode_ids` in playback order, 2–12) → poll `get_episode_concat` until `completed` → `download_url`.
  Every episode must already have a fresh final cut (`compose_episode` done, not stale) — a 400 lists
  the blocking episodes in `blocked`; `dry_run=true` validates only. Output takes the **first**
  episode's resolution / frame rate; other aspect ratios are letterboxed (`pieces[].padded`), seams are
  hard cuts, per-episode loudness is matched. Burned-in subtitles / end cards / BGM of each episode
  are kept as is. It never replaces any episode's own cut. 403 = not enabled for this drama. Don't
  download the cuts and join them locally.
- **Join final cuts across dramas** (one film that was produced as two or more dramas, e.g. one drama
  per visual style): same tool with `cross_drama=true`. `drama_id` is the **host drama** (the result
  is stored on it and only shows up in its `get_episode_concat`); `episode_ids` may include episodes
  of other dramas. Every drama involved must be **owned by the caller** and not deleted — dramas the
  caller merely collaborates on are rejected (`episode_not_owned`, same answer as "does not exist");
  a collaborator on the host drama gets 403 `cross_owner_only`. Put the episode whose resolution /
  aspect ratio you want first. Still free. Without `cross_drama` a foreign episode id is always
  rejected (`episode_not_in_drama`). A running cross-drama join occupies every drama it involves
  (409 with `host_drama_id`). 403 `cross_gate_off` = cross-drama joining is not enabled for one of
  the dramas (the message names it).
- **Final-cut length and resolution**: every non-hard-cut transition overlaps two shots, so the
  final cut is shorter than the storyboard total (`declared_total_s`). `get_final_cut` /
  `review_final_cut` return `duration_check` (measured `actual_duration_s`, `delta_s`, `causes`,
  a `warning` above 5%) and `resolution` (`upscaled=true` = the final cut was scaled up from
  lower-resolution shots). Tell the customer before they time BGM / voice-over to the storyboard;
  use `default_transition=cut` if the lengths must match. `duration_sec` is measured, not rounded.
- **Final cut failed?** `get_final_cut` with `status=failed` returns `failure`: `stage`
  (prepare / probe / render / upload / execution), `code`, a human-readable `reason` (tell the
  customer as-is), `retryable`, `action`, a sanitized `detail`, and `shots` when the error points
  at specific shots. `retryable=true` → just `compose_episode` again (free); `retryable=false` →
  follow `action`, do not re-compose in a loop. `status=queued` with `previous_attempt` = the last
  attempt failed and was re-queued automatically — wait, don't compose again.
- **What did this drama cost?** `get_drama_bill` — per kind `charged` / `refunded`
  / `net`. **`net` is the spend** (same number as the web "spent on this drama"
  and `get_budget_status`); `charged` includes failed calls that were refunded
  automatically, so never report it as cost. `in_flight` = charged, result not
  out yet (the platform charges on submit and refunds on failure — there is no
  separate hold). `rework.video` = second-and-later successful videos of the
  same shot. `account_level` = voice clones / designs / auditions that belong to
  no drama — listed separately, **not** in the drama's total. Build a cost
  write-up from this, not from your own tally. `get_cost_estimate` adds what is
  still to be made: its `already_spent_points` is the same ledger number, split
  across `breakdown[].done_points` (text spend is one combined `text_spent` row —
  the ledger can't tell rewrite from storyboarding). If `spent_source` is
  `usage_mirror` (also on `get_budget_status`), the ledger was unreachable and the
  number is a low fallback without text/music — say so, or retry later.
- **Every platform cut is versioned automatically.** Each `compose_episode` /
  `rerender_episode` / multi-aspect render registers a `source=platform` entry in
  `list_deliveries`: file sha256, and a manifest of what that render actually
  used — per shot whether it was the raw clip, the composed clip, the re-voiced
  clip or the lip-synced one (`source_kind`), which dialogue / music / SFX files,
  subtitle count and text hash, plus the dialogue-audit tally at that moment.
  Write delivery notes and "which version did we ship" answers **from that
  manifest**, not from memory — notes written for v1 silently go stale by v4.
  Platform entries never become the current delivery on their own;
  `set_current_delivery` the one the customer actually gets.
- **Delivered a cut you finished outside the platform** (re-voiced lines, trims,
  an ending card, music): `register_external_delivery` the exact file you hand to
  the customer — **every time**, including revisions. Otherwise the platform's
  records describe a cut the customer never received, and nobody can later tell
  which version shipped or which generation each shot came from. The platform
  re-hashes the file itself. When delivery provenance is enabled, pass the original
  `handoff_pack_id` and `handoff_manifest_sha256`: registration uses that frozen
  export, never today's shot pointers. Without an export, provenance stays unknown.
  Keep `source-manifest.json` and `download-receipt.json`; downloaded hashes are
  client-side evidence, not proof of customer acceptance. Put finishing edits in
  `manifest`. Registration does not select or accept a version in the new flow.
  Use `set_current_delivery` for selection and `confirm_delivery_acceptance` only
  after the customer's explicit statement. For verbal completion without a file,
  use `delivery_id=null`: the platform reports completion with file unverified.
  Read `delivery_completion` independently of historical production warnings.
  `get_final_cut.download_url` remains the platform render URL.
- **Local color grading / third-party AI finishing**: call `export_handoff_pack`
  with `purpose="local_color"`; for existing still frames use `media_type="images"`
  (no video generation required). Save the result as `manifest.json`, obtain the
  toolchain, and run `python3 fetch_pack.py manifest.json -o ./pack` in a new empty
  directory on the customer's computer. Read `POSTPRODUCTION.md` and use
  `comparison.html` to select local references and processed versions. Selection
  stays in the browser; no third-party upload or billed generation is performed.
  The package disables automatic LUT application, preserving the project LUT as
  metadata without changing project settings. Existing uploaded frames may already
  be graded: an export cannot undo prior processing. Preserve originals and save
  edits separately. Color scripts describe targets and protected regions, not a
  guarantee of precise color control. Obtain authorization before third-party
  uploads or paid processing. Inspect actual results (video also needs flicker,
  duration, frame-rate and audio checks); downloading is not finishing or approval.
  This path does not automatically replace platform assets. Image-only packs must
  not be passed to the video assembler.
- **Assemble it yourself**: `export_handoff_pack`, `get_handoff_toolchain` —
  download the per-shot raw clips, dialogue tracks, SFX, BGM and subtitles, then
  decide transitions and assemble the cut on your own side. Use this instead of
  `compose_episode` when you want to judge each seam yourself; use
  `compose_episode` when you want the platform's finishing pipeline (pre-flight
  checks, A/V duration parity, loudness mastering). Call
  `get_capabilities_guide(section="local_postproduction")` for the full stage-by-stage
  walkthrough. Before you assemble, run `build_av_timing_contract` →
  `get_av_timing_contract` (free): per shot the measured source length, the
  platform's in/out points, transition overlap and freeze padding, and whether the
  voice is already mixed into the clip (`voice.in_final_cut=mixed_into_video` —
  never dub it again) or on a separate track; check your total against it.
  Three facts that will bite you: **where the voice lives is per-shot —
  read `shots[].voice_track.location`, never the episode-level
  `audio_contract.mode`** (that field is a declaration; fully-offscreen narration
  shots get their voice mixed into the raw clip on our side, so even a `mode="tts"`
  episode contains shots whose voice is already baked in — re-laying it says the line
  twice, skipping it loses it, and `location="missing"` means we know the voice is
  gone and you should regenerate that shot rather than paper over it). Check per line
  with `shots[].spoken_lines[]`: subtitles are per-line but audio is per-shot, so
  **having subtitles never means having sound**; every shot must be cut to
  `trim_head_ms`/`duration_ms` or you splice in frames the platform already QC'd out.
  Since `manifest_version` **0.2** those in/out points are projected from the
  platform's own final-cut timeline (the same numbers `build_av_timing_contract`
  reports, the same cut `compose_episode` renders) and `clip.url` is the file that
  timeline actually uses (`clip.source_kind`); 0.1 packs computed their own trim and
  did not match the platform cut. Honour `speed_factor` (retime the shot) and
  `freeze_pad_ms` (clone the last frame) —
  `duration_ms = (out_ms − in_ms) / speed_factor + freeze_pad_ms`; don't burn
  subtitles again on `subtitles_burned_in=true` shots or apply the LUT on
  `color_graded=true` shots; `trim_basis` other than `platform_timeline` means the
  shot is untrimmed and `notes` say why. A saved toolchain that only accepts 0.1
  will refuse a 0.2 manifest — run `save_handoff_toolchain` again;
  and all subtitle/dialogue/SFX offsets are relative to **each shot's own trimmed
  start**, not to the final timeline — add whatever overlapping transitions you like
  and let `compile_timeline.py` expand them, never hand-compute the shift.
  **Re-voicing narration locally**: read `shots[].narration` instead of throwing away
  the clip's audio. `clip_contains_narration` says whether our narration is already in
  the clip; `clean_vendor_clip` is the vendor clip *without* our narration
  (frame-identical — use its audio as the bed); `narration_stem` is the isolated
  narration track (offset_ms from millisecond 0 of the raw clip). `status="not_retained"`
  means the shot predates retention and the clean audio no longer exists — regenerate
  that shot's video or replace its audio wholesale; `aligned_with_clip=false` means a
  composed / lip-synced clip was delivered and the timebase differs;
  `contains_vendor_speech=true` means the clean clip has speech the video model voiced
  itself. Additive only — `manifest_version` stays 0.2 and `fetch_pack.py` downloads both files.
- **Edit**: `edit_video_shot`, `repaint_shot_video` / `reskin_shot_video` (keep the motion, redraw people / outfits), `regenerate_shot_video`, `split_shot`,
  `trim_shot`, `rerender_episode`. One generation per shot at a time: a **409 with
  `in_flight_generation_id`** means that shot is still generating from *different*
  input (another prompt, an edit, a prompt or shot you changed since, a first/last frame
  regenerated, uploaded or added since, or different frames / references / engine in this
  request — so it can happen even when the prompt is unchanged) — nothing was
  submitted or charged and the quote is spent; wait for that generation, look at it,
  then quote and retry. A success carrying `reused_in_flight: true` means the same
  input was already generating — follow that generation, don't send it again.
- **Read back (all free)**: `list_dramas`, `get_drama`, `get_characters`,
  `get_scenes`, `get_scene_variants`, `get_assets`, `get_jobs`, `get_pipeline_status`,
  `get_autofill_status` (progress of the background completion batch started by an
  import's `auto_complete` or by `autofill_storyboards`, plus a counts-only receipt:
  `skipped_no_gap`, `fields_written_counts`, `contract_coverage` — completion writes
  internal fields that `get_storyboards` does not return, so report these counts),
  `quote_autofill` (quote `autofill_storyboards` before running it; tell the customer
  `estimated_points` / `typical_points` and run only after they agree), `get_cost_estimate`,
  `get_budget_status`
- **Cut QA (all free)**: `scan_intra_shot_cuts` (vendor cutting inside a shot —
  run this first on any "切太快" report), `recommend_trim_window` (action ends up
  outside the kept window)
- **Pre-compose checks — after `review_videos` passes, before `compose_episode`**:
  don't locate problems by exporting the whole cut again and again or trying
  transitions by hand. In order: ① if portraits / turnarounds / scene images /
  frames changed in this episode, `get_stale_portrait_frames(episode_id)` lists
  shots whose in-use frames still rest on old assets, and
  `get_asset_versions(storyboard_id)` shows which version a shot uses — read the top-level
  `in_use` (per slot id + url), never "the first item" of `versions` (both free;
  `unknown` ≠ stale; regenerating is paid — the customer decides);
  ② `scan_intra_shot_cuts(episode_id)`; ③ per shot `recommend_trim_window`
  (frozen tail, effective action window; scene-group shots return
  `applicable=false`) → `trim_shot`; ④ `audit_seams(episode_id)` for continuity
  between adjacent shots — the default `dry_run` is free, running it is billed by
  text tokens, so only pass `dry_run:false` + `confirm_usage_billing:true` after the
  customer accepts; ⑤ `preview_seams` → `get_seam_previews` (free: one 2-second
  clip per seam — 1 s before the out point + 1 s after the in point, current trims
  and transitions applied through the same build/render path as the final cut —
  plus an edge-frame comparison image and the `audit_seams` verdict; re-run it on
  the seam you changed, since crossfades / inserts / overlays used as patches often
  create new problems); ⑥ `compose_episode`. When the cut shows a problem, come back to
  these tools to find the shot instead of re-exporting. Advisory only, not a gate;
  trims and seam audits don't invalidate the `review_videos` token.

Full reference: https://api.shortreelai.com/docs/mcp

### 资产引用与版本有效性

- `get_storyboards.asset_versions` 对首帧、尾帧和视频分别返回四项事实：`generated`（已生成）、`input_consistent`（与当前输入一致）、`review_valid`（审核有效）、`adopted`（已采用）。`null` 表示证据不足，不能当作 true。
- `ready` 和生成数量只表示产物存在；当前有效数量使用 `get_pipeline_status.asset_versions_summary.*.current_effective`。出图、出视频两步的 `status=done` 同样只表示已生成，旁边的 `validity` 拆出当前有效、生成后输入已变（`changed_by` 给出是哪类依赖变了）、无法判断、未审核、审核未过；`validity.note` 非空时先告知客户，再决定重出哪些镜，不要因输入变更就整集重出。`validity.review_advised`（汇总里同样单列 `review_advised`，`stale` 不含它）是「只有角色外观文本被改写」的产物：画面身份由定妆图锚定，多半只是换了写法，请客户对照定妆图确认，不当作需重出；`review_advised_by` 按角色列出。换帧后旧视频仍可查看，但失效版本不能混入当前有效汇总。
- `get_asset_versions(storyboard_id)` 查看历史版本链接、依赖 ID/版本哈希及各自状态。历史没有快照时不从当前绑定伪造依赖。要在用那版读顶层 `in_use`（每个槽位给 id 与 url），别取 `versions` 的第一条。
- `get_image_dispatch(image_id)` 查一张镜头帧的派发台账：每张参考图的用途、所属角色、是否送达模型，派发前被剔的图在哪一步因什么被剔（如时代预检点名的冲突物件），以及最终发给模型的提示词。画面「不像某角色/少了某道具」时先查它，确认是参考没送到还是模型没画对，再决定改什么；`ledger` 不是 `full` 时缺失项为 `null`，不能当作已送达。
- `get_frame_candidates(storyboard_id)` 一镜首帧/尾帧的全部候选（含被拒的原图）：`adopted` 标出当前在用那张；`reject.class` 区分要改内容（`needs_content_fix`）、内容问题但可重掷（`content_retryable`）、审核没审成或偶发（`transient`，不是画面不合格）；`audit.warnings` / `expected` / `derived_shot_type` / `boxes` 是审计证据（老候选为 `null`，不代表审过）。镜头反复被拒或客户问「被拒的长什么样」时先逐张看它，再决定改分镜、改参考还是重掷。
- `adopt_frame_candidate(storyboard_id, generation_id, frame_type)` 客户看过原图、确认是审计误判后，人工采用一张已出完的候选（被拒 / 落选 / 曾经在用）作为在用帧（免费），可随时换回之前那张。必须客户明确同意才调，别为了让流程走下去自行放行；已有视频的镜会标待重生，上传/定稿帧要带 `replace_user_frame:true`。
- `get_stale_portrait_frames(episode_id)` 换定妆图后查影响范围：列出在用帧仍基于角色旧资产的镜头，每条附证据（`ledger-old-asset` / `references-previous-asset` / `portrait-born-after-frame`）。`unknown` 是证据不足，不是已过期，不要据此批量重出。先把 `stale` 清单和 `has_video` 告诉客户，由客户决定重出哪些镜——重出帧和视频都要付费。
- `get_asset_binding_repair_plan(episode_id)` 只返回缺失场景绑定的候选和依据，`applied=false`。必须逐项审核，不按名字自动回填，也不自动重新生成客户已完成的片子。

### Original product lettering

Use `update_shot(product_text_contract=...)` only for explicitly chosen assets,
source images, normalized source regions, and exact original text. Never infer
these bindings from names or backfill old shots. `quote_shot_frame` and
`quote_frames` expose the rendering limitation and original-media/postproduction
alternatives before generation. Generated text matching the requested text still
needs a visual check. `record_product_text_review` may record a result only after
the user explicitly confirms they inspected that exact file. Bind the current
contract hash, generation ID and URL from `get_storyboards.product_text`;
model output is not human acceptance. This does not accept the entire film.

### 费用归因
核对任务、素材版本、采用情况和返工原因使用 `get_cost_attribution`。实际花费是账本净额，未知证据不猜测；未采用不等于浪费，图片修改也可能产生费用。明确原因后用 `classify_cost_reason` 登记说明，不会改变账单。旧 `rework.video` 是重复成功出片计数，不是平台失败归责。
