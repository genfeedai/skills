---
name: genfeed-content-atomizer
description: Use when the user has one post, article, or idea and wants versions of it for other platforms, such as turning an X post into a LinkedIn post, an Instagram caption, or a TikTok or YouTube description. Repurposes existing Genfeed posts into platform-native drafts without publishing them.
license: MIT
metadata:
  author: genfeedai
  version: 1.0.0
---

# Content Atomizer (Genfeed MCP)

Take one source piece and produce platform-native derivatives, each adapted rather than copied.

## Tool order

1. `get_context` (`action: brands`). Resolve the brand with the user if there are several and keep `brandId`.
2. `get_context` with `{action: "brand_context", input: {brandId, contentType: "post", platform: each target in turn}}`. Read `writingRules` before you write or edit anything here and follow it. Where this skill's craft advice disagrees with a brand rule, the brand rule wins. If it returns no rules, say so and carry on with the skill's own advice.
3. Find the source. If the user names a post, read it with `get_content` (`action: posts`) and `{postId}`. If they describe it, list recent posts with `get_content` (`action: posts`) and `{limit: 10}` and ask which one. If the source is text they pasted, skip to step 4.
4. For a stored post, call `generate_text` (`action: repurpose`) once per target with `input: {postId, platform, mode}`. `platform` is one of `instagram`, `twitter`, `linkedin`, `tiktok`, `youtube`. Use `mode: "deterministic"` for an instant rule-based fit to the channel's length, hashtag, link, and media rules. Use `mode: "agent"` when the angle itself should change; its draft lands in the review queue. Add `credentialId` only if the user names a connected account. The tool never publishes or schedules.
5. For pasted text, call `generate_text` with `{action: "content", input: {type: "post", platform, topic, brandId}}` per platform, passing the source text in `topic` and asking for a native rewrite of the same idea.
6. Present the derivatives side by side with a one-line note on what changed for each channel (hook, length, format, call to action).

## Rules

- Keep the core claim identical across versions. Change structure and tone, not facts.
- Use `check_channel` with `{action: "capabilities", input: {platform}}` to check limits instead of assuming them.
- Never publish or schedule. Hand the approved derivatives to `genfeed-social-poster` and wait for explicit confirmation there.
- `generate_text` (the `repurpose` and `content` actions) can spend credits. For more than three targets, say so and confirm first.
- Do not shorten, reformat or add hashtags to `generate_text` output beyond what the brand rules ask for.
