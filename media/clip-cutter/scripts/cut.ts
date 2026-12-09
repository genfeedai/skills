#!/usr/bin/env bun
/**
 * clip-cutter: cut, reframe to 9:16, burn karaoke or plain captions, apply
 * optional voice chain, music bed, brand signature overlay, two-pass loudnorm,
 * 720p review proxy and stereo-balance measurement locally with ffmpeg.
 * No API calls, no npm packages.
 *
 *   bun run scripts/cut.ts --source talk.mp4 --clips clips.json [--out out/clips]
 *     [--voice-chain] [--music bed.mp3] [--review-proxy] [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface Word {
  e: number;
  s: number;
  w: string;
}

export interface CropBox {
  h: number;
  w: number;
  x: number;
  y: number;
}

export interface SafeBox {
  xMax: number;
  xMin: number;
  yMax: number;
  yMin: number;
}

export interface LayoutPreset {
  crop?: CropBox;
  focusX?: number;
  mode?: 'fill' | 'fit';
  speakers?: Record<string, CropBox>;
}

export interface SegmentSpec {
  crop?: CropBox;
  end: number | string;
  focusX?: number;
  layout?: string;
  speaker?: string;
  start: number | string;
}

export interface ResolvedSegment {
  crop?: CropBox;
  end: number;
  focusX: number;
  layout: 'fill' | 'fit';
  start: number;
}

export interface SignatureOverlay {
  anchor?: 'center' | 'top-left';
  image: string;
  insetXRatio?: number;
  insetYRatio?: number;
  position?: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right' | 'upper-right';
  sizePx?: number;
  sizeRatio?: number;
  x?: number;
  y?: number;
}

export interface MusicBedConfig {
  db: number;
  fadeInSec: number;
  fadeOutSec: number;
  file?: string;
  perClipOffset: boolean;
}

export interface LoudnormTarget {
  lra: number;
  targetLufs: number;
  truePeakDbtp: number;
}

export interface LoudnormMeasurement {
  inputI: string;
  inputLra: string;
  inputThresh: string;
  inputTp: string;
  targetOffset: string;
}

export interface ClipSpec {
  crop?: CropBox;
  /** End in the source, as seconds or HH:MM:SS(.ms). Required unless segments is set. */
  end?: number | string;
  /** Optional horizontal crop position for layout "fill", 0 left to 1 right. */
  focusX?: number;
  id: string;
  layout?: string;
  musicOffsetSec?: number;
  /** Multi-segment ranges joined with clean audio micro-fades. */
  segments?: SegmentSpec[];
  signatureImage?: string;
  speaker?: string;
  /** Path to an SRT file with times relative to the source. */
  srt?: string;
  /** Start in the source, as seconds or HH:MM:SS(.ms). Required unless segments is set. */
  start?: number | string;
  /** Word timings relative to the source, in seconds. */
  words?: Word[];
}

export interface CaptionStyle {
  fontName: string;
  fontSize: number;
  highlightColor?: string;
  karaoke?: boolean;
  marginV: number;
  maxWordsPerGroup: number;
  outlineColor: string;
  outlinePx?: number;
  primaryColor: string;
  safeBox?: SafeBox;
  uppercase: boolean;
}

export interface EndCard {
  background: string;
  foreground: string;
  seconds: number;
  text: string;
}

export interface Profile {
  captions: CaptionStyle;
  endCard?: EndCard;
  fadeMs: number;
  fontsDir?: string;
  fps: number;
  layout: 'fill' | 'fit';
  layouts?: Record<string, LayoutPreset>;
  loudnessLufs: number;
  lra: number;
  musicBed?: MusicBedConfig;
  reviewProxy: boolean;
  segmentFadeMs: number;
  signature?: SignatureOverlay;
  signatureImage?: string;
  speakers?: Record<string, CropBox>;
  truePeakDb: number;
  twoPassLoudnorm: boolean;
  version: string;
  voiceChain: boolean;
}

export interface Spec {
  clips: ClipSpec[];
  layouts?: Record<string, LayoutPreset>;
  profile?: Partial<Omit<Profile, 'captions' | 'musicBed' | 'signature'>> & {
    captions?: Partial<CaptionStyle>;
    musicBed?: Partial<MusicBedConfig>;
    signature?: Partial<SignatureOverlay>;
  };
  speakers?: Record<string, CropBox>;
}

export interface Cue {
  e: number;
  s: number;
  t: string;
}

export const WIDTH = 1080;
export const HEIGHT = 1920;
export const PROXY_WIDTH = 720;
export const PROXY_HEIGHT = 1280;
const MIN_SECONDS = 1;
const MAX_SECONDS = 180;

export const DEFAULT_PROFILE: Profile = {
  captions: {
    fontName: 'Arial',
    fontSize: 78,
    karaoke: true,
    marginV: 520,
    maxWordsPerGroup: 3,
    outlineColor: '#000000',
    outlinePx: 6,
    primaryColor: '#FFFFFF',
    uppercase: true,
  },
  fadeMs: 15,
  fps: 30,
  layout: 'fit',
  loudnessLufs: -14,
  lra: 11,
  reviewProxy: false,
  segmentFadeMs: 18,
  truePeakDb: -1.5,
  twoPassLoudnorm: true,
  version: 'unversioned',
  voiceChain: false,
};

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`clip-cutter: ${message}\n`);
  process.exit(1);
}

function need(tool: string): void {
  if (spawnSync(tool, ['-version'], { stdio: 'ignore' }).status !== 0) {
    fail(`${tool} not found on PATH`);
  }
}

export function toSeconds(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`bad time "${value}"`);
    return value;
  }
  const parts = value.split(':').map(Number);
  if (parts.some((part) => Number.isNaN(part))) throw new Error(`bad time "${value}"`);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function ffmpeg(args: string[]): { status: number | null; stderr: string } {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args], {
    encoding: 'utf8',
  });
  return { status: result.status, stderr: result.stderr };
}

function probe(args: string[]): string {
  const result = spawnSync('ffprobe', ['-v', 'error', ...args], { encoding: 'utf8' });
  if (result.status !== 0) fail(`ffprobe failed: ${result.stderr.slice(0, 200)}`);
  return result.stdout.trim();
}

/** ASS colours are &HAABBGGRR. */
export function assColor(hex: string): string {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) throw new Error(`bad colour "${hex}"`);
  const [r, g, b] = [full.slice(0, 2), full.slice(2, 4), full.slice(4, 6)];
  return `&H00${b}${g}${r}`.toUpperCase();
}

export function assTime(seconds: number): string {
  const safe = Math.max(0, seconds);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

function assText(text: string): string {
  return text.replace(/[{}\\]/g, '').replace(/\n/g, '\\N');
}

function parseSrt(path: string): Cue[] {
  const raw = readFileSync(resolve(path), 'utf8').replace(/\r/g, '');
  const cues: Cue[] = [];
  for (const block of raw.split(/\n\n+/)) {
    const lines = block.split('\n').filter(Boolean);
    const timing = lines.find((line) => line.includes('-->'));
    if (!timing) continue;
    const [from, to] = timing.split('-->').map((part) => toSeconds(part.trim().replace(',', '.')));
    const text = lines.slice(lines.indexOf(timing) + 1).join(' ');
    if (from !== undefined && to !== undefined && text) cues.push({ e: to, s: from, t: text });
  }
  return cues;
}

export function resolveSegmentCrop(
  segment: Pick<SegmentSpec, 'crop' | 'focusX' | 'layout' | 'speaker'>,
  clip: Pick<ClipSpec, 'crop' | 'focusX' | 'layout' | 'speaker'>,
  profile: Pick<Profile, 'layout' | 'layouts' | 'speakers'>
): { crop?: CropBox; focusX: number; layout: 'fill' | 'fit' } {
  const layoutName = segment.layout ?? clip.layout;
  const speakerName = segment.speaker ?? clip.speaker;
  const preset = layoutName ? profile.layouts?.[layoutName] : undefined;

  const crop =
    segment.crop ??
    (speakerName && preset?.speakers?.[speakerName]) ??
    (speakerName && profile.speakers?.[speakerName]) ??
    preset?.crop ??
    clip.crop;

  const layout: 'fill' | 'fit' =
    layoutName === 'fill' || layoutName === 'fit' ? layoutName : (preset?.mode ?? profile.layout);

  const focusX = segment.focusX ?? preset?.focusX ?? clip.focusX ?? 0.5;
  return { crop, focusX, layout };
}

export function resolveClipSegments(clip: ClipSpec, profile: Profile): ResolvedSegment[] {
  if (clip.segments && clip.segments.length > 0) {
    return clip.segments.map((seg) => {
      const start = toSeconds(seg.start);
      const end = toSeconds(seg.end);
      const resolved = resolveSegmentCrop(seg, clip, profile);
      return { ...resolved, end, start };
    });
  }
  if (clip.start === undefined || clip.end === undefined) {
    throw new Error(`${clip.id}: requires either "start"/"end" or a non-empty "segments" array`);
  }
  const resolved = resolveSegmentCrop({}, clip, profile);
  return [{ ...resolved, end: toSeconds(clip.end), start: toSeconds(clip.start) }];
}

/**
 * Build a multi-segment (or single-segment) FFmpeg filtergraph that trims video
 * and audio, applies per-segment crop/layout reframing, and joins segments with
 * clean audio micro-fades (default 18 ms).
 */
export function buildSegmentsFilter(
  segments: ResolvedSegment[],
  options: {
    fps?: number;
    height?: number;
    segmentFadeMs?: number;
    width?: number;
  } = {}
): {
  audioLabel: string;
  filter: string;
  totalDuration: number;
  videoLabel: string;
} {
  if (segments.length === 0) throw new Error('buildSegmentsFilter requires at least one segment');
  const width = options.width ?? WIDTH;
  const height = options.height ?? HEIGHT;
  const fps = options.fps ?? 30;
  const microFadeSec = Math.max(0, (options.segmentFadeMs ?? 18) / 1000);

  const parts: string[] = [];
  let totalDuration = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const len = seg.end - seg.start;
    if (len <= 0) throw new Error(`segment ${i} has non-positive length (${seg.start}-${seg.end})`);
    totalDuration += len;

    const vBase = `[0:v]trim=start=${seg.start.toFixed(3)}:end=${seg.end.toFixed(3)},setpts=PTS-STARTPTS`;
    let vChain: string;
    if (seg.crop) {
      const c = seg.crop;
      vChain = `${vBase},crop=${Math.round(c.w)}:${Math.round(c.h)}:${Math.round(c.x)}:${Math.round(c.y)},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps},setsar=1[segv${i}]`;
    } else if (seg.layout === 'fill') {
      vChain = `${vBase},scale=-2:${height},crop=${width}:${height}:(iw-${width})*${seg.focusX}:0,fps=${fps},setsar=1[segv${i}]`;
    } else {
      vChain = `${vBase},split[sbg${i}][sfg${i}];[sbg${i}]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=40:10,eq=brightness=-0.12[bg${i}];[sfg${i}]scale=${width}:-2:force_original_aspect_ratio=decrease,setsar=1[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2,fps=${fps},setsar=1[segv${i}]`;
    }
    parts.push(vChain);

    const aFilters = [
      `atrim=start=${seg.start.toFixed(3)}:end=${seg.end.toFixed(3)}`,
      'asetpts=PTS-STARTPTS',
    ];
    if (segments.length > 1 && microFadeSec > 0) {
      const safeFade = Math.min(microFadeSec, len / 3);
      if (i > 0) {
        aFilters.push(`afade=t=in:st=0:d=${safeFade.toFixed(3)}`);
      }
      if (i < segments.length - 1) {
        const outStart = Math.max(0, len - safeFade);
        aFilters.push(`afade=t=out:st=${outStart.toFixed(3)}:d=${safeFade.toFixed(3)}`);
      }
    }
    parts.push(`[0:a]${aFilters.join(',')}[sega${i}]`);
  }

  if (segments.length === 1) {
    return {
      audioLabel: 'sega0',
      filter: parts.join(';'),
      totalDuration,
      videoLabel: 'segv0',
    };
  }

  const concatInputs = segments.map((_, i) => `[segv${i}][sega${i}]`).join('');
  parts.push(`${concatInputs}concat=n=${segments.length}:v=1:a=1[vseg][aseg]`);
  return {
    audioLabel: 'aseg',
    filter: parts.join(';'),
    totalDuration,
    videoLabel: 'vseg',
  };
}

function computeAssMargins(
  style: CaptionStyle,
  width: number,
  height: number
): { marginL: number; marginR: number; marginV: number } {
  if (!style.safeBox) {
    return { marginL: 80, marginR: 80, marginV: style.marginV };
  }
  const box = style.safeBox;
  const marginL = Math.max(0, Math.round(box.xMin));
  const marginR = Math.max(0, Math.round(width - box.xMax));
  const minMarginV = Math.max(0, Math.round(height - box.yMax));
  const maxMarginV = Math.max(minMarginV, Math.round(height - box.yMin - style.fontSize));
  const marginV = Math.min(maxMarginV, Math.max(minMarginV, Math.round(style.marginV)));
  return { marginL, marginR, marginV };
}

function mapSourceTimeToOutput(
  time: number,
  segments: Array<{ end: number; start: number }>
): number | null {
  let offset = 0;
  for (const seg of segments) {
    if (time >= seg.start && time <= seg.end) {
      return offset + (time - seg.start);
    }
    offset += seg.end - seg.start;
  }
  return null;
}

interface MappedWord {
  e: number;
  s: number;
  w: string;
}

function mapWordsToOutput(
  words: Word[],
  segments: Array<{ end: number; start: number }>
): MappedWord[] {
  const mapped: MappedWord[] = [];
  let offset = 0;
  for (const seg of segments) {
    for (const word of words) {
      if (word.e <= seg.start || word.s >= seg.end) continue;
      const clampedStart = Math.max(word.s, seg.start);
      const clampedEnd = Math.min(word.e, seg.end);
      if (clampedEnd <= clampedStart) continue;
      mapped.push({
        e: offset + (clampedEnd - seg.start),
        s: offset + (clampedStart - seg.start),
        w: word.w,
      });
    }
    offset += seg.end - seg.start;
  }
  return mapped;
}

function mapCuesToOutput(cues: Cue[], segments: Array<{ end: number; start: number }>): Cue[] {
  const mapped: Cue[] = [];
  let offset = 0;
  for (const seg of segments) {
    for (const cue of cues) {
      if (cue.e <= seg.start || cue.s >= seg.end) continue;
      const from = Math.max(cue.s, seg.start) - seg.start + offset;
      const to = Math.min(cue.e, seg.end) - seg.start + offset;
      if (to > from) mapped.push({ e: to, s: from, t: cue.t });
    }
    offset += seg.end - seg.start;
  }
  return mapped;
}

/**
 * Build ASS subtitle content with karaoke active-word highlight (using \kf and
 * per-word color overrides) constrained inside the profile's caption safeBox
 * and maxWordsPerGroup (default 3).
 */
export function buildKaraokeAss(
  words: Word[],
  segments: Array<{ end: number; start: number }>,
  style: CaptionStyle,
  canvas: { height?: number; width?: number } = {}
): string {
  const width = canvas.width ?? WIDTH;
  const height = canvas.height ?? HEIGHT;
  const { marginL, marginR, marginV } = computeAssMargins(style, width, height);
  const primaryAss = assColor(style.primaryColor);
  const highlightAss = style.highlightColor ? assColor(style.highlightColor) : primaryAss;
  const outlineAss = assColor(style.outlineColor);
  const outlinePx = style.outlinePx ?? 6;
  const maxWords = Math.max(1, style.maxWordsPerGroup);
  const useKaraoke = Boolean(style.highlightColor) && style.karaoke !== false;

  const mappedWords = mapWordsToOutput(words, segments);
  const events: string[] = [];

  for (let i = 0; i < mappedWords.length; i += maxWords) {
    const chunk = mappedWords.slice(i, i + maxWords);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    if (!first || !last) continue;

    if (!useKaraoke) {
      const joined = chunk.map((w) => (style.uppercase ? w.w.toUpperCase() : w.w)).join(' ');
      events.push(
        `Dialogue: 0,${assTime(first.s)},${assTime(last.e)},Cap,,0,0,0,,${assText(joined)}`
      );
      continue;
    }

    for (let activeIdx = 0; activeIdx < chunk.length; activeIdx++) {
      const active = chunk[activeIdx];
      if (!active) continue;
      const next = chunk[activeIdx + 1];
      const sliceStart = active.s;
      const sliceEnd = next ? Math.max(active.e, next.s) : active.e;
      const durCs = Math.max(1, Math.round((active.e - active.s) * 100));

      const line = chunk
        .map((word, idx) => {
          const text = assText(style.uppercase ? word.w.toUpperCase() : word.w);
          if (idx === activeIdx) {
            return `{\\1c${highlightAss}\\2c${primaryAss}\\kf${durCs}}${text}{\\1c${primaryAss}}`;
          }
          return `{\\1c${primaryAss}}${text}`;
        })
        .join(' ');

      events.push(`Dialogue: 0,${assTime(sliceStart)},${assTime(sliceEnd)},Cap,,0,0,0,,${line}`);
    }
  }

  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 2

[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: Cap,${style.fontName},${style.fontSize},${primaryAss},${highlightAss},${outlineAss},&H00000000,1,0,0,0,100,100,0,0,1,${outlinePx},0,2,${marginL},${marginR},${marginV},1

[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
${events.join('\n')}
`;
}

export function buildAss(
  cues: Cue[],
  segments: Array<{ end: number; start: number }>,
  style: CaptionStyle,
  canvas: { height?: number; width?: number } = {}
): string {
  const width = canvas.width ?? WIDTH;
  const height = canvas.height ?? HEIGHT;
  const { marginL, marginR, marginV } = computeAssMargins(style, width, height);
  const outlinePx = style.outlinePx ?? 6;
  const mapped = mapCuesToOutput(cues, segments);
  const events = mapped
    .map((cue) => {
      const text = style.uppercase ? cue.t.toUpperCase() : cue.t;
      return `Dialogue: 0,${assTime(cue.s)},${assTime(cue.e)},Cap,,0,0,0,,${assText(text)}`;
    })
    .join('\n');
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 2

[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: Cap,${style.fontName},${style.fontSize},${assColor(style.primaryColor)},&H000000FF,${assColor(style.outlineColor)},&H00000000,1,0,0,0,100,100,0,0,1,${outlinePx},0,2,${marginL},${marginR},${marginV},1

[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
${events}
`;
}

/**
 * Deterministic per-clip offset into a music bed track using FNV-1a hashing so
 * consecutive clips do not all start at bar 1 of the track.
 */
export function computeMusicOffset(
  clipId: string,
  trackDurationSec: number,
  clipDurationSec: number
): number {
  if (!Number.isFinite(trackDurationSec) || trackDurationSec <= 0) return 0;
  const maxOffset = Math.max(0, trackDurationSec - Math.max(0, clipDurationSec));
  if (maxOffset <= 0) return 0;

  let hash = 2166136261;
  for (let i = 0; i < clipId.length; i++) {
    hash ^= clipId.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const ratio = hash / 4294967295;
  return Math.round(ratio * maxOffset * 100) / 100;
}

/**
 * Standard speech cleanup chain: high-pass 80 Hz, -19 LUFS pre-level,
 * gentle compressor, de-esser.
 */
export function buildVoiceChainFilter(
  options: {
    compressor?: string;
    deesser?: boolean;
    highpassHz?: number;
    preLevelLufs?: number;
  } = {}
): string {
  const highpassHz = options.highpassHz ?? 80;
  const preLevelLufs = options.preLevelLufs ?? -19;
  const compressor = options.compressor ?? 'threshold=-18dB:ratio=2.2:attack=5:release=80:makeup=1';
  const filters = [
    `highpass=f=${highpassHz}`,
    `loudnorm=I=${preLevelLufs}:TP=-2:LRA=11`,
    `acompressor=${compressor}`,
  ];
  if (options.deesser !== false) {
    filters.push('deesser');
  }
  return filters.join(',');
}

/**
 * Build pass-1 (measurement JSON) or pass-2 (linear exact loudnorm) filter string.
 */
export function buildTwoPassLoudnormFilter(
  target: LoudnormTarget,
  measured?: LoudnormMeasurement
): string {
  const base = `loudnorm=I=${target.targetLufs}:TP=${target.truePeakDbtp}:LRA=${target.lra}`;
  if (!measured) {
    return `${base}:print_format=json`;
  }
  return `${base}:measured_I=${measured.inputI}:measured_TP=${measured.inputTp}:measured_LRA=${measured.inputLra}:measured_thresh=${measured.inputThresh}:offset=${measured.targetOffset}:linear=true:print_format=summary`;
}

export function parseLoudnormJson(stderr: string): LoudnormMeasurement | null {
  const match = /\{[\s\S]*"input_i"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stderr);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, string>;
    if (
      !parsed.input_i ||
      !parsed.input_tp ||
      !parsed.input_lra ||
      !parsed.input_thresh ||
      !parsed.target_offset
    ) {
      return null;
    }
    return {
      inputI: parsed.input_i,
      inputLra: parsed.input_lra,
      inputThresh: parsed.input_thresh,
      inputTp: parsed.input_tp,
      targetOffset: parsed.target_offset,
    };
  } catch {
    return null;
  }
}

export function parseSideDb(stderr: string): number | null {
  const match = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

export function buildSignatureOverlayFilter(
  videoInputLabel: string,
  signatureInputIndex: number,
  signature: SignatureOverlay,
  canvas: { height?: number; width?: number } = {}
): { filter: string; outputLabel: string } {
  const width = canvas.width ?? WIDTH;
  const height = canvas.height ?? HEIGHT;
  const sizePx = Math.max(16, Math.round(signature.sizePx ?? (signature.sizeRatio ?? 0.1) * width));
  const insetX = Math.round((signature.insetXRatio ?? 0.05) * width);
  const insetY = Math.round((signature.insetYRatio ?? 0.05) * height);

  let xExpr: number;
  let yExpr: number;
  if (signature.x !== undefined && signature.y !== undefined) {
    if (signature.anchor === 'center') {
      xExpr = Math.round(signature.x - sizePx / 2);
      yExpr = Math.round(signature.y - sizePx / 2);
    } else {
      xExpr = Math.round(signature.x);
      yExpr = Math.round(signature.y);
    }
  } else {
    switch (signature.position ?? 'upper-right') {
      case 'top-left':
        xExpr = insetX;
        yExpr = insetY;
        break;
      case 'bottom-left':
        xExpr = insetX;
        yExpr = height - insetY - sizePx;
        break;
      case 'bottom-right':
        xExpr = width - insetX - sizePx;
        yExpr = height - insetY - sizePx;
        break;
      default:
        xExpr = width - insetX - sizePx;
        yExpr = insetY;
        break;
    }
  }

  const filter = `[${signatureInputIndex}:v]scale=${sizePx}:-1[sig];[${videoInputLabel}][sig]overlay=${xExpr}:${yExpr}:format=auto[vsig]`;
  return { filter, outputLabel: 'vsig' };
}

function filterPath(path: string): string {
  // ffmpeg filter arguments need ':' and "'" escaped.
  return path.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function buildAudioChain(options: {
  audioLabel: string;
  fadeSec: number;
  loudnormFilter: string;
  musicBed?: { db: number; fadeInSec: number; fadeOutSec: number; inputIndex: number };
  totalDuration: number;
  voiceChain: boolean;
}): string {
  const steps: string[] = [];
  if (options.voiceChain) {
    steps.push(buildVoiceChainFilter());
  }
  const speechPre = `[${options.audioLabel}]${steps.length > 0 ? `${steps.join(',')},` : ''}anull[aspeech]`;

  const fadeOutSt = Math.max(0, options.totalDuration - options.fadeSec).toFixed(3);
  if (!options.musicBed) {
    return `${speechPre};[aspeech]${options.loudnormFilter},afade=t=in:st=0:d=${options.fadeSec.toFixed(3)},afade=t=out:st=${fadeOutSt}:d=${options.fadeSec.toFixed(3)}[a]`;
  }

  const m = options.musicBed;
  const mFadeOut = Math.max(0, options.totalDuration - m.fadeOutSec).toFixed(3);
  const musicPart = `[${m.inputIndex}:a]atrim=0:${options.totalDuration.toFixed(3)},asetpts=PTS-STARTPTS,volume=${m.db}dB,afade=t=in:st=0:d=${m.fadeInSec.toFixed(3)},afade=t=out:st=${mFadeOut}:d=${m.fadeOutSec.toFixed(3)}[amusic]`;
  return `${speechPre};${musicPart};[aspeech][amusic]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,${options.loudnormFilter},afade=t=in:st=0:d=${options.fadeSec.toFixed(3)},afade=t=out:st=${fadeOutSt}:d=${options.fadeSec.toFixed(3)}[a]`;
}

function measureLoudnormPass1(
  source: string,
  segmentsFilter: string,
  audioLabel: string,
  target: LoudnormTarget,
  options: {
    fadeSec: number;
    musicArgs: string[];
    musicBed?: { db: number; fadeInSec: number; fadeOutSec: number; inputIndex: number };
    totalDuration: number;
    voiceChain: boolean;
  }
): LoudnormMeasurement | null {
  const pass1Loudnorm = buildTwoPassLoudnormFilter(target);
  const audioGraph = buildAudioChain({
    audioLabel,
    fadeSec: options.fadeSec,
    loudnormFilter: pass1Loudnorm,
    musicBed: options.musicBed,
    totalDuration: options.totalDuration,
    voiceChain: options.voiceChain,
  });
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-i',
      source,
      ...options.musicArgs,
      '-filter_complex',
      `${segmentsFilter};${audioGraph}`,
      '-map',
      '[a]',
      '-vn',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8' }
  );
  if (result.status !== 0) return null;
  return parseLoudnormJson(result.stderr);
}

function cutClip(
  source: string,
  clip: ClipSpec,
  profile: Profile,
  out: string,
  duration: number,
  musicDurationSec: number
): Record<string, unknown> {
  const segments = resolveClipSegments(clip, profile);
  for (const seg of segments) {
    if (seg.start < 0 || seg.end > duration + 0.05 || seg.end <= seg.start) {
      fail(
        `${clip.id}: segment ${seg.start}-${seg.end}s is outside source (${duration.toFixed(1)}s)`
      );
    }
  }
  const totalLength = segments.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
  if (!(totalLength >= MIN_SECONDS && totalLength <= MAX_SECONDS)) {
    fail(`${clip.id}: length ${totalLength.toFixed(1)}s is outside ${MIN_SECONDS}-${MAX_SECONDS}s`);
  }

  let assContent: string;
  if (clip.words && clip.words.length > 0) {
    assContent = buildKaraokeAss(clip.words, segments, profile.captions);
  } else if (clip.srt) {
    const cues = parseSrt(clip.srt);
    if (cues.length === 0) fail(`${clip.id}: SRT file has no cues`);
    assContent = buildAss(cues, segments, profile.captions);
  } else {
    fail(`${clip.id}: needs "words" or "srt"; captions are required`);
  }

  const assPath = join(out, `.${clip.id}.ass`);
  writeFileSync(assPath, assContent);
  const fade = profile.fadeMs / 1000;
  const body = join(out, `.${clip.id}.body.mp4`);

  const segGraph = buildSegmentsFilter(segments, {
    fps: profile.fps,
    height: HEIGHT,
    segmentFadeMs: profile.segmentFadeMs,
    width: WIDTH,
  });

  const extraInputs: string[] = [];
  let nextInputIdx = 1;

  const sigImage = clip.signatureImage ?? profile.signature?.image ?? profile.signatureImage;
  let sigInputIdx: number | undefined;
  if (sigImage) {
    const resolvedSig = resolve(sigImage);
    if (!existsSync(resolvedSig)) fail(`${clip.id}: signature image not found: ${sigImage}`);
    extraInputs.push('-i', resolvedSig);
    sigInputIdx = nextInputIdx++;
  }

  let musicInputIdx: number | undefined;
  let musicOffsetSec: number | undefined;
  const musicArgsForPass1: string[] = [];
  if (profile.musicBed?.file) {
    const resolvedMusic = resolve(profile.musicBed.file);
    if (!existsSync(resolvedMusic))
      fail(`${clip.id}: music file not found: ${profile.musicBed.file}`);
    musicOffsetSec =
      clip.musicOffsetSec ??
      (profile.musicBed.perClipOffset
        ? computeMusicOffset(clip.id, musicDurationSec, totalLength)
        : 0);
    const mArgs = ['-stream_loop', '-1', '-ss', String(musicOffsetSec), '-i', resolvedMusic];
    extraInputs.push(...mArgs);
    musicArgsForPass1.push(...mArgs);
    musicInputIdx = nextInputIdx++;
  }

  const target: LoudnormTarget = {
    lra: profile.lra,
    targetLufs: profile.loudnessLufs,
    truePeakDbtp: profile.truePeakDb,
  };
  let measured: LoudnormMeasurement | null = null;
  if (profile.twoPassLoudnorm) {
    measured = measureLoudnormPass1(source, segGraph.filter, segGraph.audioLabel, target, {
      fadeSec: fade,
      musicArgs: musicArgsForPass1,
      musicBed:
        musicInputIdx !== undefined && profile.musicBed
          ? {
              db: profile.musicBed.db,
              fadeInSec: profile.musicBed.fadeInSec,
              fadeOutSec: profile.musicBed.fadeOutSec,
              inputIndex: 1,
            }
          : undefined,
      totalDuration: segGraph.totalDuration,
      voiceChain: profile.voiceChain,
    });
  }

  const loudnormFilter = buildTwoPassLoudnormFilter(target, measured ?? undefined);

  const filterParts: string[] = [segGraph.filter];
  let currentVideo = segGraph.videoLabel;
  if (sigInputIdx !== undefined && sigImage) {
    const sigOverlay = buildSignatureOverlayFilter(currentVideo, sigInputIdx, {
      ...profile.signature,
      image: sigImage,
    });
    filterParts.push(sigOverlay.filter);
    currentVideo = sigOverlay.outputLabel;
  }

  const assFilter = `ass='${filterPath(assPath)}'${profile.fontsDir ? `:fontsdir='${filterPath(resolve(profile.fontsDir))}'` : ''}`;
  filterParts.push(`[${currentVideo}]${assFilter},fade=t=in:st=0:d=${fade.toFixed(3)}[v]`);

  const audioGraph = buildAudioChain({
    audioLabel: segGraph.audioLabel,
    fadeSec: fade,
    loudnormFilter,
    musicBed:
      musicInputIdx !== undefined && profile.musicBed
        ? {
            db: profile.musicBed.db,
            fadeInSec: profile.musicBed.fadeInSec,
            fadeOutSec: profile.musicBed.fadeOutSec,
            inputIndex: musicInputIdx,
          }
        : undefined,
    totalDuration: segGraph.totalDuration,
    voiceChain: profile.voiceChain,
  });
  filterParts.push(audioGraph);

  const encode = [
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
    '160k',
    '-ar',
    '48000',
    '-movflags',
    '+faststart',
  ];

  const result = ffmpeg([
    '-i',
    source,
    ...extraInputs,
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[v]',
    '-map',
    '[a]',
    ...encode,
    body,
  ]);
  rmSync(assPath, { force: true });
  if (result.status !== 0) fail(`${clip.id}: ffmpeg failed: ${result.stderr.slice(0, 400)}`);

  const file = join(out, `${clip.id}.mp4`);
  if (profile.endCard) {
    const card = profile.endCard;
    const cardAss = join(out, `.${clip.id}.card.ass`);
    const cardCue: Cue[] = [{ e: card.seconds, s: 0, t: card.text }];
    writeFileSync(
      cardAss,
      buildAss(cardCue, [{ end: card.seconds, start: 0 }], {
        ...profile.captions,
        fontSize: 96,
        marginV: 880,
        primaryColor: card.foreground,
        safeBox: undefined,
        uppercase: false,
      })
    );
    const cardFile = join(out, `.${clip.id}.card.mp4`);
    const bg = card.background.replace('#', '0x');
    const made = ffmpeg([
      '-f',
      'lavfi',
      '-i',
      `color=c=${bg}:s=${WIDTH}x${HEIGHT}:r=${profile.fps}:d=${card.seconds}`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-t',
      String(card.seconds),
      '-vf',
      `ass='${filterPath(cardAss)}'`,
      ...encode,
      cardFile,
    ]);
    rmSync(cardAss, { force: true });
    if (made.status !== 0) fail(`${clip.id}: end card failed: ${made.stderr.slice(0, 300)}`);
    const joined = ffmpeg([
      '-i',
      body,
      '-i',
      cardFile,
      '-filter_complex',
      '[0:v]setsar=1[va];[1:v]setsar=1[vb];[va][0:a][vb][1:a]concat=n=2:v=1:a=1[v][a]',
      '-map',
      '[v]',
      '-map',
      '[a]',
      ...encode,
      file,
    ]);
    rmSync(cardFile, { force: true });
    rmSync(body, { force: true });
    if (joined.status !== 0) {
      rmSync(file, { force: true });
      fail(`${clip.id}: join failed: ${joined.stderr.slice(0, 300)}`);
    }
  } else {
    ffmpeg(['-i', body, '-c', 'copy', file]);
    rmSync(body, { force: true });
  }

  let reviewProxy: string | undefined;
  if (profile.reviewProxy) {
    reviewProxy = join(out, `${clip.id}.proxy.mp4`);
    const proxyRes = ffmpeg([
      '-i',
      file,
      '-vf',
      `scale=${PROXY_WIDTH}:${PROXY_HEIGHT}`,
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
      reviewProxy,
    ]);
    if (proxyRes.status !== 0) {
      fail(`${clip.id}: review proxy failed: ${proxyRes.stderr.slice(0, 300)}`);
    }
  }

  const firstSeg = segments[0];
  const lastSeg = segments[segments.length - 1];
  return measure(clip.id, file, {
    loudnormMode: measured ? 'two-pass' : 'single-pass',
    musicOffsetSec,
    reviewProxy,
    segments: segments.map((s) => ({ end: s.end, start: s.start })),
    sourceRange: [firstSeg?.start ?? 0, lastSeg?.end ?? 0],
  });
}

function measure(
  id: string,
  file: string,
  meta: {
    loudnormMode: 'single-pass' | 'two-pass';
    musicOffsetSec?: number;
    reviewProxy?: string;
    segments: Array<{ end: number; start: number }>;
    sourceRange: [number, number];
  }
): Record<string, unknown> {
  const streams = JSON.parse(probe(['-show_streams', '-show_format', '-of', 'json', file])) as {
    format: { duration: string };
    streams: Array<{
      codec_name: string;
      codec_type: string;
      height?: number;
      r_frame_rate?: string;
      width?: number;
    }>;
  };
  const video = streams.streams.find((s) => s.codec_type === 'video');
  const audio = streams.streams.find((s) => s.codec_type === 'audio');
  const loud = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'],
    { encoding: 'utf8' }
  );
  const summary = loud.stderr.slice(loud.stderr.lastIndexOf('Summary:'));
  const integrated = /I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1];
  const peak = /Peak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1];

  const sideProbe = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-i',
      file,
      '-af',
      'pan=mono|c0=0.5*c0-0.5*c1,volumedetect',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8' }
  );
  const sideDb = parseSideDb(sideProbe.stderr);

  return {
    audioCodec: audio?.codec_name,
    file,
    height: video?.height,
    id,
    integratedLufs: integrated ? Number(integrated) : null,
    loudnormMode: meta.loudnormMode,
    ...(meta.musicOffsetSec !== undefined ? { musicOffsetSec: meta.musicOffsetSec } : {}),
    ...(meta.reviewProxy ? { reviewProxy: meta.reviewProxy } : {}),
    seconds: Math.round(Number(streams.format.duration) * 100) / 100,
    segments: meta.segments,
    sideDb,
    sourceRange: meta.sourceRange,
    truePeakDbfs: peak ? Number(peak) : null,
    videoCodec: video?.codec_name,
    width: video?.width,
  };
}

function buildProfile(spec: Spec): Profile {
  const musicArg = arg('music');
  const musicDbArg = arg('music-db');
  const signatureArg = arg('signature');
  const mergedMusic: MusicBedConfig | undefined =
    musicArg || spec.profile?.musicBed
      ? {
          db: musicDbArg ? Number(musicDbArg) : (spec.profile?.musicBed?.db ?? -40),
          fadeInSec: spec.profile?.musicBed?.fadeInSec ?? 0.5,
          fadeOutSec: spec.profile?.musicBed?.fadeOutSec ?? 1.0,
          file: musicArg ?? spec.profile?.musicBed?.file,
          perClipOffset: spec.profile?.musicBed?.perClipOffset ?? true,
        }
      : undefined;

  const mergedSignature: SignatureOverlay | undefined =
    signatureArg || spec.profile?.signature?.image || spec.profile?.signatureImage
      ? {
          ...spec.profile?.signature,
          image:
            signatureArg ?? spec.profile?.signature?.image ?? spec.profile?.signatureImage ?? '',
        }
      : undefined;

  return {
    ...DEFAULT_PROFILE,
    ...spec.profile,
    captions: { ...DEFAULT_PROFILE.captions, ...spec.profile?.captions },
    layouts: { ...spec.profile?.layouts, ...spec.layouts },
    musicBed: mergedMusic,
    reviewProxy: process.argv.includes('--review-proxy') || Boolean(spec.profile?.reviewProxy),
    signature: mergedSignature,
    signatureImage: mergedSignature?.image,
    speakers: { ...spec.profile?.speakers, ...spec.speakers },
    twoPassLoudnorm:
      !process.argv.includes('--single-pass') && (spec.profile?.twoPassLoudnorm ?? true),
    voiceChain: process.argv.includes('--voice-chain') || Boolean(spec.profile?.voiceChain),
  };
}

function main(): void {
  const source = arg('source');
  const clipsPath = arg('clips');
  const dryRun = process.argv.includes('--dry-run');
  if (!clipsPath) fail('--clips <clips.json> is required');
  if (!dryRun && !source) fail('--source <video> and --clips <clips.json> are required');

  const spec = JSON.parse(readFileSync(resolve(clipsPath), 'utf8')) as Spec;
  if (!Array.isArray(spec.clips) || spec.clips.length === 0) {
    fail('clips.json needs at least one clip');
  }
  const profile = buildProfile(spec);
  const out = resolve(arg('out') ?? 'clips-out');

  let duration = Number(arg('source-duration') ?? '0');
  let musicDurationSec = 180;

  if (!dryRun || (source && existsSync(resolve(source)))) {
    if (!source || !existsSync(resolve(source))) fail(`source not found: ${source}`);
    need('ffmpeg');
    need('ffprobe');
    duration = Number(
      probe(['-show_entries', 'format=duration', '-of', 'csv=p=0', resolve(source)])
    );
    if (profile.musicBed?.file && existsSync(resolve(profile.musicBed.file))) {
      musicDurationSec = Number(
        probe([
          '-show_entries',
          'format=duration',
          '-of',
          'csv=p=0',
          resolve(profile.musicBed.file),
        ])
      );
    }
  }

  if (dryRun) {
    const plan = spec.clips.map((clip) => {
      const segments = resolveClipSegments(clip, profile);
      const seconds =
        Math.round(segments.reduce((sum, s) => sum + (s.end - s.start), 0) * 100) / 100;
      const musicOffsetSec = profile.musicBed?.file
        ? (clip.musicOffsetSec ??
          (profile.musicBed.perClipOffset
            ? computeMusicOffset(clip.id, musicDurationSec, seconds)
            : 0))
        : undefined;
      return {
        id: clip.id,
        karaoke: Boolean(
          clip.words && profile.captions.highlightColor && profile.captions.karaoke !== false
        ),
        ...(musicOffsetSec !== undefined ? { musicOffsetSec } : {}),
        seconds,
        segments: segments.map((s) => ({
          ...(s.crop ? { crop: s.crop } : {}),
          end: s.end,
          layout: s.layout,
          start: s.start,
        })),
        start: segments[0]?.start ?? 0,
      };
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          dryRun: true,
          layout: profile.layout,
          loudnorm: {
            lra: profile.lra,
            targetLufs: profile.loudnessLufs,
            truePeakDbtp: profile.truePeakDb,
            twoPass: profile.twoPassLoudnorm,
          },
          plan,
          reviewProxy: profile.reviewProxy,
          sourceSeconds: duration || null,
          voiceChain: profile.voiceChain,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  mkdirSync(out, { recursive: true });
  const clips = spec.clips.map((clip) =>
    cutClip(resolve(source as string), clip, profile, out, duration, musicDurationSec)
  );
  const manifest = {
    clips,
    profileVersion: profile.version,
    renderedAt: new Date().toISOString(),
    source: resolve(source as string),
  };
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.main) {
  main();
}

export { mapSourceTimeToOutput };
