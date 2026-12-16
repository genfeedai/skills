#!/usr/bin/env bun
/**
 * carousel-renderer: turn a slide spec (JSON) into branded PNG slides and a PDF
 * using a locally installed Chrome or Chromium. No API calls, no npm packages.
 *
 *   bun run scripts/render.ts --spec carousel.json [--format tiktok] [--out out/carousel] [--dry-run]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SLIDE_TYPES = ['cover', 'content', 'quote', 'stat', 'cta', 'photo'] as const;
type SlideType = (typeof SLIDE_TYPES)[number];
type Format = keyof typeof SIZES;

const TEXT_STYLES = ['outline', 'card'] as const;
const TEXT_POSITIONS = ['top', 'center', 'bottom'] as const;

export interface Brand {
  accent: string;
  background: string;
  fontFamily: string;
  fontFile?: string;
  foreground: string;
  handle: string;
  muted: string;
  name: string;
}

export interface Slide {
  body?: string;
  bullets?: string[];
  caption?: string;
  eyebrow?: string;
  /** photo: CSS object-position that the crop keeps, such as "50% 20%". */
  focus?: string;
  /** photo: local image path, relative to the spec file. */
  image?: string;
  stat?: string;
  /** photo: where the text block sits. */
  textPosition?: (typeof TEXT_POSITIONS)[number];
  /** photo: white text with a dark outline, or dark text on white cards. */
  textStyle?: (typeof TEXT_STYLES)[number];
  title?: string;
  type: SlideType;
}

export interface Spec {
  brand?: Partial<Brand>;
  format?: Format;
  slides: Slide[];
}

const SIZES = {
  instagram: { height: 1350, width: 1080 },
  linkedin: { height: 1350, width: 1080 },
  square: { height: 1080, width: 1080 },
  tiktok: { height: 1920, width: 1080 },
} as const;

const MAX_SLIDES = { instagram: 20, linkedin: 300, square: 20, tiktok: 35 } as const;

/** Space kept free of text on tall slides, where the app draws its own interface. */
const PADDING = { default: '96px 88px 140px', tiktok: '220px 130px 400px' } as const;

export const DEFAULT_BRAND: Brand = {
  accent: '#7c5cff',
  background: '#0b0b10',
  fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  foreground: '#f5f5f7',
  handle: '',
  muted: '#9a9aa8',
  name: '',
};

/** Playwright's downloaded browsers, newest build first. */
function playwrightBrowsers(): string[] {
  const caches = ['Library/Caches/ms-playwright', '.cache/ms-playwright'];
  return caches
    .map((folder) => join(homedir(), folder))
    .filter((folder) => existsSync(folder))
    .flatMap((folder) =>
      [
        ...new Bun.Glob(
          'chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell'
        ).scanSync(folder),
        ...new Bun.Glob('chromium-*/chrome-linux64/chrome').scanSync(folder),
      ].map((file) => join(folder, file))
    )
    .sort((a, b) => Number(b.match(/-(\d+)\//)?.[1]) - Number(a.match(/-(\d+)\//)?.[1]));
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/pw-browsers/chromium/chrome-linux64/chrome',
  '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  ...playwrightBrowsers(),
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`carousel-renderer: ${message}\n`);
  process.exit(1);
}

function esc(value: string | undefined): string {
  return (value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeColor(value: string, fallback: string): string {
  return /^#[0-9a-fA-F]{3,8}$/.test(value) || /^(rgb|hsl)a?\([\d\s.,%/]+\)$/.test(value)
    ? value
    : fallback;
}

function safeFont(value: string, fallback: string): string {
  return /^[\w\s,'"-]+$/.test(value) ? value : fallback;
}

function titleSize(text: string | undefined, base: number): number {
  const length = (text ?? '').length;
  if (length > 90) return Math.round(base * 0.6);
  if (length > 60) return Math.round(base * 0.75);
  if (length > 30) return Math.round(base * 0.9);
  return base;
}

function safeFocus(value: string | undefined): string {
  return value && /^\d{1,3}% \d{1,3}%$/.test(value) ? value : '50% 20%';
}

function photoHtml(slide: Slide): string {
  const image = pathToFileURL(resolve(slide.image ?? '')).href;
  const style = slide.textStyle ?? 'outline';
  const size = titleSize(slide.title, 72);
  const title = slide.title
    ? `<h1 class="${style}" style="font-size:${size}px"><span>${esc(slide.title)}</span></h1>`
    : '';
  return `<section class="slide photo ${slide.textPosition ?? 'center'}"><img src="${esc(image)}" alt="" style="object-position:${safeFocus(slide.focus)}">${title}</section>`;
}

function slideHtml(slide: Slide, index: number, total: number, brand: Brand): string {
  if (slide.type === 'photo') return photoHtml(slide);
  const bullets = (slide.bullets ?? []).map((item) => `<li>${esc(item)}</li>`).join('');
  const eyebrow = slide.eyebrow ? `<p class="eyebrow">${esc(slide.eyebrow)}</p>` : '';
  const body = slide.body ? `<p class="body">${esc(slide.body)}</p>` : '';
  const list = bullets ? `<ul>${bullets}</ul>` : '';
  const caption = slide.caption ? `<p class="caption">${esc(slide.caption)}</p>` : '';
  const base = slide.type === 'cover' ? 104 : slide.type === 'stat' ? 64 : 76;
  const title = slide.title
    ? `<h1 style="font-size:${titleSize(slide.title, base)}px">${esc(slide.title)}</h1>`
    : '';
  const stat = slide.type === 'stat' && slide.stat ? `<p class="stat">${esc(slide.stat)}</p>` : '';
  const footer = `<footer><span>${esc(brand.handle || brand.name)}</span><span>${index + 1} / ${total}</span></footer>`;
  return `<section class="slide ${slide.type}">${eyebrow}${stat}${title}${body}${list}${caption}${footer}</section>`;
}

/** Returns the problems that would give a broken or blank slide. */
export function checkSlides(slides: Slide[]): string[] {
  return slides.flatMap((slide, index) => {
    const at = `slide ${index + 1}`;
    if (!SLIDE_TYPES.includes(slide.type)) return [`${at}: unknown type "${slide.type}"`];
    if (slide.type !== 'photo') return [];
    const problems: string[] = [];
    if (!slide.image) problems.push(`${at}: a photo slide needs "image"`);
    else if (!existsSync(slide.image)) problems.push(`${at}: image not found: ${slide.image}`);
    if (slide.textStyle && !TEXT_STYLES.includes(slide.textStyle))
      problems.push(`${at}: unknown textStyle "${slide.textStyle}"`);
    if (slide.textPosition && !TEXT_POSITIONS.includes(slide.textPosition))
      problems.push(`${at}: unknown textPosition "${slide.textPosition}"`);
    return problems;
  });
}

/** Builds the page for every slide, or for the one at `only` with its real page number. */
export function buildHtml(spec: Spec, brand: Brand, format: Format, only?: number): string {
  const { width, height } = SIZES[format];
  const padding = format === 'tiktok' ? PADDING.tiktok : PADDING.default;
  const fontFace = brand.fontFile
    ? `@font-face{font-family:'BrandFont';src:url('${pathToFileURL(resolve(brand.fontFile)).href}');}`
    : '';
  const family = brand.fontFile ? `'BrandFont', ${brand.fontFamily}` : brand.fontFamily;
  const total = spec.slides.length;
  const slides = spec.slides
    .map((slide, index) => slideHtml(slide, index, total, brand))
    .filter((_, index) => only === undefined || index === only)
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
${fontFace}
@page{size:${width}px ${height}px;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:${brand.background};-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:${family};color:${brand.foreground}}
.slide{position:relative;width:${width}px;height:${height}px;padding:${padding};display:flex;flex-direction:column;justify-content:center;gap:36px;background:${brand.background};page-break-after:always;overflow:hidden}
.slide:not(.photo)::before{content:'';position:absolute;left:88px;top:72px;width:96px;height:10px;border-radius:5px;background:${brand.accent}}
.eyebrow{font-size:30px;letter-spacing:.14em;text-transform:uppercase;color:${brand.accent};font-weight:700}
h1{font-weight:800;line-height:1.08;letter-spacing:-.02em}
.body{font-size:44px;line-height:1.35;color:${brand.foreground}}
ul{list-style:none;display:flex;flex-direction:column;gap:26px}
li{font-size:42px;line-height:1.3;padding-left:56px;position:relative}
li::before{content:'';position:absolute;left:0;top:.45em;width:24px;height:24px;border-radius:50%;background:${brand.accent}}
.caption{font-size:32px;color:${brand.muted}}
.stat{font-size:220px;line-height:1;font-weight:900;color:${brand.accent};letter-spacing:-.04em}
.quote h1{font-weight:600;font-style:italic}
.cover{justify-content:flex-end}
.cta{align-items:flex-start}
footer{position:absolute;left:88px;right:88px;bottom:64px;display:flex;justify-content:space-between;font-size:28px;color:${brand.muted}}
.photo{align-items:center;text-align:center}
.photo.top{justify-content:flex-start}
.photo.bottom{justify-content:flex-end}
.photo img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.photo h1{position:relative;font-weight:700;letter-spacing:-.01em;white-space:pre-line;overflow-wrap:anywhere;max-width:100%}
.photo .outline{color:#fff;line-height:1.2;-webkit-text-stroke:12px #000;paint-order:stroke fill;stroke-linejoin:round}
.photo .card{color:#111;line-height:1.5}
.photo .card span{background:#fff;border-radius:14px;padding:.1em .34em;box-decoration-break:clone;-webkit-box-decoration-break:clone}
</style></head><body>
${slides}
</body></html>`;
}

function findChrome(): string {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return fail('no Chrome or Chromium found. Install one or set CHROME_PATH to its binary.');
}

/**
 * Runs the browser until it reports the file written, then stops it: headless
 * Chromium can take ten seconds to shut down, or never do it.
 */
async function chrome(binary: string, target: string, flags: string[]): Promise<void> {
  rmSync(target, { force: true });
  // Never the person's own profile: a browser they have open holds its lock.
  const profile = mkdtempSync(join(tmpdir(), 'carousel-'));
  const run = Bun.spawn(
    [
      binary,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--allow-file-access-from-files',
      ...flags,
    ],
    { stderr: 'pipe', stdin: 'ignore', stdout: 'ignore' }
  );
  const timer = setTimeout(() => run.kill('SIGKILL'), 120_000);
  const decoder = new TextDecoder();
  let log = '';
  let written = false;
  for await (const chunk of run.stderr) {
    log += decoder.decode(chunk, { stream: true });
    written = /bytes written to file/.test(log);
    if (written) break;
  }
  run.kill('SIGKILL');
  const status = await run.exited;
  clearTimeout(timer);
  rmSync(profile, { force: true, maxRetries: 5, recursive: true });
  if (!written || !existsSync(target)) {
    fail(`the browser wrote no file at ${target} (exit ${status}): ${log.slice(-400)}`);
  }
}

async function main(): Promise<void> {
  const specPath = arg('spec');
  if (!specPath) fail('--spec <file.json> is required');
  const spec = JSON.parse(readFileSync(resolve(specPath), 'utf8')) as Spec;
  if (!Array.isArray(spec.slides) || spec.slides.length < 2) {
    fail('spec.slides needs at least 2 slides');
  }
  const format = (arg('format') ?? spec.format ?? 'instagram') as Format;
  if (!(format in SIZES)) fail(`unknown format "${format}"`);
  if (spec.slides.length > MAX_SLIDES[format]) {
    fail(`${format} allows at most ${MAX_SLIDES[format]} slides`);
  }
  const base = dirname(resolve(specPath));
  spec.slides = spec.slides.map((slide) =>
    slide.image ? { ...slide, image: resolve(base, slide.image) } : slide
  );
  const problems = checkSlides(spec.slides);
  if (problems.length > 0) fail(problems.join('\n'));
  const { width, height } = SIZES[format];
  const merged = { ...DEFAULT_BRAND, ...spec.brand };
  const brand: Brand = {
    ...merged,
    accent: safeColor(merged.accent, DEFAULT_BRAND.accent),
    background: safeColor(merged.background, DEFAULT_BRAND.background),
    fontFamily: safeFont(merged.fontFamily, DEFAULT_BRAND.fontFamily),
    foreground: safeColor(merged.foreground, DEFAULT_BRAND.foreground),
    muted: safeColor(merged.muted, DEFAULT_BRAND.muted),
  };
  const out = resolve(arg('out') ?? 'carousel-out');
  const dryRun = process.argv.includes('--dry-run');

  const files = spec.slides.map((_, index) => `slide-${String(index + 1).padStart(2, '0')}.png`);
  const plan = { files, format, height, out, pdf: 'carousel.pdf', width };
  if (dryRun) {
    process.stdout.write(`${JSON.stringify({ dryRun: true, ...plan }, null, 2)}\n`);
    return;
  }

  const binary = findChrome();
  mkdirSync(out, { recursive: true });
  const htmlPath = join(out, 'carousel.html');
  writeFileSync(htmlPath, buildHtml(spec, brand, format));

  // One page per slide: render each by hiding the others via a URL fragment-free
  // per-slide HTML file, so the screenshot is exactly one slide.
  for (const [index, file] of files.entries()) {
    const page = join(out, `.slide-${index + 1}.html`);
    writeFileSync(page, buildHtml(spec, brand, format, index));
    const target = join(out, file);
    await chrome(binary, target, [
      `--screenshot=${target}`,
      `--window-size=${width},${height}`,
      pathToFileURL(page).href,
    ]);
    rmSync(page);
  }

  const pdf = join(out, 'carousel.pdf');
  await chrome(binary, pdf, [
    '--no-pdf-header-footer',
    `--print-to-pdf=${pdf}`,
    pathToFileURL(htmlPath).href,
  ]);

  const manifest = {
    ...plan,
    renderedAt: new Date().toISOString(),
    slides: spec.slides.length,
  };
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.main) await main();
