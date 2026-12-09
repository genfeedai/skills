#!/usr/bin/env bun
/**
 * pixel-transition: portable optional adapter generating deterministic seeded
 * pixel-chunk opening and cut transitions (16:9 or 9:16) with brand colors and
 * an optional SVG/PNG brand mark. Zero Python/Pillow requirement — pure Bun
 * TypeScript piping deterministic PAM (RGBA) or PPM (RGB) frames directly to
 * FFmpeg.
 *
 *   bun run scripts/pixel-transition.ts --mode open --aspect 16:9 \
 *     --primary-color "#0D0D0D" --accent-color "#E83B3B" \
 *     [--mark brand.svg] [--out out/open.mov] [--dry-run]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type TransitionMode = 'cut' | 'open';
export type TransitionAspect = '16:9' | '9:16';
export type TransitionDirection = 'right' | 'topright';
export type TransitionCodec = 'libx264' | 'prores_ks' | 'qtrle';

export interface ChunkCell {
  accent: boolean;
  col: number;
  h: number;
  row: number;
  threshold: number;
  w: number;
  x: number;
  y: number;
}

export interface ChunkGrid {
  chunks: ChunkCell[];
  chunkSize: number;
  cols: number;
  direction: TransitionDirection;
  height: number;
  rows: number;
  seed: number;
  width: number;
}

export interface ChunkMask {
  activeCount: number;
  mask: boolean[];
  mode: TransitionMode;
  progress: number;
  totalCount: number;
}

export interface PixelTransitionOptions {
  accentColor?: string;
  accentRatio?: number;
  aspect?: TransitionAspect;
  chunkSize?: number;
  codec?: TransitionCodec;
  cols?: number;
  direction?: TransitionDirection;
  durationSeconds?: number;
  fps?: number;
  height?: number;
  holdSeconds?: number;
  markFile?: string;
  markSizePx?: number;
  mode: TransitionMode;
  primaryColor?: string;
  rows?: number;
  seed?: number;
  width?: number;
}

export interface PixelTransitionFrameStep {
  frameIndex: number;
  phase: 'hold' | 'transition';
  progress: number;
  timeSeconds: number;
}

export interface PixelTransitionPlan {
  accentColor: string;
  accentRatio: number;
  aspect: TransitionAspect;
  chunkSize: number;
  codec: TransitionCodec;
  direction: TransitionDirection;
  durationSeconds: number;
  fps: number;
  frameFormat: 'pam' | 'ppm';
  frames: PixelTransitionFrameStep[];
  grid: ChunkGrid;
  height: number;
  holdFrames: number;
  holdSeconds: number;
  markFile?: string;
  markSizePx: number;
  mode: TransitionMode;
  primaryColor: string;
  seed: number;
  totalDurationSeconds: number;
  totalFrames: number;
  transitionFrames: number;
  width: number;
}

const ASPECT_DIMENSIONS: Record<TransitionAspect, { height: number; width: number }> = {
  '16:9': { height: 1080, width: 1920 },
  '9:16': { height: 1920, width: 1080 },
};

const VALID_MODES = new Set<TransitionMode>(['cut', 'open']);
const VALID_DIRECTIONS = new Set<TransitionDirection>(['right', 'topright']);
const VALID_CODECS = new Set<TransitionCodec>(['libx264', 'prores_ks', 'qtrle']);

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`pixel-transition: ${message}\n`);
  process.exit(1);
}

/** Mulberry32 deterministic 32-bit PRNG. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function parseHexColor(
  hex: string,
  fallback: [number, number, number]
): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    const r = Number.parseInt(`${clean[0]}${clean[0]}`, 16);
    const g = Number.parseInt(`${clean[1]}${clean[1]}`, 16);
    const b = Number.parseInt(`${clean[2]}${clean[2]}`, 16);
    return [r, g, b];
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    return [r, g, b];
  }
  return fallback;
}

export function generateChunkGrid(options: {
  accentRatio?: number;
  chunkSize?: number;
  cols?: number;
  direction?: TransitionDirection;
  height: number;
  rows?: number;
  seed?: number;
  width: number;
}): ChunkGrid {
  const { width, height } = options;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`width and height must be positive integers (got ${width}x${height})`);
  }
  const direction: TransitionDirection = options.direction ?? 'topright';
  if (!VALID_DIRECTIONS.has(direction)) {
    throw new Error(`unsupported direction "${direction}" (use right or topright)`);
  }
  const seed = options.seed ?? 42;
  const chunkSize = Math.max(8, Math.round(options.chunkSize ?? 80));
  const cols = options.cols ?? Math.max(2, Math.ceil(width / chunkSize));
  const rows = options.rows ?? Math.max(2, Math.ceil(height / chunkSize));
  const accentRatio = Math.min(Math.max(options.accentRatio ?? 0.14, 0), 1);

  const rng = mulberry32(seed);
  const chunks: ChunkCell[] = [];

  for (let row = 0; row < rows; row++) {
    const y0 = Math.floor((row * height) / rows);
    const y1 = Math.floor(((row + 1) * height) / rows);
    const ny = rows > 1 ? row / (rows - 1) : 0;

    for (let col = 0; col < cols; col++) {
      const x0 = Math.floor((col * width) / cols);
      const x1 = Math.floor(((col + 1) * width) / cols);
      const nx = cols > 1 ? col / (cols - 1) : 0;

      const sweep = direction === 'right' ? nx : (nx + (1 - ny)) / 2;
      const jitter = (rng() - 0.5) * 0.32;
      const threshold =
        Math.round(Math.min(0.98, Math.max(0.02, sweep * 0.8 + 0.1 + jitter)) * 10000) / 10000;
      const accent = rng() < accentRatio;

      chunks.push({
        accent,
        col,
        h: Math.max(1, y1 - y0),
        row,
        threshold,
        w: Math.max(1, x1 - x0),
        x: x0,
        y: y0,
      });
    }
  }

  return { chunks, chunkSize, cols, direction, height, rows, seed, width };
}

export function computeChunkMaskAtProgress(
  grid: ChunkGrid,
  progress: number,
  mode: TransitionMode = 'open'
): ChunkMask {
  const p = Math.min(Math.max(progress, 0), 1);
  let activeCount = 0;
  const mask: boolean[] = new Array(grid.chunks.length);

  for (let i = 0; i < grid.chunks.length; i++) {
    const cell = grid.chunks[i];
    let visible = false;
    if (cell) {
      if (mode === 'open') {
        if (p <= 0) {
          visible = true;
        } else if (p >= 1) {
          visible = false;
        } else {
          visible = cell.threshold >= p;
        }
      } else {
        // 'cut': builds to 100% opaque bridge at [0.45, 0.55], then clears out
        if (p <= 0 || p >= 1) {
          visible = false;
        } else if (p < 0.45) {
          visible = cell.threshold <= p / 0.45;
        } else if (p <= 0.55) {
          visible = true;
        } else {
          visible = cell.threshold >= (p - 0.55) / 0.45;
        }
      }
    }
    mask[i] = visible;
    if (visible) activeCount++;
  }

  return {
    activeCount,
    mask,
    mode,
    progress: p,
    totalCount: grid.chunks.length,
  };
}

export function buildPixelTransitionPlan(options: PixelTransitionOptions): PixelTransitionPlan {
  if (!VALID_MODES.has(options.mode)) {
    throw new Error(`mode must be "open" or "cut" (got "${options.mode}")`);
  }
  const aspect: TransitionAspect = options.aspect ?? '16:9';
  const baseDims = ASPECT_DIMENSIONS[aspect];
  if (!baseDims) {
    throw new Error(`aspect must be "16:9" or "9:16" (got "${aspect}")`);
  }
  const width = options.width ?? baseDims.width;
  const height = options.height ?? baseDims.height;
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new Error(`width and height must be even (got ${width}x${height})`);
  }

  const fps = options.fps ?? 30;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 120) {
    throw new Error(`fps must be within (0, 120] (got ${fps})`);
  }

  const holdSeconds = options.holdSeconds ?? (options.mode === 'open' ? 0.35 : 0);
  if (!Number.isFinite(holdSeconds) || holdSeconds < 0) {
    throw new Error(`holdSeconds must be >= 0 (got ${holdSeconds})`);
  }
  const durationSeconds = options.durationSeconds ?? (options.mode === 'open' ? 0.65 : 0.45);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`durationSeconds must be > 0 (got ${durationSeconds})`);
  }

  const direction: TransitionDirection = options.direction ?? 'topright';
  if (!VALID_DIRECTIONS.has(direction)) {
    throw new Error(`direction must be "right" or "topright" (got "${direction}")`);
  }

  const codec: TransitionCodec = options.codec ?? 'qtrle';
  if (!VALID_CODECS.has(codec)) {
    throw new Error(`codec must be qtrle, prores_ks, or libx264 (got "${codec}")`);
  }

  const seed = options.seed ?? 42;
  const primaryColor = /^#[0-9a-fA-F]{3,6}$/.test(options.primaryColor ?? '')
    ? (options.primaryColor as string)
    : '#0D0D0D';
  const accentColor = /^#[0-9a-fA-F]{3,6}$/.test(options.accentColor ?? '')
    ? (options.accentColor as string)
    : '#E83B3B';
  const accentRatio = Math.min(Math.max(options.accentRatio ?? 0.14, 0), 1);

  const grid = generateChunkGrid({
    accentRatio,
    chunkSize: options.chunkSize,
    cols: options.cols,
    direction,
    height,
    rows: options.rows,
    seed,
    width,
  });

  const holdFrames = Math.round(holdSeconds * fps);
  const transitionFrames = Math.max(2, Math.round(durationSeconds * fps));
  const totalFrames = holdFrames + transitionFrames;
  const frames: PixelTransitionFrameStep[] = [];

  for (let i = 0; i < holdFrames; i++) {
    frames.push({
      frameIndex: i,
      phase: 'hold',
      progress: 0,
      timeSeconds: Math.round((i / fps) * 10000) / 10000,
    });
  }
  for (let i = 0; i < transitionFrames; i++) {
    const progress =
      transitionFrames > 1 ? Math.round((i / (transitionFrames - 1)) * 10000) / 10000 : 1;
    frames.push({
      frameIndex: holdFrames + i,
      phase: 'transition',
      progress,
      timeSeconds: Math.round(((holdFrames + i) / fps) * 10000) / 10000,
    });
  }

  const markSizePx = options.markSizePx ?? Math.round(Math.min(width, height) * 0.15);

  return {
    accentColor,
    accentRatio,
    aspect,
    chunkSize: grid.chunkSize,
    codec,
    direction,
    durationSeconds,
    fps,
    frameFormat: codec === 'libx264' ? 'ppm' : 'pam',
    frames,
    grid,
    height,
    holdFrames,
    holdSeconds,
    ...(options.markFile ? { markFile: options.markFile } : {}),
    markSizePx,
    mode: options.mode,
    primaryColor,
    seed,
    totalDurationSeconds: Math.round((totalFrames / fps) * 1000) / 1000,
    totalFrames,
    transitionFrames,
    width,
  };
}

export function buildTransitionEncodeArgs(plan: PixelTransitionPlan, outputFile: string): string[] {
  const inputArgs = [
    '-y',
    '-f',
    'image2pipe',
    '-vcodec',
    plan.frameFormat,
    '-framerate',
    String(plan.fps),
    '-i',
    'pipe:0',
  ];

  const isAlpha = plan.codec !== 'libx264';

  const codecArgs =
    plan.codec === 'prores_ks'
      ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16']
      : plan.codec === 'libx264'
        ? ['-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p']
        : ['-c:v', 'qtrle'];

  if (plan.markFile) {
    const markInputArgs = ['-loop', '1', '-i', plan.markFile];
    if (isAlpha) {
      const filterComplex = [
        '[0:v]format=rgba,split=2[plate][alpha_src]',
        '[alpha_src]alphaextract[a]',
        `[1:v]format=rgba,scale=${plan.markSizePx}:${plan.markSizePx}:force_original_aspect_ratio=decrease[mark]`,
        '[plate][mark]overlay=(W-w)/2:(H-h)/2:shortest=1[rgb]',
        '[rgb][a]alphamerge,format=rgba[vout]',
      ].join(';');
      return [
        ...inputArgs,
        ...markInputArgs,
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-t',
        String(plan.totalDurationSeconds),
        ...codecArgs,
        outputFile,
      ];
    }
    const filterComplex = [
      `[1:v]format=rgba,scale=${plan.markSizePx}:${plan.markSizePx}:force_original_aspect_ratio=decrease[mark]`,
      '[0:v][mark]overlay=(W-w)/2:(H-h)/2:shortest=1[vout]',
    ].join(';');
    return [
      ...inputArgs,
      ...markInputArgs,
      '-filter_complex',
      filterComplex,
      '-map',
      '[vout]',
      '-t',
      String(plan.totalDurationSeconds),
      ...codecArgs,
      outputFile,
    ];
  }

  return [...inputArgs, ...(isAlpha ? ['-vf', 'format=rgba'] : []), ...codecArgs, outputFile];
}

/** Render one deterministic PAM (P7 RGBA) frame buffer for piping to FFmpeg. */
export function renderTransitionFramePam(
  grid: ChunkGrid,
  mask: ChunkMask,
  colors: { accentColor: string; primaryColor: string }
): Uint8Array {
  const [pr, pg, pb] = parseHexColor(colors.primaryColor, [13, 13, 13]);
  const [ar, ag, ab] = parseHexColor(colors.accentColor, [232, 59, 59]);
  const header = Buffer.from(
    `P7\nWIDTH ${grid.width}\nHEIGHT ${grid.height}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`,
    'ascii'
  );
  const pixelBytes = grid.width * grid.height * 4;
  const out = new Uint8Array(header.length + pixelBytes);
  out.set(header, 0);

  const offset = header.length;
  for (let i = 0; i < grid.chunks.length; i++) {
    if (!mask.mask[i]) continue;
    const cell = grid.chunks[i];
    if (!cell) continue;
    const r = cell.accent ? ar : pr;
    const g = cell.accent ? ag : pg;
    const b = cell.accent ? ab : pb;

    for (let dy = 0; dy < cell.h; dy++) {
      let rowPos = offset + ((cell.y + dy) * grid.width + cell.x) * 4;
      for (let dx = 0; dx < cell.w; dx++) {
        out[rowPos] = r;
        out[rowPos + 1] = g;
        out[rowPos + 2] = b;
        out[rowPos + 3] = 255;
        rowPos += 4;
      }
    }
  }
  return out;
}

/** Render one deterministic PPM (P6 RGB) frame buffer for opaque encodes. */
export function renderTransitionFramePpm(
  grid: ChunkGrid,
  mask: ChunkMask,
  colors: { accentColor: string; primaryColor: string }
): Uint8Array {
  const [pr, pg, pb] = parseHexColor(colors.primaryColor, [13, 13, 13]);
  const [ar, ag, ab] = parseHexColor(colors.accentColor, [232, 59, 59]);
  const header = Buffer.from(`P6\n${grid.width} ${grid.height}\n255\n`, 'ascii');
  const pixelBytes = grid.width * grid.height * 3;
  const out = new Uint8Array(header.length + pixelBytes);
  out.set(header, 0);

  const offset = header.length;
  for (let i = 0; i < grid.chunks.length; i++) {
    if (!mask.mask[i]) continue;
    const cell = grid.chunks[i];
    if (!cell) continue;
    const r = cell.accent ? ar : pr;
    const g = cell.accent ? ag : pg;
    const b = cell.accent ? ab : pb;

    for (let dy = 0; dy < cell.h; dy++) {
      let rowPos = offset + ((cell.y + dy) * grid.width + cell.x) * 3;
      for (let dx = 0; dx < cell.w; dx++) {
        out[rowPos] = r;
        out[rowPos + 1] = g;
        out[rowPos + 2] = b;
        rowPos += 3;
      }
    }
  }
  return out;
}

/** Render one deterministic SVG frame snapshot (useful for previews and debugging). */
export function renderTransitionFrameSvg(
  grid: ChunkGrid,
  mask: ChunkMask,
  colors: { accentColor: string; primaryColor: string }
): string {
  const rects: string[] = [];
  for (let i = 0; i < grid.chunks.length; i++) {
    if (!mask.mask[i]) continue;
    const cell = grid.chunks[i];
    if (!cell) continue;
    const fill = cell.accent ? colors.accentColor : colors.primaryColor;
    rects.push(
      `<rect x="${cell.x}" y="${cell.y}" width="${cell.w}" height="${cell.h}" fill="${fill}"/>`
    );
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${grid.width} ${grid.height}" width="${grid.width}" height="${grid.height}">${rects.join('')}</svg>`;
}

async function renderTransition(plan: PixelTransitionPlan, outputFile: string): Promise<void> {
  mkdirSync(dirname(outputFile), { recursive: true });
  const args = buildTransitionEncodeArgs(plan, outputFile);

  await new Promise<void>((resolveRun, rejectRun) => {
    const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.once('error', (err) => rejectRun(err));
    proc.once('close', (code) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`ffmpeg exited ${code ?? 'null'}: ${stderr.slice(0, 400)}`));
    });

    (async () => {
      try {
        for (const step of plan.frames) {
          const mask = computeChunkMaskAtProgress(plan.grid, step.progress, plan.mode);
          const frameBuf =
            plan.frameFormat === 'pam'
              ? renderTransitionFramePam(plan.grid, mask, {
                  accentColor: plan.accentColor,
                  primaryColor: plan.primaryColor,
                })
              : renderTransitionFramePpm(plan.grid, mask, {
                  accentColor: plan.accentColor,
                  primaryColor: plan.primaryColor,
                });
          if (!proc.stdin.write(frameBuf)) {
            await new Promise<void>((res) => proc.stdin.once('drain', res));
          }
        }
        proc.stdin.end();
      } catch (err) {
        proc.kill();
        rejectRun(err);
      }
    })();
  });
}

async function main(): Promise<void> {
  const mode = (arg('mode') ?? 'open') as TransitionMode;
  const aspect = (arg('aspect') ?? '16:9') as TransitionAspect;
  const direction = (arg('direction') ?? 'topright') as TransitionDirection;
  const codec = (arg('codec') ?? 'qtrle') as TransitionCodec;
  const primaryColor = arg('primary-color') ?? '#0D0D0D';
  const accentColor = arg('accent-color') ?? '#E83B3B';
  const markFile = arg('mark');
  const fps = arg('fps') ? Number(arg('fps')) : undefined;
  const holdSeconds = arg('hold') ? Number(arg('hold')) : undefined;
  const durationSeconds = arg('duration') ? Number(arg('duration')) : undefined;
  const seed = arg('seed') ? Number(arg('seed')) : undefined;
  const chunkSize = arg('chunk-size') ? Number(arg('chunk-size')) : undefined;
  const dryRun = process.argv.includes('--dry-run');
  const force = process.argv.includes('--force');

  let plan: PixelTransitionPlan;
  try {
    plan = buildPixelTransitionPlan({
      accentColor,
      aspect,
      chunkSize,
      codec,
      direction,
      durationSeconds,
      fps,
      holdSeconds,
      markFile,
      mode,
      primaryColor,
      seed,
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const defaultExt = plan.codec === 'libx264' ? 'mp4' : 'mov';
  const outputFile = resolve(arg('out') ?? `pixel-transition-${plan.mode}.${defaultExt}`);
  const ffmpegArgs = buildTransitionEncodeArgs(plan, outputFile);

  if (dryRun) {
    const payload = {
      aspect: plan.aspect,
      chunkCount: plan.grid.chunks.length,
      chunkSize: plan.chunkSize,
      codec: plan.codec,
      cols: plan.grid.cols,
      direction: plan.direction,
      dryRun: true,
      durationSeconds: plan.durationSeconds,
      ffmpegCommand: ['ffmpeg', ...ffmpegArgs],
      fps: plan.fps,
      frameFormat: plan.frameFormat,
      height: plan.height,
      holdFrames: plan.holdFrames,
      holdSeconds: plan.holdSeconds,
      ...(plan.markFile ? { markFile: plan.markFile, markSizePx: plan.markSizePx } : {}),
      mode: plan.mode,
      outputFile,
      primaryColor: plan.primaryColor,
      accentColor: plan.accentColor,
      rows: plan.grid.rows,
      seed: plan.seed,
      totalDurationSeconds: plan.totalDurationSeconds,
      totalFrames: plan.totalFrames,
      transitionFrames: plan.transitionFrames,
      width: plan.width,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  if (existsSync(outputFile) && !force) {
    fail(`refusing to overwrite existing file ${outputFile} (pass --force to replace)`);
  }
  if (plan.markFile && !existsSync(resolve(plan.markFile))) {
    fail(`mark file not found: ${plan.markFile}`);
  }

  await renderTransition(plan, outputFile);
  process.stdout.write(
    `${JSON.stringify(
      {
        codec: plan.codec,
        mode: plan.mode,
        outputFile,
        totalDurationSeconds: plan.totalDurationSeconds,
        totalFrames: plan.totalFrames,
      },
      null,
      2
    )}\n`
  );
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    fail(err instanceof Error ? err.message : String(err));
  });
}
