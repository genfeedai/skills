---
name: clip-cutter
description: Cut vertical 9:16 clips from a long recording locally with ffmpeg. Supports single or multi-segment cuts with audio micro-fades, per-layout/per-speaker crop boxes, karaoke active-word captions inside safe boxes, optional voice chain, flat music bed with per-clip offset, brand signature overlay, two-pass loudnorm, 720p review proxies, and measured stereo balance. No API. Triggers on "cut the clips", "make the shorts", "burn in captions", "reformat for tiktok", "cut this recording into vertical clips", "render the shorts".
license: MIT
metadata:
  author: genfeedai
  version: 1.1.0
  short-description: "Cut vertical 9:16 clips locally with ffmpeg: multi-segment cuts, per-layout crops, karaoke captions, voice chain, music bed, 2-pass loudnorm and review proxies"
  cover: "https://cdn.genfeed.ai/assets/cards/skills/video-tools.webp"
  tags: video, shorts, tiktok, captions, karaoke, ffmpeg, local, worker, genfeed
  outputs: files, json
  triggers: "cut the clips; make the shorts; burn in captions; reformat for tiktok; cut this recording into vertical clips"
---

# Clip Cutter

You turn the clip choices from `youtube-shorts`, `tiktok-video` or [episode-editor](../episode-editor/SKILL.md) into finished vertical files. Those skills decide which moments, hooks and layouts to cut; you do the cutting, reframing, karaoke captioning, audio mastering, signature compositing and verification locally with ffmpeg. No model is called and no API key is needed.

This is a **worker skill**: one script, JSON in, files and a measured manifest out.

---

## Run It

```bash
# check ranges, segments, crops and offsets without encoding
bun run scripts/cut.ts --source talk.mp4 --clips clips.json --out out/clips --dry-run

# cut every clip with 2-pass loudnorm, voice chain, music bed and 720p review proxies
bun run scripts/cut.ts --source talk.mp4 --clips clips.json --out out/clips \
  --voice-chain --music bed.mp3 --review-proxy
```

Requires [Bun](https://bun.sh) 1.1+, and `ffmpeg` and `ffprobe` on PATH, with the `ass` filter (libass). Zero npm packages.

### CLI flags

| Flag | Notes |
| --- | --- |
| `--source <video>` | Source recording (optional in `--dry-run` if `--source-duration <sec>` is set). |
| `--clips <clips.json>` | Clip spec JSON (single-range or multi-segment). |
| `--out <dir>` | Output directory (default `clips-out`). |
| `--dry-run` | Validate ranges, layouts, karaoke mode and music offsets without encoding. |
| `--voice-chain` | Apply `highpass=f=80`, `-19 LUFS` pre-level, `acompressor` and `deesser`. |
| `--music <file>` | Mix a flat background music bed with deterministic per-clip offset and fade-in/out. |
| `--music-db <dB>` | Music bed level in dB (default `-40`). |
| `--signature <file>` | Overlay a brand signature PNG/SVG using profile coordinates or ratios. |
| `--review-proxy` | Emit a lightweight 720p (`720x1280`) review copy (`<id>.proxy.mp4`) alongside the 1080p master. |
| `--single-pass` | Fall back to single-pass `loudnorm` (two-pass is the default). |

---

## The Spec

All existing single-range job JSONs remain backward-compatible. Multi-segment clips, named layout/speaker crops, karaoke captions, voice chain, music bed and signature overlays are additive:

```json
{
  "layouts": {
    "2-shot": {
      "mode": "fill",
      "speakers": {
        "hostA": { "x": 80, "y": 180, "w": 600, "h": 720 },
        "hostB": { "x": 1240, "y": 180, "w": 600, "h": 720 }
      }
    },
    "screenshare": {
      "mode": "fill",
      "crop": { "x": 1560, "y": 680, "w": 320, "h": 360 }
    }
  },
  "profile": {
    "version": "2.0",
    "layout": "fit",
    "fps": 30,
    "loudnessLufs": -14,
    "truePeakDb": -1.5,
    "lra": 11,
    "twoPassLoudnorm": true,
    "fadeMs": 15,
    "segmentFadeMs": 18,
    "voiceChain": true,
    "fontsDir": "./fonts",
    "signature": {
      "image": "./assets/brand/asterisk-red.png",
      "anchor": "center",
      "x": 820,
      "y": 460,
      "sizePx": 120
    },
    "musicBed": {
      "file": "./assets/audio/bed.mp3",
      "db": -40,
      "fadeInSec": 0.5,
      "fadeOutSec": 1.0,
      "perClipOffset": true
    },
    "captions": {
      "fontName": "Arial Bold",
      "fontSize": 52,
      "outlinePx": 3,
      "marginV": 672,
      "maxWordsPerGroup": 3,
      "uppercase": true,
      "primaryColor": "#FFFFFF",
      "highlightColor": "#E83B3B",
      "outlineColor": "#000000",
      "safeBox": { "xMin": 48, "xMax": 888, "yMin": 288, "yMax": 1248 }
    }
  },
  "clips": [
    {
      "id": "cost-of-local",
      "segments": [
        { "start": "00:12:03.4", "end": "00:12:24.0", "layout": "2-shot", "speaker": "hostA" },
        { "start": "00:12:31.2", "end": "00:12:56.8", "layout": "screenshare" }
      ],
      "words": [
        { "w": "Local", "s": 723.6, "e": 724.0 },
        { "w": "rendering", "s": 724.0, "e": 724.6 }
      ]
    },
    { "id": "single-range-legacy", "start": 3000, "end": 3048, "srt": "./talk.srt", "focusX": 0.4 }
  ]
}
```

| Field | Notes |
| --- | --- |
| `start`, `end` | Single-range clip bounds in source seconds or `HH:MM:SS(.ms)`. Total clip length must be 1 to 180 seconds. |
| `segments` | Ordered array of `{ start, end, layout?, speaker?, crop?, focusX? }` joined with clean 18 ms audio micro-fades. Captions remap automatically onto the concatenated timeline. |
| `crop`, `layouts`, `speakers` | Explicit `{ x, y, w, h }` crop boxes or named layout/speaker maps (e.g. `2-shot` vs `screenshare` cam tiles). |
| `words` | Word timings in source seconds. Grouped up to `maxWordsPerGroup` (default 3) with ASS `\kf` active-word highlight in `highlightColor` constrained inside `safeBox`. |
| `srt` | Alternative: an SRT file with source-relative times. Cues are shown as plain text. |
| `signature` | Optional transparent PNG/SVG mark placed via pixel coordinates (`x`, `y`, `sizePx`, `anchor`) or canvas ratios (`sizeRatio`, `insetXRatio`, `insetYRatio`, `position`). |
| `voiceChain` | Optional speech cleanup (`highpass=f=80`, `-19 LUFS` pre-level, `acompressor`, `deesser`). |
| `musicBed` | Optional flat background track (`-40 dB` default) with deterministic per-clip `musicOffset` hash and fade-in/out. |
| `endCard` | Optional. Add it only if the video brand profile asks for one. |
| `fontsDir` | Folder with the brand font files. A missing `fontName` falls back silently, so verify frames. |

Captions are required: every clip needs `words` or `srt`.

The timed transcript is an input. Run proper nouns through the profile's `asrDictionary` and check names, numbers and product terms against the recording before cutting.

---

## Workflow

1. **Choose the moments** with `youtube-shorts`, `tiktok-video` or [episode-editor](../episode-editor/SKILL.md), and read the channel's [video brand profile](../video-brand-profile/SKILL.md). Copy its `formats.vertical_9x16` and `audio` blocks into `profile`.
2. **Write `clips.json`.** Start each clip on the sentence that carries the claim. Do not cut so a speaker says something stronger than they said.
3. **Dry run**, then cut one sample clip first with `--review-proxy` (matching the `sample` approval gate).
4. **Read `manifest.json`.** It reports measured values, not requested settings: resolution, codecs, duration, `integratedLufs`, `truePeakDbfs`, L-R stereo balance (`sideDb`), `loudnormMode`, `musicOffsetSec` and `reviewProxy`.
5. **Inspect the clips.** Pull frames at the start, middle and end and run `media-qa.ts` from [episode-editor](../episode-editor/SKILL.md). Report technical checks separately from a human watch-through.
6. **Package** with `youtube-title`, `youtube-description`, `tiktok-title`, `tiktok-description` and [thumbnail-compositor](../thumbnail-compositor/SKILL.md) for the cover.
7. **Upload only with the owner's go.**

## Encode Settings

1080 x 1920 master (`720 x 1280` review proxy when `--review-proxy` is set), H.264 (CRF 20, yuv420p), AAC 160 kbps at 48 kHz, `+faststart`, at the profile's fps. Loudness defaults to two-pass `loudnorm` targeting `-14 LUFS / -1.5 dBTP / LRA 11` (or the profile override), with 18 ms internal segment micro-fades and clip-edge fades.

## Rules

- Do not invent quotes, timestamps or numbers. Mark an estimated timestamp as estimated and verify it.
- Keep real audio; only mix music tracks the channel owns or holds a valid license for.
- Disclosure toggles (paid partnership, realistic AI-generated content) are set on upload. Tell the owner to check the platform's current rules.
- A rendered file proves the render, not that anyone watched it.

## Limits

- No automatic face tracking or neural matting: per-layout and per-speaker crop coordinates must be declared in `layouts`, `speakers` or segment `crop` boxes.
- One source video per run (plus optional music bed and signature asset).
- Requires ffmpeg compiled with libass for ASS caption burn-in.

## Genfeed Integration

Works standalone. With a Genfeed workspace, upload a finished clip with `upload_media`. Drafts only; never publish or schedule without the owner's explicit confirmation.
