#!/usr/bin/env bun
/**
 * slideshow-factory: brief in, reviewed-ready photo slideshows out.
 *
 *   bun run scripts/factory.ts copy   --brief brief.json --out week-01 [--writer agy|codex] [--model <id>]
 *   bun run scripts/factory.ts images --brief brief.json --out week-01 [--jobs 3]
 *   bun run scripts/factory.ts images --brief brief.json --out week-01 --redo my-deck/05 --note "one ring only"
 *   bun run scripts/factory.ts render --brief brief.json --out week-01
 *
 * Copy and pictures come from CLIs you are already signed in to. Nothing is uploaded or published.
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface Brief {
  /** Who speaks and what they may not claim. */
  narrator: string;
  audience: string;
  voice?: string;
  bannedWords?: string[];
  slidesPerDeck?: number;
  decks: { premise: string; slug: string }[];
  look: {
    /** Fixed description of the person or product, repeated in every image prompt. */
    subject: string;
    /** Light, camera and realism notes. */
    style: string;
    /** Shot name to reference images, relative to the brief. */
    shots: Record<string, string[]>;
  };
  text?: { position?: 'top' | 'center' | 'bottom'; style?: 'outline' | 'card' };
  brand?: Record<string, string>;
}

export interface DeckSlide {
  scene: string;
  shot: string;
  text: string[];
}

export interface Deck {
  caption: string;
  hashtags: string[];
  slides: DeckSlide[];
  slug: string;
}

const LIMITS = { caption: 150, line: 24, lines: 4, words: 12 } as const;
const FORMATS = ['tiktok', 'instagram'] as const;
const RENDERER = join(import.meta.dir, '../../carousel-renderer/scripts/render.ts');
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

function fail(message: string): never {
  process.stderr.write(`slideshow-factory: ${message}\n`);
  process.exit(1);
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function checkBrief(brief: Brief): string[] {
  const problems: string[] = [];
  for (const key of ['narrator', 'audience'] as const) {
    if (!brief[key]) problems.push(`brief.${key} is missing`);
  }
  if (!brief.look?.subject || !brief.look.style)
    problems.push('brief.look needs subject and style');
  if (Object.keys(brief.look?.shots ?? {}).length === 0) problems.push('brief.look.shots is empty');
  if (!brief.decks?.length) problems.push('brief.decks is empty');
  const slugs = (brief.decks ?? []).map((deck) => deck.slug);
  for (const slug of slugs) if (!SLUG.test(slug)) problems.push(`bad slug "${slug}"`);
  if (new Set(slugs).size !== slugs.length) problems.push('brief.decks has a repeated slug');
  return problems;
}

/** Returns every rule the written decks break, worded so the writer can fix them. */
export function checkDecks(decks: Deck[], brief: Brief): string[] {
  const problems: string[] = [];
  const count = brief.slidesPerDeck ?? 7;
  const banned = (brief.bannedWords ?? []).map((word) => word.toLowerCase());
  for (const { slug } of brief.decks) {
    if (decks.filter((deck) => deck.slug === slug).length !== 1)
      problems.push(`${slug}: expected exactly one deck`);
  }
  for (const deck of decks) {
    const { slug } = deck;
    if (!brief.decks.some((wanted) => wanted.slug === slug)) {
      problems.push(`${slug}: not in the brief`);
      continue;
    }
    const slides = deck.slides ?? [];
    if (slides.length !== count) problems.push(`${slug}: ${slides.length} slides, needs ${count}`);
    if (!deck.caption || deck.caption.length > LIMITS.caption)
      problems.push(`${slug}: caption must be 1 to ${LIMITS.caption} characters`);
    const tags = deck.hashtags ?? [];
    if (tags.length < 3 || tags.length > 5) problems.push(`${slug}: needs 3 to 5 hashtags`);
    slides.forEach((slide, index) => {
      const at = `${slug} slide ${index + 1}`;
      const lines = slide.text ?? [];
      if (lines.length < 1 || lines.length > LIMITS.lines)
        problems.push(`${at}: needs 1 to ${LIMITS.lines} lines`);
      for (const line of lines)
        if (line.length > LIMITS.line)
          problems.push(`${at}: "${line}" is over ${LIMITS.line} characters`);
      const words = lines.join(' ').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? [];
      if (words.length > LIMITS.words) problems.push(`${at}: over ${LIMITS.words} words`);
      if (!slide.scene) problems.push(`${at}: scene is missing`);
      if (!Object.hasOwn(brief.look.shots, slide.shot))
        problems.push(`${at}: unknown shot "${slide.shot}"`);
    });
    const copy = [deck.caption, ...slides.flatMap((slide) => slide.text ?? [])]
      .join(' ')
      .toLowerCase();
    for (const word of banned)
      if (copy.split(/[^\p{L}\p{N}-]+/u).includes(word))
        problems.push(`${slug}: uses the banned word "${word}"`);
  }
  return problems;
}

export function copyPrompt(brief: Brief): string {
  const count = brief.slidesPerDeck ?? 7;
  return `Write on-screen text, captions and photo scenes for ${brief.decks.length} photo slideshow(s) (TikTok 9:16 and Instagram 4:5).

Narrator: ${brief.narrator}
Audience: ${brief.audience}
Voice: ${brief.voice ?? 'plain, direct, a little dry'}

Decks:
${brief.decks.map((deck) => `- slug "${deck.slug}": ${deck.premise}`).join('\n')}

Text rules: exactly ${count} slides per deck. "text" is an array of 1 to 3 short lines (4 only for a script or a fill-in), each at most ${LIMITS.line} characters including spaces, at most ${LIMITS.words} words per slide. Slide 1 states the problem or the turn. One idea per slide. The last slide gives a reason to save or answer. It should read like a person typed it. No slogans, emoji, hashtags or em dashes on slides.
Never invent clients, results, numbers, quotes or experience.${brief.bannedWords?.length ? `\nBanned words: ${brief.bannedWords.join(', ')}.` : ''}

Scene rules: "scene" describes one candid photo for that slide: place, pose, expression, clothes, which hands are visible. Every slide in a deck uses a different place or outfit. No readable text, logos or screens in the photo. "shot" is one of: ${Object.keys(brief.look.shots).join(', ')}.

Caption: one or two short lines, under ${LIMITS.caption} characters, ending in a question that takes a few words to answer. Then 3 to 5 hashtags.

Return only JSON: {"slideshows":[{"slug":"","caption":"","hashtags":[""],"slides":[{"text":[""],"scene":"","shot":""}]}]}`;
}

export function parseDecks(output: string): Deck[] {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error('the writer returned no JSON');
  const parsed = JSON.parse(output.slice(start, end + 1)) as { slideshows?: Deck[] };
  if (!Array.isArray(parsed.slideshows)) throw new Error('the writer returned no "slideshows"');
  return parsed.slideshows;
}

export function imagePrompt(slide: DeckSlide, brief: Brief, note?: string): string {
  const position = brief.text?.position ?? 'bottom';
  const face = position === 'top' ? 'lower' : 'upper';
  const parts = [
    slide.scene,
    `Framing: tall vertical 9:16 photo. The face or main subject sits in the ${face} half. Keep the ${position} third simple, because text is added later. Draw no text.`,
    brief.look.subject,
    'Only the body parts named in the scene are visible; never add a second hand.',
    brief.look.style,
  ];
  if (note) parts.push(`Correct this from the last attempt: ${note}`);
  return `${parts.join('\n\n')}\n`;
}

/** File stem of the newest take of a slide: 05_v3 over 05_v2 over 05. */
export function latestTake(files: string[], slide: number): { stem: string; take: number } | null {
  let best: { stem: string; take: number } | null = null;
  for (const file of files) {
    const match = file.match(/^(\d+)(?:_v(\d+))?\.png$/);
    if (!match || Number(match[1]) !== slide) continue;
    const take = Number(match[2] ?? 1);
    if (!best || take > best.take) best = { stem: file.slice(0, -4), take };
  }
  return best;
}

function runWriter(prompt: string): string {
  const writer = arg('writer') ?? 'agy';
  const model = arg('model');
  const withModel = model ? ['--model', model] : [];
  const commands: Record<string, string[]> = {
    agy: ['agy', '-p', prompt, '--print-timeout', '5m', ...withModel],
    codex: ['codex', 'exec', '--skip-git-repo-check', '-s', 'read-only', ...withModel, prompt],
  };
  const command = commands[writer];
  if (!command) fail(`unknown writer "${writer}", use agy or codex`);
  const [bin, ...args] = command as [string, ...string[]];
  const run = spawnSync(bin, args, {
    cwd: tmpdir(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 360_000,
  });
  if (run.error || run.status !== 0)
    fail(`${writer} failed: ${run.error?.message ?? run.stderr.slice(-400)}`);
  return run.stdout;
}

function writeCopy(brief: Brief, out: string): void {
  const target = join(out, 'decks.json');
  if (existsSync(target)) fail(`${target} exists. Edit it, or use a new --out folder.`);
  let prompt = copyPrompt(brief);
  let problems: string[] = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const output = runWriter(prompt);
    try {
      const decks = parseDecks(output);
      problems = checkDecks(decks, brief);
      if (problems.length === 0) {
        mkdirSync(out, { recursive: true });
        writeFileSync(target, `${JSON.stringify({ slideshows: decks }, null, 2)}\n`);
        process.stdout.write(`wrote ${target}: read the copy before you make pictures\n`);
        return;
      }
    } catch (error) {
      problems = [(error as Error).message];
    }
    prompt = `${copyPrompt(brief)}\n\nYour last answer:\n${output}\n\nFix these and return the full JSON again:\n- ${problems.join('\n- ')}`;
  }
  fail(`the copy still breaks the rules after 3 tries:\n${problems.join('\n')}`);
}

function readDecks(brief: Brief, out: string): Deck[] {
  const path = join(out, 'decks.json');
  if (!existsSync(path)) fail(`${path} not found, run "copy" first`);
  const decks = parseDecks(readFileSync(path, 'utf8'));
  const problems = checkDecks(decks, brief);
  if (problems.length > 0) fail(`decks.json breaks the rules:\n${problems.join('\n')}`);
  return decks;
}

async function drawImage(prompt: string, references: string[], target: string): Promise<boolean> {
  const instruction =
    'Use your built-in image generation tool exactly once to make one picture. The attached images are references for the subject, in order. Do not write code and do not use the shell. Reply with just: done.';
  const run = Bun.spawn(
    [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      ...references.flatMap((file) => ['-i', file]),
      '-',
    ],
    {
      cwd: tmpdir(),
      stderr: 'pipe',
      stdin: new Blob([`${instruction}\n\n${prompt}`]),
      stdout: 'pipe',
    }
  );
  const [stdout, stderr] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const log = `${stderr}\n${stdout}`;
  writeFileSync(target.replace(/\.png$/, '.log'), log);
  const session = log.match(/session id: ([0-9a-f-]{36})/)?.[1];
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  const folder = join(home, 'generated_images', session ?? 'none');
  if (!session || !existsSync(folder)) return false;
  const newest = readdirSync(folder)
    .filter((file) => file.endsWith('.png'))
    .map((file) => join(folder, file))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!newest) return false;
  copyFileSync(newest, target);
  return true;
}

async function drawImages(brief: Brief, briefDir: string, out: string): Promise<void> {
  const decks = readDecks(brief, out);
  const redo = arg('redo');
  const note = arg('note');
  if (redo && !note) fail('--redo needs --note "what was wrong"');
  const queue: { prompt: string; references: string[]; target: string }[] = [];
  for (const deck of decks) {
    const raw = join(out, deck.slug, 'raw');
    mkdirSync(raw, { recursive: true });
    const files = readdirSync(raw);
    deck.slides.forEach((slide, index) => {
      const last = latestTake(files, index + 1);
      const wanted = redo === `${deck.slug}/${pad(index + 1)}`;
      if (redo ? !wanted : last) return;
      const stem = last ? `${pad(index + 1)}_v${last.take + 1}` : pad(index + 1);
      const references = (brief.look.shots[slide.shot] ?? []).map((file) =>
        resolve(briefDir, file)
      );
      for (const file of references) if (!existsSync(file)) fail(`reference not found: ${file}`);
      queue.push({
        prompt: imagePrompt(slide, brief, note),
        references,
        target: join(raw, `${stem}.png`),
      });
    });
  }
  if (redo && queue.length === 0) fail(`no slide "${redo}", use <slug>/<two-digit number>`);
  const jobs = Number(arg('jobs') ?? 3);
  if (!Number.isInteger(jobs) || jobs < 1) fail('--jobs must be a positive whole number');
  const failed: string[] = [];
  const worker = async (): Promise<void> => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const ok = await drawImage(job.prompt, job.references, job.target);
      process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${job.target}\n`);
      if (!ok) failed.push(job.target);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  if (failed.length > 0)
    fail(`${failed.length} picture(s) failed. Read the .log files, then rerun.`);
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderDecks(brief: Brief, out: string): void {
  if (!existsSync(RENDERER)) fail('carousel-renderer is not installed next to this skill');
  const decks = readDecks(brief, out);
  const sections: string[] = [];
  for (const deck of decks) {
    const root = join(out, deck.slug);
    const raw = join(root, 'raw');
    const files = existsSync(raw) ? readdirSync(raw) : [];
    const slides = deck.slides.map((slide, index) => {
      const take = latestTake(files, index + 1);
      if (!take) return fail(`${deck.slug} slide ${index + 1} has no picture, run "images"`);
      return {
        image: `raw/${take.stem}.png`,
        textPosition: brief.text?.position ?? 'bottom',
        textStyle: brief.text?.style ?? 'outline',
        title: slide.text.join('\n'),
        type: 'photo',
      };
    });
    const spec = join(root, 'spec.json');
    writeFileSync(spec, `${JSON.stringify({ brand: brief.brand, slides }, null, 2)}\n`);
    writeFileSync(join(root, 'caption.txt'), `${deck.caption}\n\n${deck.hashtags.join(' ')}\n`);
    for (const format of FORMATS) {
      const run = spawnSync(
        process.execPath,
        [RENDERER, '--spec', spec, '--format', format, '--out', join(root, 'out', format)],
        { encoding: 'utf8' }
      );
      if (run.status !== 0) fail(`${deck.slug} ${format}: ${run.stderr}`);
      const images = slides
        .map((_, index) => `<img src="${deck.slug}/out/${format}/slide-${pad(index + 1)}.png">`)
        .join('');
      sections.push(
        `<h2>${esc(deck.slug)}, ${format}</h2><p>${esc(deck.caption)}<br>${esc(deck.hashtags.join(' '))}</p><div>${images}</div>`
      );
    }
    process.stdout.write(`rendered ${root}\n`);
  }
  const page = join(out, 'review.html');
  writeFileSync(
    page,
    `<!doctype html><meta charset="utf-8"><title>Slideshow review</title><style>body{font:16px system-ui;margin:24px}p{white-space:pre-line}div{display:flex;gap:12px;overflow-x:auto}img{height:560px}</style>${sections.join('\n')}\n`
  );
  process.stdout.write(`review ${page}\n`);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const briefPath = resolve(arg('brief') ?? fail('--brief <file.json> is required'));
  const out = resolve(arg('out') ?? fail('--out <folder> is required'));
  const brief = JSON.parse(readFileSync(briefPath, 'utf8')) as Brief;
  const problems = checkBrief(brief);
  if (problems.length > 0) fail(problems.join('\n'));
  if (command === 'copy') writeCopy(brief, out);
  else if (command === 'images') await drawImages(brief, dirname(briefPath), out);
  else if (command === 'render') renderDecks(brief, out);
  else fail('use copy, images or render');
}

if (import.meta.main) await main();
