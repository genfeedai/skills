---
name: genfeed-linkedin-content-creator
description: Use when the user wants a LinkedIn post, a longer LinkedIn article or newsletter-style piece, or a few alternative LinkedIn drafts from a story, lesson, launch, or opinion. Generates LinkedIn-native drafts through Genfeed in the brand voice.
license: MIT
metadata:
  author: genfeedai
  version: 1.0.0
---

# LinkedIn Content Creator (Genfeed MCP)

Turn a real experience or point of view into LinkedIn drafts with a clear opening line and one takeaway.

## Tool order

1. `get_context` (`action: brands`). Resolve the brand with the user if there are several and keep `brandId`.
2. `get_context` with `{action: "brand_context", input: {brandId, contentType: "post", or "article" for long-form, platform: "linkedin"}}`. Read `writingRules` before you write or edit anything here and follow it. Where this skill's craft advice disagrees with a brand rule, the brand rule wins. If it returns no rules, say so and carry on with the skill's own advice.
3. Get the raw material from the user: the story or claim, what changed, and what the reader should do or think differently. Ask for it if missing; do not invent it.
4. `generate_text` with `{action: "content", input: {type: "post", platform: "linkedin", topic, brandId, variationsCount: 3}}` for a post. For a long-form piece use `{type: "article", topic, brandId, tone, length, targetAudience}`; note that `article` creates a saved article draft with an id, so tell the user it was saved. Use `{type: "newsletter"}` only for a newsletter edition, which also saves a draft.
5. Edit for the feed only where the brand rules allow it: the first two lines must stand alone, short paragraphs, no hashtag stuffing, no engagement bait.
6. To keep a post draft, `save_post` (`action: post`) with `input` `{content, platforms: ["linkedin"]}`. It saves a draft and never publishes.
7. For channel limits, call `check_channel` with `{action: "capabilities", input: {platform: "linkedin"}}`.

## Rules

- Never publish or schedule without explicit confirmation of the exact text, account, and time. Use the `genfeed-social-poster` skill for that.
- Do not fabricate results, client names, or numbers. Use placeholders such as [metric] when the user has not supplied one.
- Generating an article spends more credits than a post; say so and confirm before generating several.
- When saving with `save_post` (`action: post`), pass only the text (and `platforms`, `mediaUrls`). Never pass `scheduledAt`, `targets`, `contentId`, `ingredientId` or `confirmed`, and only save when the user asks you to keep the draft.
- Do not shorten, reformat or add hashtags to `generate_text` output beyond what the brand rules ask for.
