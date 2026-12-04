---
name: genfeed-copywriter
description: Use when the user wants conversion copy or short marketing text written in their brand voice, such as captions, calls to action, value propositions, landing page sections, or several alternative versions of one message. Pulls the Genfeed brand profile and generates variations through Genfeed.
license: MIT
metadata:
  author: genfeedai
  version: 1.0.0
---

# Copywriter (Genfeed MCP)

Write short, specific copy in the user's brand voice and give them options to choose from.

## Tool order

1. `get_context` (`action: brands`) (no arguments). Pick the brand with the user if there are several and keep its id as `brandId`. Read the tone profile it returns and follow it.
2. `get_context` with `{action: "brand_context", input: {brandId, contentType: "post", platform: the channel the brief names}}`. Read `writingRules` before you write or edit anything here and follow it. Where this skill's craft advice disagrees with a brand rule, the brand rule wins. If it returns no rules, say so and carry on with the skill's own advice.
3. Ask for the missing brief in one message: who it is for, the single action wanted, the proof or detail that makes it believable, and the channel. Do not ask more than that.
4. `generate_text` with `{action: "content", input: {type: "caption" | "post", topic, brandId, platform, variationsCount: 3}}`. The topic is the brief from step 3 in plain language. Social types return text and are not saved.
5. Review the variations against the brand rules before showing them: remove filler, vague claims, and anything the brief does not support. Show the best three with a one-line note on the angle each takes.
6. If the user picks one and asks to keep it, save it with `save_post` (`action: post`) with `input` `{content, platforms}`. On this server `save_post` (`action: post`) saves a draft and never publishes.

## Rules

- Do not invent statistics, testimonials, prices, or guarantees. Mark anything you could not verify as a placeholder.
- Never publish or schedule from this skill. For that, use the `genfeed-social-poster` skill and wait for the user's explicit yes.
- Keep one idea per piece of copy and one call to action.
- If the user supplies their own text, edit it rather than regenerating from scratch.
- When saving with `save_post` (`action: post`), pass only the text (and `platforms`, `mediaUrls`). Never pass `scheduledAt`, `targets`, `contentId`, `ingredientId` or `confirmed`, and only save when the user asks you to keep the draft.
- Do not shorten, reformat or add hashtags to `generate_text` output beyond what the brand rules ask for.
