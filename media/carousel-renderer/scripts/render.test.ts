import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHtml, checkSlides, DEFAULT_BRAND, type Slide } from './render';

const RENDER = join(import.meta.dir, 'render.ts');
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function project(slides: Slide[]): string {
  const root = mkdtempSync(join(tmpdir(), 'carousel-'));
  writeFileSync(join(root, 'a.png'), PIXEL);
  writeFileSync(join(root, 'spec.json'), JSON.stringify({ slides }));
  return root;
}

function dryRun(slides: Slide[], ...flags: string[]) {
  const root = project(slides);
  return spawnSync('bun', [RENDER, '--spec', join(root, 'spec.json'), '--dry-run', ...flags], {
    cwd: tmpdir(),
    encoding: 'utf8',
  });
}

const photo: Slide = { image: 'a.png', title: 'One\nTwo', type: 'photo' };

describe('photo slides', () => {
  test('resolve the image from the spec folder and render at 9:16', () => {
    const run = dryRun([photo, photo], '--format', 'tiktok');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ height: 1920, width: 1080 });
  });

  test('stop when the image is missing', () => {
    const run = dryRun([photo, { ...photo, image: 'gone.png' }]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('slide 2: image not found');
  });

  test('report a photo with no image and unknown options', () => {
    const bad = { textStyle: 'neon', type: 'photo' } as unknown as Slide;
    expect(checkSlides([bad])).toEqual([
      'slide 1: a photo slide needs "image"',
      'slide 1: unknown textStyle "neon"',
    ]);
  });

  test('escape the text, keep its line breaks and leave out the footer', () => {
    const html = buildHtml(
      { slides: [{ ...photo, title: 'A <b>\nB' }] },
      { ...DEFAULT_BRAND, handle: '@brand' },
      'tiktok'
    );
    expect(html).toContain('<span>A &lt;b&gt;\nB</span>');
    expect(html).not.toContain('@brand');
  });

  test('drop a focus value that is not two percentages', () => {
    const slides = [{ ...photo, focus: '0% 0%;background:url(x)' }];
    expect(buildHtml({ slides }, DEFAULT_BRAND, 'tiktok')).toContain('object-position:50% 20%"');
  });
});

test('a single slide keeps its real page number', () => {
  const slides: Slide[] = [
    { title: 'Page 1 / 1', type: 'cover' },
    { title: 'Next', type: 'content' },
  ];
  const html = buildHtml({ slides }, DEFAULT_BRAND, 'instagram', 1);
  expect(html).toContain('<span>2 / 2</span>');
  expect(html).not.toContain('Page 1 / 1');
});

test('more than 35 slides is refused for tiktok', () => {
  const run = dryRun(new Array(36).fill(photo), '--format', 'tiktok');
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('tiktok allows at most 35 slides');
});

test('fails when the browser exits cleanly without writing a slide', () => {
  const root = mkdtempSync(join(tmpdir(), 'render-'));
  const spec = join(root, 'spec.json');
  writeFileSync(
    spec,
    JSON.stringify({
      slides: [
        { title: 'a', type: 'cover' },
        { title: 'b', type: 'cta' },
      ],
    })
  );
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dir, 'render.ts'), '--spec', spec, '--out', join(root, 'out')],
    { encoding: 'utf8', env: { ...process.env, CHROME_PATH: '/usr/bin/true' } }
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('wrote no file');
});
