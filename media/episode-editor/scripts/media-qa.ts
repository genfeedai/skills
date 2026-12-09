#!/usr/bin/env bun
/**
 * media-qa: unified episode and clip QA gate.
 * Supports --dry-run (deterministic package, privacy regex, safe-zone, chapter
 * and pre-measured audio checks) or live probe via ffprobe/ffmpeg + optional
 * tesseract frame OCR privacy sweep. Emits qa-report.json + qa-report.md.
 * Exits 1 on FAIL. No API calls, no npm packages.
 *
 *   bun run scripts/media-qa.ts --package package.json [--media video.mp4] \
 *     [--ocr-text ocr.txt] [--out out/qa] [--dry-run] [--scan-frames]
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export interface SafeBox {
  xMax: number;
  xMin: number;
  yMax: number;
  yMin: number;
}

export interface RectBox {
  h: number;
  w: number;
  x: number;
  y: number;
}

export interface QaPackageSpec {
  allowedEmails?: string[];
  audioTarget?: {
    maxSideDb?: number;
    targetLufs?: number;
    toleranceLufs?: number;
    truePeakDbtp?: number;
  };
  canvas?: [number, number];
  captionBox?: SafeBox;
  chapters?: string | Array<{ seconds?: number; timestamp?: string; title: string }>;
  description?: string;
  durationSec?: number;
  format?: 'landscape_16x9' | 'vertical_9x16';
  measuredAudio?: {
    integratedLufs?: number | null;
    sideDb?: number | null;
    truePeakDbfs?: number | null;
  };
  safeZone?: SafeBox;
  signatureBox?: RectBox;
  title?: string;
  transcriptText?: string;
}

export type QaStatus = 'FAIL' | 'PASS' | 'WARN';

export interface QaCheck {
  detail: string;
  id: string;
  status: QaStatus;
}

export interface PrivacyMatch {
  kind: string;
  redacted: string;
}

export interface QaReport {
  checks: QaCheck[];
  dryRun: boolean;
  privacyMatches: PrivacyMatch[];
  status: QaStatus;
  summary: {
    fail: number;
    pass: number;
    warn: number;
  };
}

const SECRET_PATTERNS: Array<{ kind: string; regex: RegExp }> = [
  { kind: 'api_key', regex: /\b(?:sk|pk|rk)_(?:live|test|proj)_[A-Za-z0-9_-]{12,}\b/g },
  { kind: 'api_key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/g },
  { kind: 'github_token', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'slack_token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  {
    kind: 'jwt_token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: 'env_secret',
    regex:
      /\b(?:DATABASE_URL|API_KEY|SECRET_KEY|AUTH_TOKEN|PRIVATE_KEY|ACCESS_TOKEN|PASSWORD)\s*=\s*[^\s'"]{4,}/g,
  },
  { kind: 'local_home_path', regex: /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\/[^\s'"]*/g },
  { kind: 'email', regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`media-qa: ${message}\n`);
  process.exit(1);
}

function redact(raw: string): string {
  if (raw.length <= 8) return '***';
  return `${raw.slice(0, 4)}***${raw.slice(-2)}`;
}

export function scanPrivacySecrets(text: string, allowedEmails: string[] = []): PrivacyMatch[] {
  const allowed = new Set(allowedEmails.map((e) => e.toLowerCase()));
  const matches: PrivacyMatch[] = [];
  for (const { kind, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    for (const hit of text.matchAll(regex)) {
      const val = hit[0];
      if (!val) continue;
      if (kind === 'email' && allowed.has(val.toLowerCase())) continue;
      matches.push({ kind, redacted: redact(val) });
    }
  }
  return matches;
}

export function checkTitleLength(
  title: string | undefined,
  format: 'landscape_16x9' | 'vertical_9x16' = 'landscape_16x9'
): QaCheck {
  if (!title || !title.trim()) {
    return { detail: 'title is empty', id: 'title_length', status: 'FAIL' };
  }
  const len = title.trim().length;
  if (len > 100) {
    return {
      detail: `title is ${len} chars (exceeds YouTube 100-char hard limit)`,
      id: 'title_length',
      status: 'FAIL',
    };
  }
  const [minRec, maxRec] = format === 'vertical_9x16' ? [35, 60] : [45, 75];
  if (len < minRec || len > maxRec) {
    return {
      detail: `title is ${len} chars (recommended ${minRec}-${maxRec} for ${format})`,
      id: 'title_length',
      status: 'WARN',
    };
  }
  return {
    detail: `title length ${len} chars within ${minRec}-${maxRec}`,
    id: 'title_length',
    status: 'PASS',
  };
}

export function checkSafeZoneCompliance(spec: {
  canvas?: [number, number];
  captionBox?: SafeBox;
  safeZone?: SafeBox;
  signatureBox?: RectBox;
}): QaCheck {
  const [w, h] = spec.canvas ?? [1080, 1920];
  const violations: string[] = [];

  if (spec.captionBox) {
    const c = spec.captionBox;
    if (
      c.xMin < 0 ||
      c.yMin < 0 ||
      c.xMax > w ||
      c.yMax > h ||
      c.xMax <= c.xMin ||
      c.yMax <= c.yMin
    ) {
      violations.push('captionBox exceeds canvas bounds');
    } else if (spec.safeZone) {
      const z = spec.safeZone;
      if (c.xMin < z.xMin || c.xMax > z.xMax || c.yMin < z.yMin || c.yMax > z.yMax) {
        violations.push('captionBox extends outside format safeZone');
      }
    }
  }

  if (spec.signatureBox) {
    const s = spec.signatureBox;
    const x2 = s.x + s.w;
    const y2 = s.y + s.h;
    if (s.x < 0 || s.y < 0 || x2 > w || y2 > h || s.w <= 0 || s.h <= 0) {
      violations.push('signatureBox exceeds canvas bounds');
    } else if (spec.safeZone) {
      const z = spec.safeZone;
      if (s.x < z.xMin || x2 > z.xMax || s.y < z.yMin || y2 > z.yMax) {
        violations.push('signatureBox extends outside format safeZone');
      }
    }
  }

  if (violations.length > 0) {
    return { detail: violations.join('; '), id: 'safe_zone', status: 'FAIL' };
  }
  return {
    detail: 'caption and signature boxes fit inside canvas and safeZone',
    id: 'safe_zone',
    status: 'PASS',
  };
}

function parseTimestamp(ts: string): number {
  const parts = ts.trim().split(':').map(Number);
  if (parts.length < 2 || parts.some((p) => Number.isNaN(p))) {
    throw new Error(`bad chapter timestamp "${ts}"`);
  }
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

export function checkChapterMonotonicity(
  chaptersInput: QaPackageSpec['chapters'],
  durationSec?: number
): QaCheck {
  if (!chaptersInput) {
    return { detail: 'no chapters supplied (skipped)', id: 'chapters', status: 'PASS' };
  }
  const entries: Array<{ seconds: number; title: string }> = [];
  if (typeof chaptersInput === 'string') {
    for (const rawLine of chaptersInput.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/.exec(line);
      if (!match?.[1] || !match[2]) {
        return { detail: `malformed chapter line: "${line}"`, id: 'chapters', status: 'FAIL' };
      }
      entries.push({ seconds: parseTimestamp(match[1]), title: match[2].trim() });
    }
  } else {
    for (const ch of chaptersInput) {
      const sec = ch.seconds ?? (ch.timestamp ? parseTimestamp(ch.timestamp) : Number.NaN);
      if (!Number.isFinite(sec)) {
        return {
          detail: `chapter "${ch.title}" missing valid timestamp`,
          id: 'chapters',
          status: 'FAIL',
        };
      }
      entries.push({ seconds: sec, title: ch.title });
    }
  }

  if (entries.length === 0) {
    return { detail: 'chapters list is empty', id: 'chapters', status: 'FAIL' };
  }
  if (entries[0]?.seconds !== 0) {
    return {
      detail: `first chapter starts at ${entries[0]?.seconds}s (must be 00:00)`,
      id: 'chapters',
      status: 'FAIL',
    };
  }
  let shortChapterWarn: string | null = null;
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1];
    const cur = entries[i];
    if (!prev || !cur) continue;
    if (cur.seconds <= prev.seconds) {
      return {
        detail: `chapters are not strictly monotonic at "${cur.title}" (${cur.seconds}s <= ${prev.seconds}s)`,
        id: 'chapters',
        status: 'FAIL',
      };
    }
    if (cur.seconds - prev.seconds < 10) {
      shortChapterWarn = `chapter "${prev.title}" is ${cur.seconds - prev.seconds}s (< 10s YouTube minimum)`;
    }
  }
  const last = entries[entries.length - 1];
  if (durationSec !== undefined && last && last.seconds >= durationSec) {
    return {
      detail: `last chapter starts at ${last.seconds}s >= video duration ${durationSec.toFixed(1)}s`,
      id: 'chapters',
      status: 'FAIL',
    };
  }
  if (entries.length < 3) {
    return {
      detail: `only ${entries.length} chapters (YouTube requires >= 3)`,
      id: 'chapters',
      status: 'WARN',
    };
  }
  if (shortChapterWarn) {
    return { detail: shortChapterWarn, id: 'chapters', status: 'WARN' };
  }
  return {
    detail: `${entries.length} monotonic chapters starting at 00:00`,
    id: 'chapters',
    status: 'PASS',
  };
}

export function checkAudioThresholds(
  measured: QaPackageSpec['measuredAudio'],
  target: QaPackageSpec['audioTarget'] = {}
): QaCheck {
  if (!measured || (measured.integratedLufs == null && measured.truePeakDbfs == null)) {
    return {
      detail: 'no audio measurements supplied (skipped)',
      id: 'audio_loudness',
      status: 'WARN',
    };
  }
  const targetLufs = target.targetLufs ?? -14;
  const tol = target.toleranceLufs ?? 1.5;
  const targetTp = target.truePeakDbtp ?? -1.5;
  const maxSideDb = target.maxSideDb ?? -24;

  const fails: string[] = [];
  const warns: string[] = [];

  if (typeof measured.integratedLufs === 'number') {
    const diff = Math.abs(measured.integratedLufs - targetLufs);
    if (diff > tol + 1.0) {
      fails.push(
        `integrated ${measured.integratedLufs} LUFS deviates >${(tol + 1).toFixed(1)} LU from ${targetLufs}`
      );
    } else if (diff > tol) {
      warns.push(`integrated ${measured.integratedLufs} LUFS outside ${targetLufs} ±${tol} LU`);
    }
  }

  if (typeof measured.truePeakDbfs === 'number') {
    if (measured.truePeakDbfs > -1.0) {
      fails.push(`true peak ${measured.truePeakDbfs} dBTP exceeds -1.0 dBTP ceiling`);
    } else if (measured.truePeakDbfs > targetTp) {
      warns.push(`true peak ${measured.truePeakDbfs} dBTP slightly above target ${targetTp} dBTP`);
    }
  }

  if (typeof measured.sideDb === 'number' && measured.sideDb > maxSideDb) {
    warns.push(`stereo side level ${measured.sideDb} dB > ${maxSideDb} dB (check L-R balance)`);
  }

  if (fails.length > 0) return { detail: fails.join('; '), id: 'audio_loudness', status: 'FAIL' };
  if (warns.length > 0) return { detail: warns.join('; '), id: 'audio_loudness', status: 'WARN' };
  return {
    detail: `audio within targets (LUFS=${measured.integratedLufs ?? 'n/a'}, TP=${measured.truePeakDbfs ?? 'n/a'} dBTP, sideDb=${measured.sideDb ?? 'n/a'})`,
    id: 'audio_loudness',
    status: 'PASS',
  };
}

export function runMediaQa(
  pkg: QaPackageSpec,
  options: { dryRun: boolean; ocrText?: string } = { dryRun: true }
): QaReport {
  const checks: QaCheck[] = [];

  const textCorpus = [
    pkg.title ?? '',
    pkg.description ?? '',
    pkg.transcriptText ?? '',
    options.ocrText ?? '',
  ].join('\n');
  const privacyMatches = scanPrivacySecrets(textCorpus, pkg.allowedEmails ?? []);
  if (privacyMatches.length > 0) {
    const kinds = [...new Set(privacyMatches.map((m) => m.kind))].join(', ');
    checks.push({
      detail: `found ${privacyMatches.length} potential secret/PII match(es): ${kinds}`,
      id: 'privacy_secrets',
      status: 'FAIL',
    });
  } else {
    checks.push({
      detail: 'no API keys, .env secrets, emails or home paths detected',
      id: 'privacy_secrets',
      status: 'PASS',
    });
  }

  if (pkg.title !== undefined) {
    checks.push(checkTitleLength(pkg.title, pkg.format ?? 'landscape_16x9'));
  }

  if (pkg.captionBox || pkg.signatureBox || pkg.safeZone) {
    checks.push(
      checkSafeZoneCompliance({
        canvas: pkg.canvas ?? (pkg.format === 'vertical_9x16' ? [1080, 1920] : [1920, 1080]),
        captionBox: pkg.captionBox,
        safeZone: pkg.safeZone,
        signatureBox: pkg.signatureBox,
      })
    );
  }

  if (pkg.chapters !== undefined) {
    checks.push(checkChapterMonotonicity(pkg.chapters, pkg.durationSec));
  }

  checks.push(checkAudioThresholds(pkg.measuredAudio, pkg.audioTarget));

  const failCount = checks.filter((c) => c.status === 'FAIL').length;
  const warnCount = checks.filter((c) => c.status === 'WARN').length;
  const passCount = checks.filter((c) => c.status === 'PASS').length;
  const status: QaStatus = failCount > 0 ? 'FAIL' : warnCount > 0 ? 'WARN' : 'PASS';

  return {
    checks,
    dryRun: options.dryRun,
    privacyMatches,
    status,
    summary: { fail: failCount, pass: passCount, warn: warnCount },
  };
}

export function formatQaReportMarkdown(report: QaReport): string {
  const lines = [
    '# Media QA Report',
    '',
    `- Status: **${report.status}**`,
    `- Mode: ${report.dryRun ? 'dry-run' : 'live-probe'}`,
    `- PASS: ${report.summary.pass} | WARN: ${report.summary.warn} | FAIL: ${report.summary.fail}`,
    '',
    '## Checks',
    '',
    '| Check | Status | Detail |',
    '| --- | --- | --- |',
    ...report.checks.map((c) => `| ${c.id} | ${c.status} | ${c.detail} |`),
    '',
  ];
  if (report.privacyMatches.length > 0) {
    lines.push('## Redacted Privacy Findings', '');
    for (const m of report.privacyMatches) {
      lines.push(`- \`${m.kind}\`: \`${m.redacted}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function probeLiveMedia(mediaFile: string): {
  durationSec?: number;
  integratedLufs: number | null;
  sideDb: number | null;
  truePeakDbfs: number | null;
} {
  const probeRes = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mediaFile],
    { encoding: 'utf8' }
  );
  const durationSec = probeRes.status === 0 ? Number(probeRes.stdout.trim()) : undefined;

  const loud = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', mediaFile, '-af', 'ebur128=peak=true', '-f', 'null', '-'],
    { encoding: 'utf8' }
  );
  const summary = loud.stderr.slice(loud.stderr.lastIndexOf('Summary:'));
  const integrated = /I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1];
  const peak = /Peak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1];

  const side = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-i',
      mediaFile,
      '-af',
      'pan=mono|c0=0.5*c0-0.5*c1,volumedetect',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8' }
  );
  const sideMatch = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(side.stderr)?.[1];

  return {
    durationSec: durationSec && Number.isFinite(durationSec) ? durationSec : undefined,
    integratedLufs: integrated ? Number(integrated) : null,
    sideDb: sideMatch ? Number(sideMatch) : null,
    truePeakDbfs: peak ? Number(peak) : null,
  };
}

function scanFramesWithTesseract(mediaFile: string): string {
  const hasTesseract = spawnSync('tesseract', ['--version'], { stdio: 'ignore' }).status === 0;
  if (!hasTesseract) return '';
  const tmp = mkdtempSync(join(tmpdir(), 'media-qa-ocr-'));
  try {
    spawnSync('ffmpeg', [
      '-hide_banner',
      '-v',
      'error',
      '-i',
      mediaFile,
      '-vf',
      'fps=1/10',
      join(tmp, 'f-%04d.png'),
    ]);
    const chunks: string[] = [];
    for (const file of readdirSync(tmp)
      .filter((f) => f.endsWith('.png'))
      .sort()) {
      const ocr = spawnSync('tesseract', [join(tmp, file), 'stdout', '--psm', '6'], {
        encoding: 'utf8',
      });
      if (ocr.status === 0 && ocr.stdout) chunks.push(ocr.stdout);
    }
    return chunks.join('\n');
  } finally {
    rmSync(tmp, { force: true, recursive: true });
  }
}

function main(): void {
  const pkgPath = arg('package');
  if (!pkgPath) fail('--package <package.json> is required');
  if (!existsSync(resolve(pkgPath))) fail(`package file not found: ${pkgPath}`);

  const pkg = JSON.parse(readFileSync(resolve(pkgPath), 'utf8')) as QaPackageSpec;
  const dryRun = process.argv.includes('--dry-run');
  let ocrText = '';
  const ocrPath = arg('ocr-text');
  if (ocrPath) {
    if (!existsSync(resolve(ocrPath))) fail(`ocr text file not found: ${ocrPath}`);
    ocrText = readFileSync(resolve(ocrPath), 'utf8');
  }

  const mediaArg = arg('media');
  if (!dryRun && mediaArg) {
    const resolvedMedia = resolve(mediaArg);
    if (!existsSync(resolvedMedia)) fail(`media file not found: ${mediaArg}`);
    const probed = probeLiveMedia(resolvedMedia);
    pkg.measuredAudio = {
      integratedLufs: probed.integratedLufs,
      sideDb: probed.sideDb,
      truePeakDbfs: probed.truePeakDbfs,
    };
    if (probed.durationSec) pkg.durationSec = probed.durationSec;
    if (process.argv.includes('--scan-frames')) {
      ocrText = `${ocrText}\n${scanFramesWithTesseract(resolvedMedia)}`;
    }
  }

  const report = runMediaQa(pkg, { dryRun, ocrText });
  const outDir = arg('out');
  if (outDir) {
    const resolvedOut = resolve(outDir);
    mkdirSync(resolvedOut, { recursive: true });
    writeFileSync(join(resolvedOut, 'qa-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(resolvedOut, 'qa-report.md'), formatQaReportMarkdown(report));
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.status === 'FAIL') process.exit(1);
}

if (import.meta.main) {
  main();
}
