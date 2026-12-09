#!/usr/bin/env bun
/**
 * cut-audit: deterministic cut-boundary audit checking EDL, recap chapter or
 * short clip edges against word timings and silence intervals.
 * Flags mid-word cuts, clipped edges, double pauses and doubled words.
 * Emits cut-audit.json + cut-audit.md and exits 1 on FAIL.
 * No API calls, no npm packages.
 *
 *   bun run scripts/cut-audit.ts --edl episode.edl.json --words words.json \
 *     [--silences silences.json] [--out out/audit]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { normalizeWords, type SilenceSpan, type WordTiming } from './trim-plan.ts';

export interface AuditSegment {
  end: number;
  label: string;
  start: number;
}

export type AuditSeverity = 'FAIL' | 'WARN';
export type AuditStatus = 'FAIL' | 'PASS' | 'WARN';

export interface CutAuditIssue {
  code: 'clipped_edge' | 'double_pause' | 'doubled_word' | 'mid_word_cut' | 'overlapping_segments';
  detail: string;
  edge?: 'end' | 'join' | 'start';
  segmentIndex: number;
  segmentLabel: string;
  severity: AuditSeverity;
  timestampSec: number;
}

export interface CutAuditOptions {
  clippedEdgeSec?: number;
  maxJoinPauseSec?: number;
  midWordToleranceSec?: number;
}

export interface CutAuditResult {
  issues: CutAuditIssue[];
  segmentCount: number;
  status: AuditStatus;
  summary: {
    fail: number;
    warn: number;
  };
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`cut-audit: ${message}\n`);
  process.exit(1);
}

function toSeconds(value: number | string): number {
  if (typeof value === 'number') return value;
  const parts = value.split(':').map(Number);
  if (parts.some((p) => Number.isNaN(p))) throw new Error(`bad time "${value}"`);
  return parts.reduce((acc, part) => acc * 60 + part, 0);
}

export function extractSegmentsFromPlan(raw: unknown): AuditSegment[] {
  if (!raw || typeof raw !== 'object') return [];
  const doc = raw as Record<string, unknown>;
  const out: AuditSegment[] = [];

  if (Array.isArray(doc.segments)) {
    doc.segments.forEach((seg, idx) => {
      if (!seg || typeof seg !== 'object') return;
      const s = seg as Record<string, unknown>;
      out.push({
        end: toSeconds(s.end as number | string),
        label: String(s.label ?? `segment-${idx + 1}`),
        start: toSeconds(s.start as number | string),
      });
    });
    return out;
  }

  if (Array.isArray(doc.chapters)) {
    doc.chapters.forEach((chapter, cIdx) => {
      if (!chapter || typeof chapter !== 'object') return;
      const ch = chapter as Record<string, unknown>;
      const title = String(ch.title ?? `chapter-${cIdx + 1}`);
      if (Array.isArray(ch.segments)) {
        ch.segments.forEach((seg, sIdx) => {
          if (!seg || typeof seg !== 'object') return;
          const s = seg as Record<string, unknown>;
          out.push({
            end: toSeconds(s.end as number | string),
            label: `${title}#${sIdx + 1}`,
            start: toSeconds(s.start as number | string),
          });
        });
      }
    });
    return out;
  }

  if (Array.isArray(doc.clips)) {
    doc.clips.forEach((clip, cIdx) => {
      if (!clip || typeof clip !== 'object') return;
      const c = clip as Record<string, unknown>;
      const id = String(c.id ?? `clip-${cIdx + 1}`);
      if (Array.isArray(c.segments)) {
        c.segments.forEach((seg, sIdx) => {
          if (!seg || typeof seg !== 'object') return;
          const s = seg as Record<string, unknown>;
          out.push({
            end: toSeconds(s.end as number | string),
            label: `${id}#${sIdx + 1}`,
            start: toSeconds(s.start as number | string),
          });
        });
      } else if (c.start !== undefined && c.end !== undefined) {
        out.push({
          end: toSeconds(c.end as number | string),
          label: id,
          start: toSeconds(c.start as number | string),
        });
      }
    });
  }

  return out;
}

function insideSilence(ts: number, silences: SilenceSpan[]): boolean {
  return silences.some((s) => ts >= s.start - 0.005 && ts <= s.end + 0.005);
}

function cleanToken(word: string): string {
  return word.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function auditCuts(
  segments: AuditSegment[],
  words: WordTiming[],
  silences: SilenceSpan[] = [],
  options: CutAuditOptions = {}
): CutAuditResult {
  const midWordTol = options.midWordToleranceSec ?? 0.025;
  const clippedSec = options.clippedEdgeSec ?? 0.04;
  const maxJoinPause = options.maxJoinPauseSec ?? 0.9;
  const sortedWords = [...words].sort((a, b) => a.s - b.s || a.e - b.e);
  const issues: CutAuditIssue[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;

    for (const edge of ['start', 'end'] as const) {
      const ts = seg[edge];
      const sliced = sortedWords.find((w) => ts > w.s + midWordTol && ts < w.e - midWordTol);
      if (sliced) {
        issues.push({
          code: 'mid_word_cut',
          detail: `${edge} cut at ${ts.toFixed(3)}s slices word "${sliced.w}" (${sliced.s.toFixed(3)}-${sliced.e.toFixed(3)}s)`,
          edge,
          segmentIndex: i,
          segmentLabel: seg.label,
          severity: 'FAIL',
          timestampSec: ts,
        });
        continue;
      }

      if (!insideSilence(ts, silences)) {
        const clipped = sortedWords.find((w) => {
          const distStart = Math.abs(ts - w.s);
          const distEnd = Math.abs(ts - w.e);
          const insideEdgeZone = ts >= w.s && ts <= w.e;
          return (
            insideEdgeZone ||
            (edge === 'start' && distStart < clippedSec && ts <= w.s) ||
            (edge === 'end' && distEnd < clippedSec && ts >= w.e)
          );
        });
        if (clipped) {
          issues.push({
            code: 'clipped_edge',
            detail: `${edge} cut at ${ts.toFixed(3)}s is within ${(clippedSec * 1000).toFixed(0)}ms of "${clipped.w}" without silence clearance`,
            edge,
            segmentIndex: i,
            segmentLabel: seg.label,
            severity: 'WARN',
            timestampSec: ts,
          });
        }
      }
    }

    if (i < segments.length - 1) {
      const next = segments[i + 1];
      if (!next) continue;

      if (next.start < seg.end - 0.005) {
        issues.push({
          code: 'overlapping_segments',
          detail: `segment "${next.label}" starts at ${next.start.toFixed(3)}s before "${seg.label}" ends at ${seg.end.toFixed(3)}s`,
          edge: 'join',
          segmentIndex: i,
          segmentLabel: `${seg.label} -> ${next.label}`,
          severity: 'FAIL',
          timestampSec: next.start,
        });
      }

      const wordsInCur = sortedWords.filter((w) => w.e > seg.start && w.s < seg.end);
      const wordsInNext = sortedWords.filter((w) => w.e > next.start && w.s < next.end);
      const lastWord = wordsInCur[wordsInCur.length - 1];
      const firstNext = wordsInNext[0];

      if (lastWord && firstNext) {
        const trailingSilence = Math.max(0, seg.end - lastWord.e);
        const leadingSilence = Math.max(0, firstNext.s - next.start);
        const combinedPause = trailingSilence + leadingSilence;
        if (combinedPause > maxJoinPause) {
          issues.push({
            code: 'double_pause',
            detail: `join between "${seg.label}" and "${next.label}" creates ${combinedPause.toFixed(2)}s pause (trailing ${trailingSilence.toFixed(2)}s + leading ${leadingSilence.toFixed(2)}s)`,
            edge: 'join',
            segmentIndex: i,
            segmentLabel: `${seg.label} -> ${next.label}`,
            severity: 'WARN',
            timestampSec: seg.end,
          });
        }

        const t1 = cleanToken(lastWord.w);
        const t2 = cleanToken(firstNext.w);
        if (t1.length > 0 && t1 === t2) {
          const sameWordInstance = Math.abs(lastWord.s - firstNext.s) < 0.01;
          issues.push({
            code: 'doubled_word',
            detail: sameWordInstance
              ? `word "${lastWord.w}" at ${lastWord.s.toFixed(3)}s is duplicated across cut join`
              : `repeated boundary word "${lastWord.w}" across cut join (${lastWord.e.toFixed(2)}s -> ${firstNext.s.toFixed(2)}s)`,
            edge: 'join',
            segmentIndex: i,
            segmentLabel: `${seg.label} -> ${next.label}`,
            severity: sameWordInstance ? 'FAIL' : 'WARN',
            timestampSec: seg.end,
          });
        }
      }
    }
  }

  const failCount = issues.filter((i) => i.severity === 'FAIL').length;
  const warnCount = issues.filter((i) => i.severity === 'WARN').length;
  const status: AuditStatus = failCount > 0 ? 'FAIL' : warnCount > 0 ? 'WARN' : 'PASS';

  return {
    issues,
    segmentCount: segments.length,
    status,
    summary: { fail: failCount, warn: warnCount },
  };
}

export function formatCutAuditMarkdown(result: CutAuditResult): string {
  const lines = [
    '# Cut Boundary Audit',
    '',
    `- Status: **${result.status}**`,
    `- Segments audited: ${result.segmentCount}`,
    `- FAIL: ${result.summary.fail}`,
    `- WARN: ${result.summary.warn}`,
    '',
    '## Findings',
    '',
    '| Severity | Code | Segment | Timestamp (s) | Detail |',
    '| --- | --- | --- | --- | --- |',
    ...(result.issues.length > 0
      ? result.issues.map(
          (i) =>
            `| ${i.severity} | ${i.code} | ${i.segmentLabel} | ${i.timestampSec.toFixed(3)} | ${i.detail} |`
        )
      : ['| PASS | none | all | - | All cut edges clear word boundaries and pause limits |']),
    '',
  ];
  return lines.join('\n');
}

function main(): void {
  const edlPath = arg('edl');
  const wordsPath = arg('words');
  if (!edlPath || !wordsPath) fail('--edl <file> and --words <words.json> are required');
  if (!existsSync(resolve(edlPath))) fail(`edl not found: ${edlPath}`);
  if (!existsSync(resolve(wordsPath))) fail(`words file not found: ${wordsPath}`);

  const segments = extractSegmentsFromPlan(JSON.parse(readFileSync(resolve(edlPath), 'utf8')));
  if (segments.length === 0) fail('no segments found in --edl input');

  const parsedWords = normalizeWords(JSON.parse(readFileSync(resolve(wordsPath), 'utf8')));
  let silences = parsedWords.silences;
  const silencesPath = arg('silences');
  if (silencesPath) {
    if (!existsSync(resolve(silencesPath))) fail(`silences file not found: ${silencesPath}`);
    const extra = JSON.parse(readFileSync(resolve(silencesPath), 'utf8')) as unknown;
    const list = Array.isArray(extra) ? extra : [];
    silences = [
      ...silences,
      ...list
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map((s) => ({ end: Number(s.end ?? s.e), start: Number(s.start ?? s.s) }))
        .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start),
    ];
  }

  const result = auditCuts(segments, parsedWords.words, silences, {
    clippedEdgeSec: arg('clipped-sec') ? Number(arg('clipped-sec')) : undefined,
    maxJoinPauseSec: arg('max-pause-sec') ? Number(arg('max-pause-sec')) : undefined,
    midWordToleranceSec: arg('mid-word-tol') ? Number(arg('mid-word-tol')) : undefined,
  });

  const outDir = arg('out');
  if (outDir) {
    const resolvedOut = resolve(outDir);
    mkdirSync(resolvedOut, { recursive: true });
    writeFileSync(join(resolvedOut, 'cut-audit.json'), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(join(resolvedOut, 'cut-audit.md'), formatCutAuditMarkdown(result));
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.status === 'FAIL') process.exit(1);
}

if (import.meta.main) {
  main();
}
