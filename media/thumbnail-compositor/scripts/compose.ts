#!/usr/bin/env bun
/**
 * thumbnail-compositor: composite three branded thumbnail variants (backdrop,
 * optional headline text, deterministic brand signature) with local Chrome or
 * Chromium. Supports video-brand-profile V2 per-format signature placement
 * (livestream_16x9, thumbnail_16x9, cover_9x16), text-free artwork mode
 * (textPolicy: "none"), and optional --check-text OCR QA via local tesseract.
 * No API calls, no npm packages.
 *
 *   bun run scripts/compose.ts --spec thumbs.json [--profile brand.profile.json] \
 *     [--out out/thumbs] [--scale 1] [--check-text] [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type Mode = 'livestream' | 'recap' | 'short';
export type FormatKey = 'cover_9x16' | 'livestream_16x9' | 'thumbnail_16x9';
export type Corner = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
export type SignaturePosition =
  | Corner
  | 'lower-left'
  | 'lower-right'
  | 'upper-left'
  | 'upper-right';
export type TextPolicy = 'allow' | 'none';

export interface SignaturePlacement {
  anchor?: 'center' | 'top-left';
  asset?: string;
  color?: string;
  colorOnLight?: string;
  corner?: Corner;
  file?: string;
  insetRatio?: number;
  insetXRatio?: number;
  insetYRatio?: number;
  position?: SignaturePosition;
  sizePx?: number;
  sizeRatio?: number;
  widthRatio?: number;
  x?: number;
  xRatio?: number;
  y?: number;
  yRatio?: number;
}

export interface ResolvedSignatureBox {
  asset: string;
  color?: string;
  height: number;
  left: number;
  top: number;
  width: number;
}

export interface V2FormatBlock {
  canvas?: [number, number];
  captions?: {
    font?: string;
    maxWords?: number;
  };
  signature?: SignaturePlacement;
  textPolicy?: TextPolicy;
}

export interface Profile {
  accent: string;
  colors?: {
    accentRed?: string;
    ink?: string;
    white?: string;
  };
  dark: string;
  fontFamily: string;
  fontFile?: string;
  formats?: Partial<Record<FormatKey, V2FormatBlock>>;
  light: string;
  maxWords: number;
  profileVersion?: string;
  signature?: SignaturePlacement & {
    assets?: Record<string, string>;
  };
  textPolicy?: TextPolicy;
  typography?: {
    displayFamily?: string;
  };
  uppercase: boolean;
  version: string;
}

export interface Variant {
  accentWord?: string;
  allowedWords?: string[];
  backdropFile?: string;
  backdropGradient?: [string, string];
  hypothesis: string;
  name: string;
  scrim?: number;
  signature?: Partial<SignaturePlacement>;
  text?: string[];
}

export interface Spec {
  allowedWords?: string[];
  format?: FormatKey;
  mode: Mode;
  profile?: Partial<Profile>;
  textPolicy?: TextPolicy;
  variants: Variant[];
}

export interface OcrProbeResult {
  available: boolean;
  engine: 'tesseract';
  hits: string[];
  rawText: string;
  status: 'error' | 'ok' | 'unavailable';
}

export interface ThumbnailTextQaResult {
  detail: string;
  hits: string[];
  status: 'FAIL' | 'PASS' | 'unavailable';
  variant: string;
}

export interface ResolvedFormatContext {
  formatKey: FormatKey;
  height: number;
  profile: Profile;
  signatureBox?: ResolvedSignatureBox;
  sourceCanvas?: [number, number];
  textPolicy: TextPolicy;
  width: number;
}

const BASE: Record<Mode, { formatKey: FormatKey; height: number; width: number }> = {
  livestream: { formatKey: 'livestream_16x9', height: 720, width: 1280 },
  recap: { formatKey: 'thumbnail_16x9', height: 720, width: 1280 },
  short: { formatKey: 'cover_9x16', height: 1920, width: 1080 },
};

const FORMAT_TO_BASE: Record<FormatKey, { height: number; width: number }> = {
  cover_9x16: { height: 1920, width: 1080 },
  livestream_16x9: { height: 720, width: 1280 },
  thumbnail_16x9: { height: 720, width: 1280 },
};

const DEFAULT_PROFILE: Profile = {
  accent: '#7c5cff',
  dark: '#0b0b10',
  fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  light: '#f5f5f7',
  maxWords: 4,
  uppercase: true,
  version: 'unversioned',
};

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/brave-browser',
  '/opt/pw-browsers/chromium/chrome-linux64/chrome',
  '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome'),
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`thumbnail-compositor: ${message}\n`);
  process.exit(1);
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeColor(value: string | undefined, fallback: string): string {
  return value && /^#[0-9a-fA-F]{3,8}$/.test(value) ? value : fallback;
}

function safeFont(value: string | undefined, fallback: string): string {
  return value && /^[\w\s,'"-]+$/.test(value) ? value : fallback;
}

function fileUrl(path: string): string {
  const full = resolve(path);
  if (!existsSync(full)) fail(`file not found: ${full}`);
  return pathToFileURL(full).href;
}

function findChrome(): string {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return fail('no Chrome or Chromium found. Install one or set CHROME_PATH.');
}

/** Words as the viewer counts them: split on whitespace, ignore empties. */
export function wordCount(lines: string[]): number {
  return lines.join(' ').split(/\s+/).filter(Boolean).length;
}

/**
 * Resolve exact top-left pixel placement for a brand signature mark on a
 * canvas of `canvasWidth x canvasHeight`. Supports:
 * 1. Exact pixel coordinates (`x`, `y`, `sizePx`, `anchor: 'top-left' | 'center'`),
 *    proportionally scaled when `sourceCanvas` differs from target canvas.
 * 2. Ratio coordinates (`xRatio`, `yRatio`, `sizeRatio`, `anchor`).
 * 3. Per-axis inset ratios (`insetXRatio`, `insetYRatio`, `sizeRatio`, `position`/`corner`).
 * 4. Legacy v1 corner placement (`corner`, `widthRatio`, `insetRatio`).
 */
export function resolveSignatureBox(
  sig: SignaturePlacement,
  canvasWidth: number,
  canvasHeight: number,
  sourceCanvas?: [number, number]
): ResolvedSignatureBox {
  const asset = sig.file ?? sig.asset ?? '';
  if (!asset) {
    throw new Error('signature requires file or asset path');
  }

  const scaleX = sourceCanvas && sourceCanvas[0] > 0 ? canvasWidth / sourceCanvas[0] : 1;
  const scaleY = sourceCanvas && sourceCanvas[1] > 0 ? canvasHeight / sourceCanvas[1] : 1;

  let size: number;
  if (typeof sig.sizePx === 'number' && Number.isFinite(sig.sizePx) && sig.sizePx > 0) {
    size = Math.round(sig.sizePx * scaleX);
  } else if (
    typeof sig.sizeRatio === 'number' &&
    Number.isFinite(sig.sizeRatio) &&
    sig.sizeRatio > 0
  ) {
    size = Math.round(sig.sizeRatio * canvasWidth);
  } else if (
    typeof sig.widthRatio === 'number' &&
    Number.isFinite(sig.widthRatio) &&
    sig.widthRatio > 0
  ) {
    size = Math.round(sig.widthRatio * canvasWidth);
  } else {
    size = Math.round(0.075 * canvasWidth);
  }

  const anchor = sig.anchor ?? 'top-left';
  let left: number;
  let top: number;

  if (
    typeof sig.x === 'number' &&
    Number.isFinite(sig.x) &&
    typeof sig.y === 'number' &&
    Number.isFinite(sig.y)
  ) {
    const sx = sig.x * scaleX;
    const sy = sig.y * scaleY;
    left = anchor === 'center' ? Math.round(sx - size / 2) : Math.round(sx);
    top = anchor === 'center' ? Math.round(sy - size / 2) : Math.round(sy);
  } else if (
    typeof sig.xRatio === 'number' &&
    Number.isFinite(sig.xRatio) &&
    typeof sig.yRatio === 'number' &&
    Number.isFinite(sig.yRatio)
  ) {
    const sx = sig.xRatio * canvasWidth;
    const sy = sig.yRatio * canvasHeight;
    left = anchor === 'center' ? Math.round(sx - size / 2) : Math.round(sx);
    top = anchor === 'center' ? Math.round(sy - size / 2) : Math.round(sy);
  } else {
    const pos: SignaturePosition = sig.position ?? sig.corner ?? 'top-left';
    const insetX =
      typeof sig.insetXRatio === 'number' && Number.isFinite(sig.insetXRatio)
        ? Math.round(sig.insetXRatio * canvasWidth)
        : Math.round((sig.insetRatio ?? 0.0375) * canvasWidth);
    const insetY =
      typeof sig.insetYRatio === 'number' && Number.isFinite(sig.insetYRatio)
        ? Math.round(sig.insetYRatio * canvasHeight)
        : Math.round((sig.insetRatio ?? 0.0375) * canvasWidth);

    const isTop = pos.startsWith('top') || pos.startsWith('upper');
    const isLeft = pos.endsWith('left');
    left = isLeft ? insetX : canvasWidth - insetX - size;
    top = isTop ? insetY : canvasHeight - insetY - size;
  }

  return {
    asset,
    ...(sig.color ? { color: sig.color } : {}),
    height: size,
    left,
    top,
    width: size,
  };
}

export function resolveFormatContext(
  spec: Spec,
  externalProfile?: Partial<Profile>
): ResolvedFormatContext {
  const modeBase = BASE[spec.mode];
  const formatKey: FormatKey = spec.format ?? modeBase.formatKey;
  const dims = FORMAT_TO_BASE[formatKey] ?? modeBase;

  const mergedBase: Partial<Profile> = {
    ...externalProfile,
    ...spec.profile,
    formats: {
      ...externalProfile?.formats,
      ...spec.profile?.formats,
    },
  };

  const formatBlock = mergedBase.formats?.[formatKey];
  const displayFont = mergedBase.typography?.displayFamily
    ? `'${mergedBase.typography.displayFamily}', Arial, sans-serif`
    : undefined;

  const profile: Profile = {
    ...DEFAULT_PROFILE,
    ...mergedBase,
    accent: safeColor(mergedBase.accent ?? mergedBase.colors?.accentRed, DEFAULT_PROFILE.accent),
    dark: safeColor(mergedBase.dark ?? mergedBase.colors?.ink, DEFAULT_PROFILE.dark),
    fontFamily: safeFont(mergedBase.fontFamily ?? displayFont, DEFAULT_PROFILE.fontFamily),
    light: safeColor(mergedBase.light ?? mergedBase.colors?.white, DEFAULT_PROFILE.light),
    maxWords: mergedBase.maxWords ?? formatBlock?.captions?.maxWords ?? DEFAULT_PROFILE.maxWords,
    version: mergedBase.version ?? mergedBase.profileVersion ?? DEFAULT_PROFILE.version,
  };

  const textPolicy: TextPolicy =
    spec.textPolicy ?? formatBlock?.textPolicy ?? profile.textPolicy ?? 'allow';

  const formatSig = formatBlock?.signature;
  const topSig = profile.signature;
  const combinedSig: SignaturePlacement | undefined =
    formatSig || topSig
      ? {
          ...topSig,
          ...formatSig,
          asset: formatSig?.asset ?? formatSig?.file ?? topSig?.file ?? topSig?.asset,
        }
      : undefined;

  const signatureBox =
    combinedSig && (combinedSig.file || combinedSig.asset)
      ? resolveSignatureBox(combinedSig, dims.width, dims.height, formatBlock?.canvas)
      : undefined;

  return {
    formatKey,
    height: dims.height,
    profile,
    ...(signatureBox ? { signatureBox } : {}),
    ...(formatBlock?.canvas ? { sourceCanvas: formatBlock.canvas } : {}),
    textPolicy,
    width: dims.width,
  };
}

export function buildCompositorHtml(options: {
  height: number;
  previewScale?: number;
  profile: Profile;
  resolveUrl?: (path: string) => string;
  signatureBox?: ResolvedSignatureBox;
  textPolicy?: TextPolicy;
  variant: Variant;
  width: number;
}): string {
  const { height, profile, variant, width } = options;
  const previewScale = options.previewScale ?? 1;
  const resolveUrl = options.resolveUrl ?? fileUrl;
  const textPolicy = options.textPolicy ?? 'allow';

  const backdrop = variant.backdropFile
    ? `url('${resolveUrl(variant.backdropFile)}') center / cover no-repeat`
    : `linear-gradient(135deg, ${safeColor(variant.backdropGradient?.[0], profile.dark)}, ${safeColor(variant.backdropGradient?.[1], '#1a1a24')})`;

  const rawLines = textPolicy === 'none' ? [] : (variant.text ?? []);
  const hasText = rawLines.length > 0 && wordCount(rawLines) > 0;

  // Text-free mode (or empty text) stamps ONLY the brand signature without a dark scrim
  // unless an explicit scrim > 0 is requested on the variant.
  const defaultScrim = hasText ? 0.35 : 0;
  const scrim = Math.min(Math.max(variant.scrim ?? defaultScrim, 0), 0.9);
  const scrimEl = scrim > 0 ? '<div class="scrim"></div>' : '';

  const fontFace = profile.fontFile
    ? `@font-face{font-family:'BrandFont';src:url('${resolveUrl(profile.fontFile)}');}`
    : '';
  const family = profile.fontFile ? `'BrandFont', ${profile.fontFamily}` : profile.fontFamily;

  const lines = hasText
    ? rawLines.map((line) => {
        const shown = profile.uppercase ? line.toUpperCase() : line;
        const safe = esc(shown);
        if (!variant.accentWord) return safe;
        const accent = esc(
          profile.uppercase ? variant.accentWord.toUpperCase() : variant.accentWord
        );
        return safe.split(accent).join(`<span class="accent">${accent}</span>`);
      })
    : [];

  const textBlock = lines.length
    ? `<div class="text">${lines.map((line) => `<div>${line}</div>`).join('')}</div>`
    : '';

  let sigBox = options.signatureBox;
  if (variant.signature) {
    const mergedSig: SignaturePlacement = {
      ...(sigBox ? { asset: sigBox.asset, color: sigBox.color } : {}),
      ...variant.signature,
    };
    if (mergedSig.file || mergedSig.asset) {
      sigBox = resolveSignatureBox(mergedSig, width, height);
    }
  }

  const sigEl = sigBox
    ? `<img alt="" class="signature" src="${resolveUrl(sigBox.asset)}" style="position:absolute;left:${sigBox.left}px;top:${sigBox.top}px;width:${sigBox.width}px;height:auto">`
    : '';

  const fontSize = width > height ? Math.round(width * 0.115) : Math.round(width * 0.17);
  const margin = Math.round(width * 0.06);

  return `<!doctype html><html><head><meta charset="utf-8"><style>
${fontFace}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${width * previewScale}px;height:${height * previewScale}px;overflow:hidden;background:${profile.dark}}
.canvas{position:relative;width:${width}px;height:${height}px;background:${backdrop};transform:scale(${previewScale});transform-origin:0 0;font-family:${family};overflow:hidden}
${scrim > 0 ? `.scrim{position:absolute;inset:0;background:rgba(0,0,0,${scrim})}` : ''}
${lines.length ? `.text{position:absolute;left:${margin}px;right:${margin}px;bottom:${margin}px;color:${profile.light};font-weight:900;line-height:1.02;letter-spacing:-.01em;font-size:${fontSize}px;text-shadow:0 4px 24px rgba(0,0,0,.5)}\n.accent{color:${profile.accent}}` : ''}
</style></head><body><div class="canvas">${scrimEl}${textBlock}${sigEl}</div></body></html>`;
}

/** Extract meaningful alphanumeric OCR word hits from raw tesseract stdout. */
export function parseOcrHits(rawText: string): string[] {
  const tokens = rawText
    .split(/\s+/)
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ''))
    .filter((t) => t.length >= 2 && /[A-Za-z0-9]{2,}/.test(t));
  return [...new Set(tokens)];
}

export function checkImageTextHits(
  imagePath: string,
  options?: {
    runner?: (
      cmd: string,
      args: string[]
    ) => { error?: NodeJS.ErrnoException; status: number | null; stdout: string };
    tesseractBin?: string;
  }
): OcrProbeResult {
  const bin = options?.tesseractBin ?? 'tesseract';
  const args = [imagePath, 'stdout', '--psm', '11'];
  const res = options?.runner
    ? options.runner(bin, args)
    : spawnSync(bin, args, { encoding: 'utf8', timeout: 60_000 });

  if (res.error && res.error.code === 'ENOENT') {
    return {
      available: false,
      engine: 'tesseract',
      hits: [],
      rawText: '',
      status: 'unavailable',
    };
  }

  if (res.status !== 0) {
    return {
      available: true,
      engine: 'tesseract',
      hits: [],
      rawText: '',
      status: 'error',
    };
  }

  const rawText = String(res.stdout ?? '');
  return {
    available: true,
    engine: 'tesseract',
    hits: parseOcrHits(rawText),
    rawText,
    status: 'ok',
  };
}

export function evaluateThumbnailTextQa(options: {
  allowedWords?: string[];
  ocr: OcrProbeResult;
  textPolicy: TextPolicy;
  variantName: string;
}): ThumbnailTextQaResult {
  const { ocr, textPolicy, variantName } = options;
  if (!ocr.available || ocr.status === 'unavailable') {
    return {
      detail: 'tesseract unavailable; OCR text QA skipped',
      hits: [],
      status: 'unavailable',
      variant: variantName,
    };
  }
  if (ocr.status === 'error') {
    return {
      detail: 'tesseract exited with an error; OCR text QA inconclusive',
      hits: [],
      status: 'unavailable',
      variant: variantName,
    };
  }

  const allowed = new Set((options.allowedWords ?? []).map((w) => w.toLowerCase()));
  const unexpected = ocr.hits.filter((token) => !allowed.has(token.toLowerCase()));

  if (textPolicy === 'none') {
    if (unexpected.length > 0) {
      return {
        detail: `unwanted text detected on text-free thumbnail: ${unexpected.join(', ')}`,
        hits: unexpected,
        status: 'FAIL',
        variant: variantName,
      };
    }
    return {
      detail: 'no unwanted text detected on text-free thumbnail',
      hits: [],
      status: 'PASS',
      variant: variantName,
    };
  }

  return {
    detail:
      ocr.hits.length > 0
        ? `detected ${ocr.hits.length} OCR token(s): ${ocr.hits.join(', ')}`
        : 'no OCR tokens detected',
    hits: ocr.hits,
    status: 'PASS',
    variant: variantName,
  };
}

export function validateSpecVariants(spec: Spec, ctx: ResolvedFormatContext): string[] {
  const problems: string[] = [];
  if (!Array.isArray(spec.variants) || spec.variants.length !== 3) {
    problems.push(
      'exactly three variants are required: three different hypotheses, one true promise'
    );
    return problems;
  }

  for (const variant of spec.variants) {
    if (!variant.name || !variant.hypothesis) {
      problems.push('every variant needs a name and a hypothesis');
    }
    const lines = variant.text ?? [];
    const words = wordCount(lines);
    if (ctx.textPolicy === 'none') {
      if (words > 0) {
        problems.push(`${variant.name}: text is disallowed when textPolicy is "none"`);
      }
      continue;
    }
    if (lines.length > 2) problems.push(`${variant.name}: at most 2 lines of text`);
    if (words > ctx.profile.maxWords) {
      problems.push(`${variant.name}: ${words} words, the profile allows ${ctx.profile.maxWords}`);
    }
    if (
      variant.accentWord &&
      !lines.join(' ').toLowerCase().includes(variant.accentWord.toLowerCase())
    ) {
      problems.push(`${variant.name}: accentWord is not in the text`);
    }
  }
  return problems;
}

function shot(
  binary: string,
  html: string,
  out: string,
  width: number,
  height: number,
  scale: number,
  tmp: string
): void {
  writeFileSync(tmp, html);
  const result = spawnSync(
    binary,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      '--allow-file-access-from-files',
      `--force-device-scale-factor=${scale}`,
      `--screenshot=${out}`,
      `--window-size=${width},${height}`,
      pathToFileURL(tmp).href,
    ],
    { encoding: 'utf8', timeout: 120_000 }
  );
  rmSync(tmp, { force: true });
  if (result.status !== 0) fail(`chrome exited ${result.status}: ${result.stderr.slice(0, 300)}`);
}

function main(): void {
  const specPath = arg('spec');
  if (!specPath) fail('--spec <file.json> is required');
  const spec = JSON.parse(readFileSync(resolve(specPath), 'utf8')) as Spec;
  if (!(spec.mode in BASE)) fail('mode must be livestream, recap or short');

  const profilePath = arg('profile');
  const externalProfile = profilePath
    ? (JSON.parse(readFileSync(resolve(profilePath), 'utf8')) as Partial<Profile>)
    : undefined;

  const ctx = resolveFormatContext(spec, externalProfile);
  const problems = validateSpecVariants(spec, ctx);
  if (problems.length) fail(problems.join('; '));

  const { height, profile, signatureBox, textPolicy, width } = ctx;
  const scale = Math.min(Math.max(Number(arg('scale') ?? 1), 1), 3);
  const out = resolve(arg('out') ?? 'thumbnail-out');
  const checkText = process.argv.includes('--check-text');
  const letters = ['a', 'b', 'c'];
  const plan = spec.variants.map((variant, index) => ({
    export: `variant-${letters[index]}.png`,
    exportSize: `${width * scale}x${height * scale}`,
    name: variant.name,
    preview: `variant-${letters[index]}.small.png`,
  }));

  if (process.argv.includes('--dry-run')) {
    process.stdout.write(
      `${JSON.stringify(
        {
          checkText,
          dryRun: true,
          format: ctx.formatKey,
          mode: spec.mode,
          plan,
          profileVersion: profile.version,
          ...(signatureBox ? { signatureBox } : {}),
          textPolicy,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  const binary = findChrome();
  mkdirSync(out, { recursive: true });
  // The small preview mimics the related-videos size: 168 px wide for 16:9.
  const previewWidth = width > height ? 168 : 94;
  const previewScale = previewWidth / width;
  const previewHeight = Math.round(height * previewScale);
  spec.variants.forEach((variant, index) => {
    const tag = letters[index];
    shot(
      binary,
      buildCompositorHtml({
        height,
        previewScale: 1,
        profile,
        signatureBox,
        textPolicy,
        variant,
        width,
      }),
      join(out, `variant-${tag}.png`),
      width,
      height,
      scale,
      join(out, `.${tag}.html`)
    );
    shot(
      binary,
      buildCompositorHtml({
        height,
        previewScale,
        profile,
        signatureBox,
        textPolicy,
        variant,
        width,
      }),
      join(out, `variant-${tag}.small.png`),
      previewWidth,
      previewHeight,
      1,
      join(out, `.${tag}-small.html`)
    );
  });

  let qa:
    | {
        checkedAt: string;
        engine: 'tesseract';
        results: ThumbnailTextQaResult[];
        status: 'FAIL' | 'PASS' | 'unavailable';
      }
    | undefined;

  if (checkText) {
    const results = spec.variants.map((variant, index) => {
      const tag = letters[index];
      const imagePath = join(out, `variant-${tag}.png`);
      const ocr = checkImageTextHits(imagePath);
      return evaluateThumbnailTextQa({
        allowedWords: [...(spec.allowedWords ?? []), ...(variant.allowedWords ?? [])],
        ocr,
        textPolicy,
        variantName: variant.name,
      });
    });
    const overallStatus = results.some((r) => r.status === 'FAIL')
      ? 'FAIL'
      : results.every((r) => r.status === 'unavailable')
        ? 'unavailable'
        : 'PASS';
    qa = {
      checkedAt: new Date().toISOString(),
      engine: 'tesseract',
      results,
      status: overallStatus,
    };
  }

  const manifest = {
    fonts: profile.fontFile ? ['BrandFont (file)'] : [profile.fontFamily],
    format: ctx.formatKey,
    mode: spec.mode,
    profileVersion: profile.version,
    ...(qa ? { qa } : {}),
    renderedAt: new Date().toISOString(),
    ...(signatureBox ? { signatureBox } : {}),
    textPolicy,
    variants: spec.variants.map((variant, index) => ({
      ...plan[index],
      hypothesis: variant.hypothesis,
      text: textPolicy === 'none' ? null : (variant.text ?? null),
    })),
  };
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  if (qa?.status === 'FAIL') {
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
