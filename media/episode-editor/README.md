# Episode Editor

<!-- generated:start (bun run skills:generate; edit SKILL.md, not this block) -->
Multi-tenant local episode editing pipeline: trim planning, cut-boundary audit, chaptered recap builder, and unified technical/privacy QA behind review gates

## Installation

```bash
bunx skills add genfeedai/skills --skill episode-editor
```
<!-- generated:end -->

## Usage

```bash
# 1. Plan dead-air and filler trims (dry-run default)
bun run scripts/trim-plan.ts --words episode.words.json --out work/ep01

# 2. Audit cut boundaries against word timings
bun run scripts/cut-audit.ts --edl work/ep01.edl.json --words episode.words.json --out work/audit

# 3. Validate and build a chaptered 16:9 recap (+ 720p review proxy)
bun run scripts/recap-build.ts --plan recap-plan.json --out out/recap --dry-run --review-proxy

# 4. Run unified technical and privacy QA gate
bun run scripts/media-qa.ts --package package.json --out out/qa --dry-run
```

See `SKILL.md` for the full multi-tenant workflow, specs and review gates.

## License

MIT
