import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const pattern = 'testsrc2=size=320x320:rate=24:duration=2';
function inspect(filter: string, shots?: { seconds: number; holdSeconds?: number }[]) {
  const root = mkdtempSync(join(tmpdir(), 'motion-cuts-'));
  roots.push(root);
  const video = join(root, 'clip.mp4');
  const encode = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      pattern,
      '-vf',
      filter,
      '-frames:v',
      '48',
      '-c:v',
      'libx264',
      '-crf',
      '0',
      video,
    ],
    { encoding: 'utf8' }
  );
  expect(encode.stderr).toBe('');
  const script = join(root, 'script.json');
  writeFileSync(script, JSON.stringify({ shots }));
  const result = spawnSync(
    'bun',
    [
      join(import.meta.dir, 'motion.ts'),
      'inspect',
      video,
      '--count',
      '6',
      ...(shots ? ['--script', script] : []),
    ],
    { encoding: 'utf8' }
  );
  expect(result.stderr).toBe('');
  return { status: result.status, ...JSON.parse(result.stdout) };
}

test('a frozen render with detailed, nonblank pixels fails even without a script', () => {
  const report = inspect('loop=loop=-1:size=1:start=0');
  expect(report.status).toBe(2);
  expect(report.stillSpans).toEqual([{ startSeconds: 0, endSeconds: 2, declared: false }]);
});
test('a missing change at a cut fails even between two declared holds', () => {
  const report = inspect('loop=loop=-1:size=1:start=0', [
    { seconds: 1, holdSeconds: 1 },
    { seconds: 1, holdSeconds: 1 },
  ]);
  expect(report.ok).toBe(false);
  expect(report.cuts[0].problem).toContain('unchanged');
});
test('a one-frame blank at the cut is caught between regular samples', () => {
  const report = inspect("drawbox=color=black:t=fill:enable='eq(n,24)'", [
    { seconds: 1 },
    { seconds: 1 },
  ]);
  expect(report.status).toBe(2);
  expect(report.cuts[0].problem).toContain('blank');
});
test('a moving shot followed by a declared end card passes and exports the adjacent frames', () => {
  const report = inspect('trim=end_frame=25,tpad=stop_mode=clone:stop=23', [
    { seconds: 1 },
    { seconds: 1, holdSeconds: 1 },
  ]);
  expect(report.movementErrors).toEqual([]);
  expect(report.status).toBe(0);
  expect(report.stillSpans).toEqual([{ startSeconds: 1, endSeconds: 2, declared: true }]);
  const [cut] = report.cuts;
  expect([cut.before.frame, cut.after.frame]).toEqual([23, 24]);
  expect(readFileSync(cut.before.file)).not.toEqual(readFileSync(cut.after.file));
});
test('declaring only the tail of a shot cannot excuse an earlier freeze', () => {
  const report = inspect('loop=loop=-1:size=1:start=0', [{ seconds: 2, holdSeconds: 0.75 }]);
  expect(report.status).toBe(2);
  expect(report.stillSpans[0]).toEqual({ startSeconds: 0, endSeconds: 1.25, declared: false });
});

test('fractional shots use cumulative boundaries and save both sides of every cut', () => {
  const report = inspect('null', [{ seconds: 0.72 }, { seconds: 0.72 }, { seconds: 0.56 }]);
  expect(report.status).toBe(0);
  expect(
    report.cuts.map((cut: { before: { frame: number }; after: { frame: number } }) => [
      cut.before.frame,
      cut.after.frame,
    ])
  ).toEqual([
    [16, 17],
    [34, 35],
  ]);
  for (const cut of report.cuts) {
    expect(readFileSync(cut.before.file).length).toBeGreaterThan(0);
    expect(readFileSync(cut.after.file).length).toBeGreaterThan(0);
  }
});
test('a planned cut past the last frame fails with a timing error', () => {
  const report = inspect('null', [{ seconds: 2 }, { seconds: 1 }]);
  expect(report.status).toBe(2);
  expect(report.movementErrors).toContain('cut at frame 48 is outside the render');
});
