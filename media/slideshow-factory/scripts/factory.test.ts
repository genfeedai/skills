import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Brief,
  checkBrief,
  checkDecks,
  type Deck,
  imagePrompt,
  latestTake,
  parseDecks,
} from './factory';

const brief: Brief = {
  audience: 'shop owners',
  bannedWords: ['viral'],
  decks: [{ premise: 'A test.', slug: 'one' }],
  look: { shots: { close: ['face.png'] }, style: 'Phone photo.', subject: 'A blue mug.' },
  narrator: 'A shop.',
  slidesPerDeck: 2,
};

function deck(text: string[], extra: Partial<Deck> = {}): Deck {
  const slide = { scene: 'On a desk.', shot: 'close', text };
  return {
    caption: 'Which one?',
    hashtags: ['#a', '#b', '#c'],
    slides: [slide, slide],
    slug: 'one',
    ...extra,
  };
}

describe('checkDecks', () => {
  test('accepts copy inside the limits', () => {
    expect(checkDecks([deck(['We do ___', 'for ___'])], brief)).toEqual([]);
  });

  test('names a long line, a banned word and an unknown shot', () => {
    const bad = deck(['This line is far too long to fit'], { caption: 'Go viral?' });
    bad.slides = [bad.slides[0] as Deck['slides'][0], { scene: 'x', shot: 'wide', text: ['ok'] }];
    expect(checkDecks([bad], brief)).toEqual([
      'one slide 1: "This line is far too long to fit" is over 24 characters',
      'one slide 2: unknown shot "wide"',
      'one: uses the banned word "viral"',
    ]);
  });

  test('does not match a banned word inside another word', () => {
    expect(checkDecks([deck(['It went virality'])], brief)).toEqual([]);
  });

  test('refuses a missing deck and one the brief did not ask for', () => {
    expect(checkDecks([deck(['ok'], { slug: '../two' })], brief)).toEqual([
      'one: expected exactly one deck',
      '../two: not in the brief',
    ]);
  });
});

test('checkBrief refuses a slug that is not a plain folder name', () => {
  expect(checkBrief({ ...brief, decks: [{ premise: 'x', slug: '../up' }] })).toEqual([
    'bad slug "../up"',
  ]);
});

test('parseDecks reads JSON wrapped in prose and refuses an answer without it', () => {
  expect(parseDecks('Sure:\n```json\n{"slideshows":[]}\n```')).toEqual([]);
  expect(() => parseDecks('Sorry.')).toThrow('no JSON');
});

test('latestTake picks the highest version, not the last name', () => {
  const files = ['05.png', '05_v10.png', '05_v2.png', '05_v11.log', '06_v12.png'];
  expect(latestTake(files, 5)).toEqual({ stem: '05_v10', take: 10 });
  expect(latestTake(files, 4)).toBeNull();
});

test('the image prompt carries the correction note', () => {
  const slide = deck(['ok']).slides[0] as Deck['slides'][0];
  expect(imagePrompt(slide, brief, 'two handles')).toContain('last attempt: two handles');
});

test('render stops when a slide has no picture', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-'));
  writeFileSync(join(root, 'brief.json'), JSON.stringify(brief));
  mkdirSync(join(root, 'out'));
  writeFileSync(join(root, 'out/decks.json'), JSON.stringify({ slideshows: [deck(['ok'])] }));
  const run = spawnSync(
    'bun',
    [
      join(import.meta.dir, 'factory.ts'),
      'render',
      '--brief',
      join(root, 'brief.json'),
      '--out',
      join(root, 'out'),
    ],
    { encoding: 'utf8' }
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('one slide 1 has no picture');
});
