---
name: episode-editor
description: Multi-tenant local episode editing pipeline driven by a Channel Video Profile V2 and declarative edit plans. Plan dead-air and filler trims, audit cut boundaries against word timings, build chaptered 16:9 recaps with B-roll and 2-pass mastering, cut vertical Shorts, and run unified technical and privacy QA behind strict review gates (Plan, 1 Sample + 720p proxy, Full Batch, Private Upload). No API. Triggers on "edit this episode", "build the recap", "plan the episode cuts", "audit cut boundaries", "run media qa", "episode editing pipeline".
license: MIT
metadata:
  author: genfeedai
  version: 1.1.0
  short-description: "Multi-tenant local episode editing pipeline: trim planning, cut-boundary audit, chaptered recap builder, HTML alpha B-roll, pixel transitions, and unified QA"
  cover: "https://cdn.genfeed.ai/assets/cards/skills/video-tools.webp"
  tags: video, editing, podcast, recap, shorts, youtube, ffmpeg, qa, local, worker, genfeed
  outputs: files, json, markdown
  triggers: "edit this episode; build the recap; plan the episode cuts; audit cut boundaries; run media qa; episode editing pipeline"
---

# Episode Editor

Turn any raw long-form recording — solo talking-head, two-host podcast or screencast founder demo — into a finished, verified 16:9 recap and Shorts batch using one **Channel Video Profile V2** and declarative JSON edit plans. All worker scripts run locally with [Bun](https://bun.sh) 1.1+ and `ffmpeg`/`ffprobe` (zero npm packages, zero model API calls).

---

## Architecture: One Portable Core, Any Channel

1. **Channel Video Profile V2** ([video-brand-profile](../video-brand-profile/SKILL.md)): locks per-format safe zones, signature mark placement, karaoke captions, audio mastering (`-14 LUFS / -1.5 dBTP / LRA 11`), `asrDictionary` spelling corrections and `approvalGates`. Maps 1:1 to Genfeed Brand OS `BrandVideoRules`.
2. **Episode Edit Plan**: declarative JSON specs (`trim.edl.json`, `recap-plan.json`, `clips.json`) so every cut, chapter, B-roll window and crop tile is diffable and repeatable.
3. **Optional OS/Channel Adapters**: platform- or hardware-specific effects (behind-host neural matting, procedural or pixel transitions) stay behind optional adapters. When absent, the portable core falls back cleanly to hard cuts and standard compositing.

### Channel Presets Supported

| Channel format | Source framing | Recap strategy | Shorts strategy |
| --- | --- | --- | --- |
| Solo talking-head | Single 16:9 camera | Trim dead air + chapters + B-roll cutaways | `fill` with `focusX` or speaker crop box |
| 2-host podcast / interview | Side-by-side or switched cameras | Chaptered multi-range cuts + signature + voice chain | Multi-segment `layouts["2-shot"].speakers` tiles |
| Screencast / founder demo | Screen + webcam PiP | Full-frame demo + PiP / cutaway B-roll | Multi-segment `layouts["screenshare"]` + speaker crops |

---

## Review Gates (Mandatory Order)

Never jump straight from raw footage to a full batch render or public upload. Follow the channel profile's `approvalGates`:

1. **Plan (`plan`)**: generate a dry-run trim EDL (`trim-plan.ts`), audit cut edges (`cut-audit.ts`), validate the recap plan (`recap-build.ts --dry-run`) and present the chapter list and Short selections for approval.
2. **1 Sample + 720p Proxy (`sample`)**: render **one** Short or chapter first with `--review-proxy` so the owner can inspect framing, karaoke captions, signature placement and audio balance in seconds before spending time on the full batch.
3. **Full Batch**: once the sample passes human review, render the full recap and remaining Shorts with [clip-cutter](../clip-cutter/SKILL.md) and covers with [thumbnail-compositor](../thumbnail-compositor/SKILL.md).
4. **QA + Private Upload (`private_upload`)**: run `media-qa.ts` across every master and package. Upload as **private/draft only**; public publishing always requires explicit owner confirmation.

---

## Worker Scripts

### 1. Dead-Air & Filler Trim Planner (`scripts/trim-plan.ts`)

Generates a deterministic draft EDL (`*.edl.json`) and markdown summary (`*.report.md`) from word-level timings and optional silence spans. Defaults to `--dry-run` and refuses to overwrite media files or locked/final EDLs.

```bash
bun run scripts/trim-plan.ts \
  --words episode.words.json \
  --silences silences.json \
  --out work/ep01 \
  --min-silence 0.65 \
  --pad-ms 80
```

### 2. Cut-Boundary Audit (`scripts/cut-audit.ts`)

Checks every cut edge in a trim EDL, recap plan (`chapters`) or Shorts spec (`clips`) against word timings and silence intervals. Flags mid-word cuts (`FAIL`), overlapping segments (`FAIL`), clipped edges (`WARN`), double pauses (`WARN`) and doubled boundary words (`FAIL`/`WARN`). Writes `cut-audit.json` and `cut-audit.md` and exits `1` on `FAIL`.

```bash
bun run scripts/cut-audit.ts \
  --edl work/ep01.edl.json \
  --words episode.words.json \
  --silences silences.json \
  --out work/audit
```

### 3. Declarative Recap Builder (`scripts/recap-build.ts`)

Validates a chapter-by-chapter 16:9 recap plan, computes exact YouTube `chapters.txt` timestamps, builds multi-range FFmpeg filter graphs with 18 ms audio micro-fades, optional B-roll cutaways or PiP overlays, brand signature mark, voice chain (`highpass=f=80`, `-19 LUFS`, `acompressor`, `deesser`), flat music bed (`-40 dB` default), 2-pass `-14 LUFS / -1.5 dBTP` loudnorm and an optional 720p (`1280x720`) review proxy.

```bash
# dry-run: validate plan, write chapters.txt, print exact pass-1/pass-2/proxy commands
bun run scripts/recap-build.ts --plan recap-plan.json --out out/recap --dry-run --review-proxy

# render 1080p master + 720p review proxy (refuses to overwrite existing master without --force)
bun run scripts/recap-build.ts --plan recap-plan.json --out out/recap --review-proxy
```

Example `recap-plan.json`:

```json
{
  "title": "Episode 12 Recap",
  "source": "raw-episode.mp4",
  "signature": {
    "file": "assets/brand/asterisk-white.png",
    "anchor": "top-left",
    "x": 1680,
    "y": 96,
    "sizePx": 144
  },
  "audio": {
    "targetLufs": -14,
    "truePeakDbtp": -1.5,
    "lra": 11,
    "twoPass": true,
    "voiceChain": true,
    "segmentFadeMs": 18,
    "musicBed": { "file": "assets/audio/bed.mp3", "db": -40, "fadeInSec": 0.5, "fadeOutSec": 1.0, "offsetSec": 0 }
  },
  "chapters": [
    {
      "title": "Cold Open",
      "segments": [{ "start": "00:00:10", "end": "00:00:35" }],
      "broll": [{ "file": "assets/broll/demo.mp4", "startOffset": 5, "duration": 4, "mode": "cutaway" }]
    },
    {
      "title": "Core Architecture",
      "segments": [
        { "start": "00:02:10", "end": "00:03:00" },
        { "start": "00:03:40", "end": "00:04:15" }
      ]
    },
    {
      "title": "Ship Checklist",
      "segments": [{ "start": "00:08:00", "end": "00:08:45" }]
    }
  ]
}
```

### 4. Unified Media & Privacy QA Gate (`scripts/media-qa.ts`)

Runs deterministic package checks (title length, safe-zone compliance, chapter monotonicity, audio LUFS/true-peak/stereo-balance thresholds) plus a privacy secret regex sweep (API keys, GitHub/AWS/Slack/JWT tokens, `.env` assignments, local home paths, emails) across metadata, transcripts and optional frame OCR (`--ocr-text` or live `--scan-frames` via `tesseract`). Writes `qa-report.json` and `qa-report.md` and exits `1` on `FAIL`.

```bash
# offline / dry-run QA gate
bun run scripts/media-qa.ts --package package.json --ocr-text frames.txt --out out/qa --dry-run

# live probe with ffprobe/ffmpeg + optional tesseract OCR frame sweep
bun run scripts/media-qa.ts --package package.json --media out/recap/recap.mp4 --out out/qa --scan-frames
```

### 5. Compact-Viewport HTML/GSAP Alpha B-Roll Renderer (`scripts/broll-render.ts`)

Renders declarative HTML/CSS/GSAP motion cards (charts, callouts, lower-thirds, quote cards) into transparent RGBA `.mov` files (`qtrle` or `prores_ks`) using compact exact card viewports (for example `600x520` or `500x260`) and parallel workers (`--workers 4`). Uses headless Chrome CDP deterministic frame stepping (`window.setTime(sec, dur)`) with true alpha transparency, or falls back to headless Chrome `--screenshot` static capture when CDP is unavailable.

```bash
# dry-run: validate manifest, compute frame schedules, print exact Chrome & FFmpeg commands
bun run scripts/broll-render.ts --manifest broll.json --out out/broll --workers 4 --dry-run

# render RGBA .mov overlays (qtrle default; pass --codec prores_ks for ProRes 4444)
bun run scripts/broll-render.ts --manifest broll.json --out out/broll --workers 4
```

Example `broll.json`:

```json
{
  "clips": [
    {
      "id": "revenue-chart",
      "htmlFile": "cards/chart.html",
      "query": { "metric": "mrr", "theme": "dark" },
      "width": 600,
      "height": 520,
      "durationSeconds": 3.5,
      "fps": 15,
      "targetFps": 30,
      "codec": "qtrle"
    }
  ]
}
```

### 6. Procedural Branded Pixel Transition Adapter (`scripts/pixel-transition.ts`)

Optional portable adapter that generates seeded pixel-chunk opening (`open`) and cut-bridge (`cut`) transitions in `16:9` or `9:16` using brand colors and an optional SVG/PNG mark. Pure Bun TypeScript pipes deterministic PAM (RGBA) or PPM (RGB) frames directly into FFmpeg (zero Python/Pillow requirement).

- `open`: holds a solid brand wallpaper plate for `--hold` seconds, then dissolves in deterministic seeded pixel chunks across `--duration` seconds in direction `right` or `topright` to transparent alpha.
- `cut`: builds up to a 100% opaque pixel-chunk bridge at midpoint between two clips, then clears out deterministically.

```bash
# dry-run: print grid dimensions, frame counts and exact FFmpeg pipe command
bun run scripts/pixel-transition.ts \
  --mode open --aspect 16:9 --direction topright \
  --hold 0.35 --duration 0.65 \
  --primary-color "#0D0D0D" --accent-color "#E83B3B" \
  --mark assets/brand/asterisk-white.svg \
  --out out/transitions/open.mov --dry-run
```

---

## Packaging & Companion Skills

- Channel visual/audio contract: [video-brand-profile](../video-brand-profile/SKILL.md)
- Vertical 9:16 Shorts rendering: [clip-cutter](../clip-cutter/SKILL.md)
- Thumbnails and 9:16 covers: [thumbnail-compositor](../thumbnail-compositor/SKILL.md)
- Moment selection and metadata copy: `youtube-shorts`, `youtube-title`, `youtube-description`, `youtube-thumbnail`, `tiktok-video`

## Rules

- Always apply the channel profile's `asrDictionary` before caption burn-in and QA.
- Never overwrite final masters silently; use draft outputs and explicit `--force` only when replacing an unshipped render.
- Redact every privacy finding in reports; fix leaked secrets in the edit before uploading.
- Report automated QA (`PASS`/`WARN`/`FAIL`) separately from human watch-through sign-off.

## Genfeed Integration

Works completely standalone. With a Genfeed workspace, load the brand's `BrandVideoRules` export as the Channel Video Profile V2, upload verified renders with `upload_media`, and stage drafts/private uploads only — never publish or schedule without explicit owner confirmation.
