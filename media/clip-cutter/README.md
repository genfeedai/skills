# Clip Cutter

<!-- generated:start (bun run skills:generate; edit SKILL.md, not this block) -->
Cut vertical 9:16 clips locally with ffmpeg: multi-segment cuts, per-layout crops, karaoke captions, voice chain, music bed, 2-pass loudnorm and review proxies

## Installation

```bash
bunx skills add genfeedai/skills --skill clip-cutter
```
<!-- generated:end -->

## Usage

```bash
bun run scripts/cut.ts --source talk.mp4 --clips clips.json --out out/clips
```

The manifest reports measured resolution, codecs, duration, loudness and true peak for each clip. See `SKILL.md` for the spec.

## License

MIT
