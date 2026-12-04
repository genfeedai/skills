---
name: genfeed-instagram-content-creator
description: Use when the user wants an Instagram caption, carousel outline, Reel script, Story sequence, or a matching image or short video for an Instagram post. Writes the copy through Genfeed and offers to generate the visual as a separate, confirmed step.
license: MIT
metadata:
  author: genfeedai
  version: 1.0.0
---

# Instagram Content Creator (Genfeed MCP)

Produce the caption and the visual brief together so the post works as one piece.

## Tool order

1. `get_context` (`action: brands`). Resolve the brand with the user if there are several and keep `brandId`.
2. `get_context` with `{action: "brand_context", input: {brandId, contentType: "post" for captions, "video-script" for a Reel concept, platform: "instagram"}}`. Read `writingRules` before you write or edit anything here and follow it. Where this skill's craft advice disagrees with a brand rule, the brand rule wins. If it returns no rules, say so and carry on with the skill's own advice.
3. `generate_text` with `{action: "content", input: {type: "caption", platform: "instagram", topic, brandId, variationsCount: 3}}` for captions. For a Reel or video concept use `{type: "script", platform: "instagram"}`. For a carousel use `{type: "article_outline"}` and shape the slides from the outline: one idea per slide, a strong first slide, a call to action on the last.
4. Show the options and let the user choose.
5. If the user wants a visual, move to the `genfeed-media-forge` skill. Check the cost first with `get_generation_catalog` (`action: options`) (an estimate exists only when you pass a `modelKey` the user named; otherwise `credits` is null, so say the cost is unknown), ask for confirmation, then call `generate_media` with `{action: "media", input: {type: "image" | "video", prompt, brandId, aspectRatio, model}}` using the same model you quoted using `4:5` or `1:1` for feed images and `9:16` for Reels and Stories. Poll `check_job` (`action: job`) with the returned id.
6. To keep the caption as a draft, `save_post` (`action: post`) with `input` `{content, platforms: ["instagram"], mediaUrls}`. Drafts only.

## Rules

- Image and video generation spends credits. Never start it without the user agreeing to the estimate, or to an unknown cost when no estimate is available.
- Never publish or schedule without explicit confirmation. Use the `genfeed-social-poster` skill and check `check_channel` with `{action: "capabilities", input: {platform: "instagram"}}` for media rules first.
- Write 3 to 5 hashtags, never more than 5 (Instagram's limit since 2025-12-18), in the caption, each naming something in the post. `check_channel` (`action: capabilities`) returns the same limit as `caption.maxHashtags`. Do not pad with unrelated tags.
- When saving with `save_post` (`action: post`), pass only the text (and `platforms`, `mediaUrls`). Never pass `scheduledAt`, `targets`, `contentId`, `ingredientId` or `confirmed`, and only save when the user asks you to keep the draft.
- Do not shorten, reformat or add hashtags to `generate_text` output beyond what the brand rules ask for.
