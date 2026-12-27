import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, 'measure.ts');
let dir: string;
let out: string;
let video: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'measure-'));
  out = join(dir, 'out');
  video = join(dir, 'clip.mp4');
  mkdirSync(join(out, 'project'), { recursive: true });
  const made = spawnSync('ffmpeg', [
    ...['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=10:duration=1'],
    ...['-pix_fmt', 'yuv420p', video],
  ]);
  expect(made.status).toBe(0);
});

afterEach(() => rmSync(dir, { force: true, recursive: true }));

function pngs() {
  return readdirSync(out)
    .filter((name) => name.endsWith('.png'))
    .sort();
}

function frames(range: string) {
  return spawnSync('bun', ['run', SCRIPT, 'frames', video, '--range', range, '--out', out]);
}

test('frames writes the range and keeps other files in the folder', () => {
  writeFileSync(join(out, 'notes.txt'), 'mine');
  writeFileSync(join(out, 'project', 'edit.json'), '{}');

  const result = frames('3,5');

  expect(result.stderr.toString()).toBe('');
  expect(result.status).toBe(0);
  expect(existsSync(join(out, 'notes.txt'))).toBe(true);
  expect(existsSync(join(out, 'project', 'edit.json'))).toBe(true);
  expect(pngs()).toEqual(['frame-00003.png', 'frame-00004.png', 'frame-00005.png']);
});

test('frames clears the frames of its last run', () => {
  expect(frames('1,2').status).toBe(0);
  expect(frames('7,7').status).toBe(0);

  expect(pngs()).toEqual(['frame-00007.png']);
});
