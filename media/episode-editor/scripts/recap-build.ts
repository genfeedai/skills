#!/usr/bin/env bun
/**
 * recap-build: declarative chapter-by-chapter 16:9 recap plan validator and
 * FFmpeg builder with multi-range cuts, optional B-roll overlays/cutaways,
 * optional signature mark, voice chain, flat music bed, 2-pass -14 LUFS
 * mastering, auto-computed chapters.txt and optional 720p review proxy.
 * No API calls, no npm packages.
 *
 *   bun run scripts/recap-build.ts --plan recap-plan.json --out out/recap \
 *     [--dry-run] [--review-proxy]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface BrollOverlay {
  duration: number;
  file: string;
  mode?: 'cutaway' | 'pip';
  pipBox?: { h: number; w: number; x: number; y: number };
  /** Offset in seconds from the start of the chapter in the edited timeline. */
  startOffset: number;
}

export interface ChapterSegment {
  end: number | string;
  start: number | string;
}

export interface RecapChapter {
  broll?: BrollOverlay[];
  id?: string;
  segments: ChapterSegment[];
  title: string;
}

export interface RecapSignature {
  anchor?: 'center' | 'top-left';
  file: string;
  insetXRatio?: number;
  insetYRatio?: number;
  position?: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
  sizePx?: number;
  sizeRatio?: number;
  x?: number;
  y?: number;
}

export interface RecapAudioConfig {
  lra?: number;
  musicBed?: {
    db?: number;
    fadeInSec?: number;
    fadeOutSec?: number;
    file: string;
    offsetSec?: number;
  };
  segmentFadeMs?: number;
  targetLufs?: number;
  truePeakDbtp?: number;
  twoPass?: boolean;
  voiceChain?: boolean;
}

export interface RecapPlan {
  audio?: RecapAudioConfig;
  chapters: RecapChapter[];
  fps?: number;
  height?: number;
  outputName?: string;
  signature?: RecapSignature;
  source: string;
  title: string;
  width?: number;
}

export interface ComputedChapter {
  durationSec: number;
  startSec: number;
  timestamp: string;
  title: string;
}

export interface PlanValidationResult {
  errors: string[];
  valid: boolean;
  warnings: string[];
}

export interface LoudnormStats {
  inputI: string;
  inputLra: string;
  inputThresh: string;
  inputTp: string;
  targetOffset: string;
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`recap-build: ${message}\n`);
  process.exit(1);
}

export function toSeconds(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`bad time "${value}"`);
    return value;
  }
  const parts = value.split(':').map(Number);
  if (parts.some((p) => Number.isNaN(p))) throw new Error(`bad time "${value}"`);
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

export function formatYouTubeTimestamp(seconds: number, forceHours = false): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0 || forceHours) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function validateRecapPlan(plan: RecapPlan): PlanValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!plan.title || !plan.title.trim()) errors.push('plan.title is required');
  if (!plan.source || !plan.source.trim()) errors.push('plan.source is required');
  if (!Array.isArray(plan.chapters) || plan.chapters.length === 0) {
    errors.push('plan.chapters must contain at least one chapter');
    return { errors, valid: false, warnings };
  }

  if (plan.chapters.length < 3) {
    warnings.push('YouTube chapter markers require at least 3 chapters');
  }

  let totalDuration = 0;
  for (let cIdx = 0; cIdx < plan.chapters.length; cIdx++) {
    const ch = plan.chapters[cIdx];
    if (!ch) continue;
    if (!ch.title || !ch.title.trim()) errors.push(`chapter ${cIdx + 1}: missing title`);
    if (!Array.isArray(ch.segments) || ch.segments.length === 0) {
      errors.push(`chapter ${cIdx + 1} (${ch.title}): requires at least one segment`);
      continue;
    }
    let chDur = 0;
    for (let sIdx = 0; sIdx < ch.segments.length; sIdx++) {
      const seg = ch.segments[sIdx];
      if (!seg) continue;
      let s: number;
      let e: number;
      try {
        s = toSeconds(seg.start);
        e = toSeconds(seg.end);
      } catch {
        errors.push(`chapter ${cIdx + 1} segment ${sIdx + 1}: invalid timestamp`);
        continue;
      }
      if (s < 0 || e <= s) {
        errors.push(
          `chapter ${cIdx + 1} segment ${sIdx + 1}: end (${e}) must be greater than start (${s})`
        );
      } else {
        chDur += e - s;
      }
    }
    if (chDur > 0 && chDur < 10) {
      warnings.push(
        `chapter ${cIdx + 1} (${ch.title}): duration ${chDur.toFixed(1)}s is below YouTube 10s minimum`
      );
    }
    for (const b of ch.broll ?? []) {
      if (!b.file) errors.push(`chapter ${cIdx + 1}: broll missing file`);
      if (b.startOffset < 0 || b.duration <= 0) {
        errors.push(`chapter ${cIdx + 1}: invalid broll window (${b.startOffset}, ${b.duration})`);
      } else if (b.startOffset + b.duration > chDur + 0.05) {
        warnings.push(
          `chapter ${cIdx + 1}: broll extends beyond chapter duration (${chDur.toFixed(1)}s)`
        );
      }
    }
    totalDuration += chDur;
  }

  if (totalDuration <= 0) errors.push('total recap duration must be positive');

  const lufs = plan.audio?.targetLufs ?? -14;
  if (lufs > -6 || lufs < -30) {
    errors.push(`audio.targetLufs (${lufs}) is outside reasonable range [-30, -6]`);
  }
  const tp = plan.audio?.truePeakDbtp ?? -1.5;
  if (tp > 0 || tp < -6) {
    errors.push(`audio.truePeakDbtp (${tp}) is outside reasonable range [-6, 0]`);
  }

  return { errors, valid: errors.length === 0, warnings };
}

export function computeYouTubeChapters(plan: RecapPlan): {
  chapters: ComputedChapter[];
  chaptersTxt: string;
  totalDurationSec: number;
} {
  let cursor = 0;
  const raw: Array<{ durationSec: number; startSec: number; title: string }> = [];
  for (const ch of plan.chapters) {
    const chDur = ch.segments.reduce(
      (sum, seg) => sum + (toSeconds(seg.end) - toSeconds(seg.start)),
      0
    );
    raw.push({ durationSec: Math.round(chDur * 1000) / 1000, startSec: cursor, title: ch.title });
    cursor += chDur;
  }
  const forceHours = cursor >= 3600;
  const chapters: ComputedChapter[] = raw.map((r) => ({
    durationSec: r.durationSec,
    startSec: Math.round(r.startSec * 1000) / 1000,
    timestamp: formatYouTubeTimestamp(r.startSec, forceHours),
    title: r.title,
  }));
  const chaptersTxt = `${chapters.map((c) => `${c.timestamp} ${c.title}`).join('\n')}\n`;
  return {
    chapters,
    chaptersTxt,
    totalDurationSec: Math.round(cursor * 1000) / 1000,
  };
}

export function buildRecapFilterGraph(
  plan: RecapPlan,
  loudnormFilter: string
): {
  extraInputArgs: string[];
  filterComplex: string;
  totalDurationSec: number;
} {
  const width = plan.width ?? 1920;
  const height = plan.height ?? 1080;
  const fps = plan.fps ?? 30;
  const microFadeSec = Math.max(0, (plan.audio?.segmentFadeMs ?? 18) / 1000);

  const flatSegments: Array<{ end: number; start: number }> = [];
  const timedBrolls: Array<{ broll: BrollOverlay; timelineStart: number }> = [];

  let chapterCursor = 0;
  for (const ch of plan.chapters) {
    for (const b of ch.broll ?? []) {
      timedBrolls.push({ broll: b, timelineStart: chapterCursor + b.startOffset });
    }
    for (const seg of ch.segments) {
      const start = toSeconds(seg.start);
      const end = toSeconds(seg.end);
      flatSegments.push({ end, start });
      chapterCursor += end - start;
    }
  }
  const totalDurationSec = chapterCursor;

  const filters: string[] = [];
  for (let i = 0; i < flatSegments.length; i++) {
    const seg = flatSegments[i];
    if (!seg) continue;
    const len = seg.end - seg.start;
    filters.push(
      `[0:v]trim=start=${seg.start.toFixed(3)}:end=${seg.end.toFixed(3)},setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},setsar=1[v${i}]`
    );
    const aParts = [
      `atrim=start=${seg.start.toFixed(3)}:end=${seg.end.toFixed(3)}`,
      'asetpts=PTS-STARTPTS',
    ];
    if (flatSegments.length > 1 && microFadeSec > 0) {
      const safeFade = Math.min(microFadeSec, len / 3);
      if (i > 0) aParts.push(`afade=t=in:st=0:d=${safeFade.toFixed(3)}`);
      if (i < flatSegments.length - 1) {
        aParts.push(
          `afade=t=out:st=${Math.max(0, len - safeFade).toFixed(3)}:d=${safeFade.toFixed(3)}`
        );
      }
    }
    filters.push(`[0:a]${aParts.join(',')}[a${i}]`);
  }

  let curVideo = 'v0';
  let curAudio = 'a0';
  if (flatSegments.length > 1) {
    const inputs = flatSegments.map((_, i) => `[v${i}][a${i}]`).join('');
    filters.push(`${inputs}concat=n=${flatSegments.length}:v=1:a=1[vcat][acat]`);
    curVideo = 'vcat';
    curAudio = 'acat';
  }

  const extraInputArgs: string[] = [];
  let inputIdx = 1;

  for (let bIdx = 0; bIdx < timedBrolls.length; bIdx++) {
    const item = timedBrolls[bIdx];
    if (!item) continue;
    extraInputArgs.push('-i', item.broll.file);
    const t0 = item.timelineStart.toFixed(3);
    const t1 = (item.timelineStart + item.broll.duration).toFixed(3);
    const bLabel = `broll${bIdx}`;
    const outLabel = `vb${bIdx}`;
    if (item.broll.mode === 'pip' && item.broll.pipBox) {
      const box = item.broll.pipBox;
      filters.push(
        `[${inputIdx}:v]trim=0:${item.broll.duration.toFixed(3)},setpts=PTS-STARTPTS+${t0}/TB,scale=${box.w}:${box.h},setsar=1[${bLabel}]`
      );
      filters.push(
        `[${curVideo}][${bLabel}]overlay=${box.x}:${box.y}:enable='between(t,${t0},${t1})':eof_action=pass[${outLabel}]`
      );
    } else {
      filters.push(
        `[${inputIdx}:v]trim=0:${item.broll.duration.toFixed(3)},setpts=PTS-STARTPTS+${t0}/TB,scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1[${bLabel}]`
      );
      filters.push(
        `[${curVideo}][${bLabel}]overlay=0:0:enable='between(t,${t0},${t1})':eof_action=pass[${outLabel}]`
      );
    }
    curVideo = outLabel;
    inputIdx++;
  }

  if (plan.signature?.file) {
    extraInputArgs.push('-i', plan.signature.file);
    const sig = plan.signature;
    const sizePx = Math.max(16, Math.round(sig.sizePx ?? (sig.sizeRatio ?? 0.075) * width));
    const insetX = Math.round((sig.insetXRatio ?? 0.05) * width);
    const insetY = Math.round((sig.insetYRatio ?? 0.0889) * height);
    let x: number;
    let y: number;
    if (sig.x !== undefined && sig.y !== undefined) {
      x = sig.anchor === 'center' ? Math.round(sig.x - sizePx / 2) : Math.round(sig.x);
      y = sig.anchor === 'center' ? Math.round(sig.y - sizePx / 2) : Math.round(sig.y);
    } else {
      x =
        sig.position === 'top-left' || sig.position === 'bottom-left'
          ? insetX
          : width - insetX - sizePx;
      y =
        sig.position === 'bottom-left' || sig.position === 'bottom-right'
          ? height - insetY - sizePx
          : insetY;
    }
    filters.push(`[${inputIdx}:v]scale=${sizePx}:-1[sig]`);
    filters.push(`[${curVideo}][sig]overlay=${x}:${y}:format=auto[vout]`);
    curVideo = 'vout';
    inputIdx++;
  } else {
    filters.push(`[${curVideo}]null[vout]`);
    curVideo = 'vout';
  }

  const speechFilters: string[] = [];
  if (plan.audio?.voiceChain) {
    speechFilters.push(
      'highpass=f=80',
      'loudnorm=I=-19:TP=-2:LRA=11',
      'acompressor=threshold=-18dB:ratio=2.2:attack=5:release=80:makeup=1',
      'deesser'
    );
  }
  filters.push(
    `[${curAudio}]${speechFilters.length > 0 ? `${speechFilters.join(',')},` : ''}anull[aspeech]`
  );

  if (plan.audio?.musicBed?.file) {
    const mb = plan.audio.musicBed;
    const db = mb.db ?? -40;
    const fadeIn = mb.fadeInSec ?? 0.5;
    const fadeOut = mb.fadeOutSec ?? 1.0;
    const offset = mb.offsetSec ?? 0;
    extraInputArgs.push('-stream_loop', '-1', '-ss', String(offset), '-i', mb.file);
    const fadeOutStart = Math.max(0, totalDurationSec - fadeOut).toFixed(3);
    filters.push(
      `[${inputIdx}:a]atrim=0:${totalDurationSec.toFixed(3)},asetpts=PTS-STARTPTS,volume=${db}dB,afade=t=in:st=0:d=${fadeIn.toFixed(3)},afade=t=out:st=${fadeOutStart}:d=${fadeOut.toFixed(3)}[amusic]`
    );
    filters.push(
      `[aspeech][amusic]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,${loudnormFilter}[aout]`
    );
    inputIdx++;
  } else {
    filters.push(`[aspeech]${loudnormFilter}[aout]`);
  }

  return {
    extraInputArgs,
    filterComplex: filters.join(';'),
    totalDurationSec,
  };
}

export function buildRecapCommands(
  plan: RecapPlan,
  outDir: string,
  options: { measured?: LoudnormStats; reviewProxy?: boolean } = {}
): {
  masterFile: string;
  pass1Args: string[];
  pass2Args: string[];
  proxyArgs?: string[];
  proxyFile?: string;
} {
  const targetLufs = plan.audio?.targetLufs ?? -14;
  const truePeak = plan.audio?.truePeakDbtp ?? -1.5;
  const lra = plan.audio?.lra ?? 11;
  const baseLoudnorm = `loudnorm=I=${targetLufs}:TP=${truePeak}:LRA=${lra}`;
  const pass1Filter = `${baseLoudnorm}:print_format=json`;
  const pass2Filter = options.measured
    ? `${baseLoudnorm}:measured_I=${options.measured.inputI}:measured_TP=${options.measured.inputTp}:measured_LRA=${options.measured.inputLra}:measured_thresh=${options.measured.inputThresh}:offset=${options.measured.targetOffset}:linear=true:print_format=summary`
    : baseLoudnorm;

  const g1 = buildRecapFilterGraph(plan, pass1Filter);
  const g2 = buildRecapFilterGraph(plan, pass2Filter);
  const baseName = (plan.outputName ?? 'recap').replace(/\.mp4$/, '');
  const masterFile = join(outDir, `${baseName}.mp4`);

  const pass1Args = [
    '-hide_banner',
    '-nostats',
    '-i',
    plan.source,
    ...g1.extraInputArgs,
    '-filter_complex',
    g1.filterComplex,
    '-map',
    '[aout]',
    '-vn',
    '-f',
    'null',
    '-',
  ];

  const pass2Args = [
    '-hide_banner',
    '-v',
    'error',
    '-y',
    '-i',
    plan.source,
    ...g2.extraInputArgs,
    '-filter_complex',
    g2.filterComplex,
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-movflags',
    '+faststart',
    masterFile,
  ];

  let proxyFile: string | undefined;
  let proxyArgs: string[] | undefined;
  if (options.reviewProxy) {
    proxyFile = join(outDir, `${baseName}.proxy.mp4`);
    proxyArgs = [
      '-hide_banner',
      '-v',
      'error',
      '-y',
      '-i',
      masterFile,
      '-vf',
      'scale=1280:720',
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      proxyFile,
    ];
  }

  return { masterFile, pass1Args, pass2Args, proxyArgs, proxyFile };
}

function parseLoudnormStats(stderr: string): LoudnormStats | null {
  const match = /\{[\s\S]*"input_i"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stderr);
  if (!match) return null;
  try {
    const p = JSON.parse(match[0]) as Record<string, string>;
    if (!p.input_i || !p.input_tp || !p.input_lra || !p.input_thresh || !p.target_offset)
      return null;
    return {
      inputI: p.input_i,
      inputLra: p.input_lra,
      inputThresh: p.input_thresh,
      inputTp: p.input_tp,
      targetOffset: p.target_offset,
    };
  } catch {
    return null;
  }
}

function main(): void {
  const planPath = arg('plan');
  if (!planPath) fail('--plan <recap-plan.json> is required');
  if (!existsSync(resolve(planPath))) fail(`plan not found: ${planPath}`);

  const plan = JSON.parse(readFileSync(resolve(planPath), 'utf8')) as RecapPlan;
  const validation = validateRecapPlan(plan);
  if (!validation.valid) {
    fail(`invalid recap plan:\n  - ${validation.errors.join('\n  - ')}`);
  }

  const outDir = resolve(arg('out') ?? 'recap-out');
  const dryRun = process.argv.includes('--dry-run');
  const reviewProxy = process.argv.includes('--review-proxy');
  const force = process.argv.includes('--force');

  const computed = computeYouTubeChapters(plan);
  const commands = buildRecapCommands(plan, outDir, { reviewProxy });

  if (dryRun) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'chapters.txt'), computed.chaptersTxt);
    const payload = {
      chapters: computed.chapters,
      chaptersTxt: computed.chaptersTxt,
      commands: {
        pass1: ['ffmpeg', ...commands.pass1Args],
        pass2: ['ffmpeg', ...commands.pass2Args],
        ...(commands.proxyArgs ? { reviewProxy: ['ffmpeg', ...commands.proxyArgs] } : {}),
      },
      dryRun: true,
      masterFile: commands.masterFile,
      ...(commands.proxyFile ? { proxyFile: commands.proxyFile } : {}),
      totalDurationSec: computed.totalDurationSec,
      warnings: validation.warnings,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  if (existsSync(commands.masterFile) && !force) {
    fail(`refusing to overwrite existing master ${commands.masterFile} (pass --force to replace)`);
  }
  if (!existsSync(resolve(plan.source))) fail(`source video not found: ${plan.source}`);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'chapters.txt'), computed.chaptersTxt);

  let measured: LoudnormStats | undefined;
  if (plan.audio?.twoPass !== false) {
    const p1 = spawnSync('ffmpeg', commands.pass1Args, { encoding: 'utf8' });
    if (p1.status === 0) {
      measured = parseLoudnormStats(p1.stderr) ?? undefined;
    }
  }

  const finalCmds = buildRecapCommands(plan, outDir, { measured, reviewProxy });
  const p2 = spawnSync('ffmpeg', finalCmds.pass2Args, { encoding: 'utf8' });
  if (p2.status !== 0) fail(`recap render failed: ${p2.stderr.slice(0, 400)}`);

  if (finalCmds.proxyArgs) {
    const pr = spawnSync('ffmpeg', finalCmds.proxyArgs, { encoding: 'utf8' });
    if (pr.status !== 0) fail(`review proxy failed: ${pr.stderr.slice(0, 400)}`);
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        chapters: computed.chapters,
        chaptersFile: join(outDir, 'chapters.txt'),
        loudnormMode: measured ? 'two-pass' : 'single-pass',
        masterFile: finalCmds.masterFile,
        ...(finalCmds.proxyFile ? { proxyFile: finalCmds.proxyFile } : {}),
        totalDurationSec: computed.totalDurationSec,
        warnings: validation.warnings,
      },
      null,
      2
    )}\n`
  );
}

if (import.meta.main) {
  main();
}
