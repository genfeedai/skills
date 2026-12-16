---
name: slideshow-factory
description: Make batches of photo slideshows for TikTok and Instagram with one recurring person or product - copy, pictures, captions and finished slides, from CLIs you are already signed in to. Stops for a human check before anything is published. Triggers on "make a week of slideshows", "tiktok photo slideshow", "slideshows with our AI influencer", "batch instagram carousels with photos", "slideshow factory".
license: MIT
metadata:
  author: genfeedai
  version: 1.0.0
  short-description: "Batch photo slideshows for TikTok and Instagram with one recurring person or product: copy, pictures, captions and slides"
  cover: "https://cdn.genfeed.ai/assets/cards/skills/image-tools.webp"
  tags: slideshow, carousel, tiktok, instagram, photos, batch, local, worker, genfeed
  outputs: files, json
  triggers: "make a week of slideshows; tiktok photo slideshow; slideshows with our ai influencer; batch instagram carousels with photos; slideshow factory"
---

# Slideshow Factory

You turn one brief into a batch of finished photo slideshows: text, pictures, captions, 9:16 slides for TikTok and 4:5 slides for Instagram. A person checks the copy, then the pictures, then the finished slides.

This is a **worker skill**: one script with three steps. It publishes nothing. Text-only slides do not need it; use [`carousel-renderer`](../carousel-renderer/SKILL.md) alone.

---

## Run It

```bash
# 1. write the copy, then read decks.json and edit it by hand where needed
bun run scripts/factory.ts copy --brief brief.json --out week-01

# 2. draw one picture per slide, three at a time; finished pictures are kept on a rerun
bun run scripts/factory.ts images --brief brief.json --out week-01

# redo one slide; the first take is kept and the new one is used
bun run scripts/factory.ts images --brief brief.json --out week-01 --redo my-deck/05 --note "only one ring"

# 3. put the text on the pictures, in both sizes, and write review.html
bun run scripts/factory.ts render --brief brief.json --out week-01
```

Requires [Bun](https://bun.sh) 1.1+, `carousel-renderer` installed next to this skill with its browser, and:

| Step | CLI | Choice |
|------|-----|--------|
| `copy` | `agy` (default) or `codex` | `--writer codex`, `--model <id>` |
| `images` | `codex`, with its built-in image tool | `--jobs <n>`, default 3 |

Both run on the plan you are signed in to and count against its limits.

---

## The Brief

```json
{
  "narrator": "Ana, who runs a two-person bakery. Never claims numbers or reviews.",
  "audience": "people who bake at home",
  "voice": "dry, warm, direct",
  "bannedWords": ["viral", "game-changer"],
  "slidesPerDeck": 7,
  "decks": [
    { "slug": "flat-loaf", "premise": "Three reasons a loaf comes out flat, and how to tell which one is yours." }
  ],
  "look": {
    "subject": "The same woman as in the references: ... One thin ring on the right index finger.",
    "style": "Candid phone photo, daylight, real skin texture, no retouching.",
    "shots": { "close": ["refs/face.png"], "waist": ["refs/face.png", "refs/hands.png"] }
  },
  "text": { "position": "bottom", "style": "outline" }
}
```

- `look.subject` is repeated in every picture prompt. Put every detail that must not drift there.
- `look.shots` names the framings the writer may pick and the reference images each one sends. Paths are relative to the brief.
- `text.position` is `top`, `center` or `bottom`; `text.style` is `outline` or `card`.

The script refuses copy over 24 characters a line, 4 lines or 12 words a slide, or 150 caption characters, copy without 3 to 5 hashtags, and any banned word. It sends the problems back to the writer up to twice, then stops.

---

## Workflow

1. **Pick formats that can be saved.** A checklist, a before and after, a test, a script to copy. Borrow the structure of posts that did well, never their text or pictures. Treat published "viral" examples as picked winners: they do not show how many posts failed.
2. **Copy.** Read every line aloud. Check each claim against what the narrator may say.
3. **Pictures.** Open each one at 200% or more. Check hands, rings, marks, teeth, stray text and whether it is still the same person. Redo failures with a note that names the fault.
4. **Render**, then open `review.html`. Check that no text covers a face and every slide reads at phone size.
5. **Get the owner's go for the batch.** Seven decks are a sensible batch for one review.
6. **Publish with the right labels.** A realistic AI-generated person or scene needs the platform's AI label. Check the current rules of each platform first.
7. **Measure before you scale.** Start with one account. Record views, saves and non-follower reach at the same age for every post, and decide in advance which number stops the test.

## Output

```text
week-01/
  decks.json
  review.html
  flat-loaf/
    raw/01.png ... 05.png, 05_v2.png
    spec.json
    caption.txt
    out/tiktok/slide-01.png ...     1080 x 1920
    out/instagram/slide-01.png ...  1080 x 1350
```

## Limits

- Use only a person you may depict: a fictional character, or someone who agreed to it.
- The image tool still makes mistakes, mostly on hands and small marks. The zoomed check is not optional.
- Pictures are drawn at 9:16. The 4:5 version crops the top and bottom.

## Genfeed Integration

Works standalone. With a Genfeed workspace, upload the approved slides with `upload_media` and save the post as a draft with `save_post` (`action: post`). Drafts only; never schedule or publish without the owner's explicit confirmation.
