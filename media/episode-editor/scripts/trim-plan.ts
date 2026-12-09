#!/usr/bin/env bun
/**
 * trim-plan: deterministic dry-run dead-air and filler trim EDL generator
 * from word-level timings and optional silence spans.
 * Defaults to --dry-run, writes *.edl.json + *.report.md, and never overwrites finals.
 * No API calls, no npm packages.
 *
 *   bun run scripts/trim-plan.ts --words words.json [--silences silences.json] \
 *     --out out/episode [--min-silence 0.65] [--pad-ms 80] [--dry-run]
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';

export interface WordTiming {
  e: number;
  s: number;
  w: string;
}

export interface SilenceSpan {
  end: number;
  start: number;
}

export interface KeepSegment {
  end: number;
  index: number;
  start: number;
}

export interface Removal {
  end: number;
  reason: 'dead_air' | 'filler';
  start: number;
  word?: string;
}

export interface TrimPlanOptions {
  keepFillers?: boolean;
  keepSilenceSec?: number;
  minSilenceSec?: number;
  padMs?: number;
  sourceDuration?: number;
}

export interface TrimEdl {
  dryRun: boolean;
  keptSeconds: number;
  locked: false;
  options: {
    keepFillers: boolean;
    keepSilenceSec: number;
    minSilenceSec: number;
    padMs: number;
  };
  reductionPct: number;
  removals: Removal[];
  removedSeconds: number;
  segments: KeepSegment[];
  sourceSeconds: number;
  status: 'draft';
  version: '1.0';
}

const DEFAULT_FILLERS = new Set(['ah', 'ahh', 'er', 'erm', 'uh', 'uhh', 'um', 'umm']);
const MEDIA_EXTENSIONS = new Set(['.m4v', '.mkv', '.mov', '.mp4', '.wav', '.webm']);

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`trim-plan: ${message}\n`);
  process.exit(1);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function normalizeWords(raw: unknown): {
  duration?: number;
  silences: SilenceSpan[];
  words: WordTiming[];
} {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.words) ? obj.words : [];
  const words: WordTiming[] = [];
  if (list.length > 0) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const w = String(rec.w ?? rec.word ?? '').trim();
      const s = Number(rec.s ?? rec.start);
      const e = Number(rec.e ?? rec.end);
      if (w && Number.isFinite(s) && Number.isFinite(e) && e > s) {
        words.push({ e, s, w });
      }
    }
  } else if (Array.isArray(obj?.transcription)) {
    // Support whisper.cpp JSON (`whisper-cli -ojf` / `whisper-words.json`).
    for (const seg of obj.transcription) {
      if (!seg || typeof seg !== 'object') continue;
      const rec = seg as Record<string, unknown>;
      const offsets =
        rec.offsets && typeof rec.offsets === 'object'
          ? (rec.offsets as Record<string, unknown>)
          : null;
      const text = String(rec.text ?? '').trim();
      const fromMs = Number(offsets?.from);
      const toMs = Number(offsets?.to);
      if (
        text &&
        !text.startsWith('[') &&
        Number.isFinite(fromMs) &&
        Number.isFinite(toMs) &&
        toMs > fromMs
      ) {
        words.push({ e: round3(toMs / 1000), s: round3(fromMs / 1000), w: text });
      }
    }
  }
  words.sort((a, b) => a.s - b.s || a.e - b.e);

  const rawSilences = Array.isArray(obj?.silences) ? obj.silences : [];
  const silences: SilenceSpan[] = rawSilences
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    .map((s) => ({ end: Number(s.end ?? s.e), start: Number(s.start ?? s.s) }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start);

  const duration =
    typeof obj?.duration === 'number' && Number.isFinite(obj.duration) ? obj.duration : undefined;
  return { duration, silences, words };
}

function mergeRemovals(removals: Removal[]): Removal[] {
  if (removals.length === 0) return [];
  const sorted = [...removals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Removal[] = [];
  for (const cur of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && cur.start <= prev.end + 0.001) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

export function generateTrimPlan(
  words: WordTiming[],
  silences: SilenceSpan[] = [],
  options: TrimPlanOptions = {},
  dryRun = true
): TrimEdl {
  const minSilenceSec = options.minSilenceSec ?? 0.65;
  const keepSilenceSec = Math.min(options.keepSilenceSec ?? 0.2, minSilenceSec * 0.6);
  const padMs = options.padMs ?? 80;
  const padSec = padMs / 1000;
  const keepFillers = options.keepFillers ?? false;

  const sortedWords = [...words].sort((a, b) => a.s - b.s || a.e - b.e);
  const lastWordEnd = sortedWords[sortedWords.length - 1]?.e ?? 0;
  const lastSilenceEnd = silences[silences.length - 1]?.end ?? 0;
  const sourceSeconds = round3(Math.max(options.sourceDuration ?? 0, lastWordEnd, lastSilenceEnd));

  if (sourceSeconds <= 0) {
    throw new Error('Cannot build trim plan from empty words and silences');
  }

  const candidateGaps: SilenceSpan[] = [...silences];
  if (sortedWords.length > 0) {
    const first = sortedWords[0];
    if (first && first.s >= minSilenceSec) {
      candidateGaps.push({ end: first.s, start: 0 });
    }
    for (let i = 0; i < sortedWords.length - 1; i++) {
      const a = sortedWords[i];
      const b = sortedWords[i + 1];
      if (!a || !b) continue;
      if (b.s - a.e >= minSilenceSec) {
        candidateGaps.push({ end: b.s, start: a.e });
      }
    }
    if (sourceSeconds - lastWordEnd >= minSilenceSec) {
      candidateGaps.push({ end: sourceSeconds, start: lastWordEnd });
    }
  }

  const rawRemovals: Removal[] = [];
  const halfKeep = Math.max(keepSilenceSec / 2, padSec);

  for (const gap of candidateGaps) {
    const span = gap.end - gap.start;
    if (span < minSilenceSec) continue;
    const overlapsWord = sortedWords.some((w) => w.e > gap.start + 0.01 && w.s < gap.end - 0.01);
    if (overlapsWord) continue;
    const cutStart = gap.start === 0 ? 0 : gap.start + halfKeep;
    const cutEnd = gap.end >= sourceSeconds - 0.001 ? sourceSeconds : gap.end - halfKeep;
    if (cutEnd - cutStart > 0.05) {
      rawRemovals.push({
        end: round3(cutEnd),
        reason: 'dead_air',
        start: round3(cutStart),
      });
    }
  }

  if (!keepFillers) {
    for (let i = 0; i < sortedWords.length; i++) {
      const w = sortedWords[i];
      if (!w) continue;
      const clean = w.w.toLowerCase().replace(/[^a-z]/g, '');
      if (!DEFAULT_FILLERS.has(clean)) continue;
      const prev = sortedWords[i - 1];
      const next = sortedWords[i + 1];
      const gapBefore = prev ? w.s - prev.e : w.s;
      const gapAfter = next ? next.s - w.e : sourceSeconds - w.e;
      // Only remove fillers with safe clearance on both sides so adjacent words are never clipped.
      if (gapBefore >= padSec * 0.5 && gapAfter >= padSec * 0.5) {
        const cutStart = Math.max(prev ? prev.e + padSec * 0.5 : 0, w.s - 0.02);
        const cutEnd = Math.min(next ? next.s - padSec * 0.5 : sourceSeconds, w.e + 0.02);
        if (cutEnd > cutStart) {
          rawRemovals.push({
            end: round3(cutEnd),
            reason: 'filler',
            start: round3(cutStart),
            word: w.w,
          });
        }
      }
    }
  }

  const removals = mergeRemovals(rawRemovals);
  const segments: KeepSegment[] = [];
  let cursor = 0;

  for (const rem of removals) {
    if (rem.start > cursor + 0.01) {
      segments.push({ end: round3(rem.start), index: segments.length, start: round3(cursor) });
    }
    cursor = Math.max(cursor, rem.end);
  }
  if (sourceSeconds > cursor + 0.01) {
    segments.push({ end: round3(sourceSeconds), index: segments.length, start: round3(cursor) });
  }

  const keptSeconds = round3(segments.reduce((acc, s) => acc + (s.end - s.start), 0));
  const removedSeconds = round3(Math.max(0, sourceSeconds - keptSeconds));
  const reductionPct = sourceSeconds > 0 ? round3((removedSeconds / sourceSeconds) * 100) : 0;

  return {
    dryRun,
    keptSeconds,
    locked: false,
    options: {
      keepFillers,
      keepSilenceSec: round3(keepSilenceSec),
      minSilenceSec: round3(minSilenceSec),
      padMs,
    },
    reductionPct,
    removals,
    removedSeconds,
    segments,
    sourceSeconds,
    status: 'draft',
    version: '1.0',
  };
}

export function formatTrimReport(edl: TrimEdl): string {
  const deadAirCount = edl.removals.filter((r) => r.reason === 'dead_air').length;
  const fillerCount = edl.removals.filter((r) => r.reason === 'filler').length;
  const lines = [
    '# Trim Plan Report',
    '',
    `- Mode: ${edl.dryRun ? 'dry-run (draft EDL only)' : 'draft EDL written'}`,
    `- Source duration: ${edl.sourceSeconds.toFixed(2)}s`,
    `- Kept duration: ${edl.keptSeconds.toFixed(2)}s`,
    `- Removed: ${edl.removedSeconds.toFixed(2)}s (${edl.reductionPct.toFixed(1)}%)`,
    `- Kept segments: ${edl.segments.length}`,
    `- Removals: ${deadAirCount} dead-air, ${fillerCount} filler`,
    '',
    '## Kept Segments',
    '',
    '| # | Start (s) | End (s) | Duration (s) |',
    '| --- | --- | --- | --- |',
    ...edl.segments.map(
      (s) =>
        `| ${s.index + 1} | ${s.start.toFixed(3)} | ${s.end.toFixed(3)} | ${(s.end - s.start).toFixed(3)} |`
    ),
    '',
    '## Removals',
    '',
    '| Start (s) | End (s) | Duration (s) | Reason | Token |',
    '| --- | --- | --- | --- | --- |',
    ...(edl.removals.length > 0
      ? edl.removals.map(
          (r) =>
            `| ${r.start.toFixed(3)} | ${r.end.toFixed(3)} | ${(r.end - r.start).toFixed(3)} | ${r.reason} | ${r.word ?? '-'} |`
        )
      : ['| - | - | - | none | - |']),
    '',
  ];
  return lines.join('\n');
}

export function assertSafeOutputTarget(targetPath: string): void {
  const ext = extname(targetPath).toLowerCase();
  if (MEDIA_EXTENSIONS.has(ext)) {
    throw new Error(`refusing to overwrite media file: ${targetPath}`);
  }
  if (existsSync(targetPath)) {
    try {
      const existing = JSON.parse(readFileSync(targetPath, 'utf8')) as Record<string, unknown>;
      if (existing.locked === true || existing.status === 'final') {
        throw new Error(`refusing to overwrite locked/final EDL: ${targetPath}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('refusing to overwrite')) {
        throw error;
      }
    }
  }
}

function resolveOutputPaths(outArg: string): { edlPath: string; reportPath: string } {
  const resolved = resolve(outArg);
  if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    return {
      edlPath: join(resolved, 'trim.edl.json'),
      reportPath: join(resolved, 'trim.report.md'),
    };
  }
  const clean = resolved.replace(/\.edl\.json$/, '');
  return {
    edlPath: `${clean}.edl.json`,
    reportPath: `${clean}.report.md`,
  };
}

function main(): void {
  const wordsPath = arg('words');
  if (!wordsPath) fail('--words <words.json> is required');
  if (!existsSync(resolve(wordsPath))) fail(`words file not found: ${wordsPath}`);

  const parsed = normalizeWords(JSON.parse(readFileSync(resolve(wordsPath), 'utf8')));
  let silences = parsed.silences;
  const silencesPath = arg('silences');
  if (silencesPath) {
    if (!existsSync(resolve(silencesPath))) fail(`silences file not found: ${silencesPath}`);
    const extra = JSON.parse(readFileSync(resolve(silencesPath), 'utf8')) as unknown;
    const list = Array.isArray(extra)
      ? extra
      : Array.isArray((extra as Record<string, unknown>)?.silences)
        ? ((extra as Record<string, unknown>).silences as unknown[])
        : [];
    silences = [
      ...silences,
      ...list
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map((s) => ({ end: Number(s.end ?? s.e), start: Number(s.start ?? s.s) }))
        .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start),
    ];
  }

  const dryRun = !process.argv.includes('--apply');
  const edl = generateTrimPlan(
    parsed.words,
    silences,
    {
      keepFillers: process.argv.includes('--keep-fillers'),
      keepSilenceSec: arg('keep-silence') ? Number(arg('keep-silence')) : undefined,
      minSilenceSec: arg('min-silence') ? Number(arg('min-silence')) : undefined,
      padMs: arg('pad-ms') ? Number(arg('pad-ms')) : undefined,
      sourceDuration: arg('source-duration') ? Number(arg('source-duration')) : parsed.duration,
    },
    dryRun
  );

  const outArg = arg('out');
  if (outArg) {
    const { edlPath, reportPath } = resolveOutputPaths(outArg);
    assertSafeOutputTarget(edlPath);
    assertSafeOutputTarget(reportPath);
    mkdirSync(dirname(edlPath), { recursive: true });
    writeFileSync(edlPath, `${JSON.stringify(edl, null, 2)}\n`);
    writeFileSync(reportPath, formatTrimReport(edl));
  }

  process.stdout.write(`${JSON.stringify(edl, null, 2)}\n`);
}

if (import.meta.main) {
  main();
}
