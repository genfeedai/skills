import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditCuts, extractSegmentsFromPlan, formatCutAuditMarkdown } from './cut-audit.ts';
import {
  checkAudioThresholds,
  checkChapterMonotonicity,
  checkSafeZoneCompliance,
  checkTitleLength,
  formatQaReportMarkdown,
  runMediaQa,
  scanPrivacySecrets,
} from './media-qa.ts';
import {
  buildRecapCommands,
  buildRecapFilterGraph,
  computeYouTubeChapters,
  type RecapPlan,
  validateRecapPlan,
} from './recap-build.ts';
import {
  assertSafeOutputTarget,
  formatTrimReport,
  generateTrimPlan,
  normalizeWords,
  type WordTiming,
} from './trim-plan.ts';

describe('trim-plan.ts', () => {
  const words: WordTiming[] = [
    { e: 1.5, s: 1.0, w: 'Welcome' },
    { e: 2.0, s: 1.55, w: 'back' },
    // 2.0s dead air gap -> 4.0s
    { e: 4.3, s: 4.0, w: 'um' }, // isolated filler with 0.3s gap after
    { e: 5.0, s: 4.6, w: 'today' },
    { e: 5.5, s: 5.05, w: 'we' },
    { e: 6.0, s: 5.55, w: 'ship' },
  ];

  test('trims dead air and isolated fillers while preserving word padding', () => {
    const edl = generateTrimPlan(words, [], {
      minSilenceSec: 0.65,
      padMs: 80,
      sourceDuration: 6.5,
    });
    expect(edl.dryRun).toBe(true);
    expect(edl.removedSeconds).toBeGreaterThan(1.5);
    expect(edl.removals.some((r) => r.reason === 'dead_air')).toBe(true);
    expect(edl.removals.some((r) => r.reason === 'filler' && r.word === 'um')).toBe(true);
    expect(edl.segments.length).toBeGreaterThanOrEqual(2);
    const md = formatTrimReport(edl);
    expect(md).toContain('# Trim Plan Report');
    expect(md).toContain('dead_air');
    expect(md).toContain('filler');
  });

  test('refuses to overwrite media files or locked final EDLs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trim-guard-'));
    try {
      expect(() => assertSafeOutputTarget(join(dir, 'final.mp4'))).toThrow(
        'refusing to overwrite media file'
      );
      const locked = join(dir, 'locked.edl.json');
      writeFileSync(locked, JSON.stringify({ locked: true, status: 'final' }));
      expect(() => assertSafeOutputTarget(locked)).toThrow(
        'refusing to overwrite locked/final EDL'
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('CLI defaults to --dry-run and writes *.edl.json + *.report.md', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trim-cli-'));
    try {
      const wordsFile = join(dir, 'words.json');
      writeFileSync(wordsFile, JSON.stringify({ duration: 8.0, words }));
      const outPrefix = join(dir, 'ep01');
      const res = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'trim-plan.ts'),
          '--words',
          wordsFile,
          '--out',
          outPrefix,
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(res.exitCode).toBe(0);
      expect(existsSync(`${outPrefix}.edl.json`)).toBe(true);
      expect(existsSync(`${outPrefix}.report.md`)).toBe(true);
      const parsed = JSON.parse(readFileSync(`${outPrefix}.edl.json`, 'utf8'));
      expect(parsed.dryRun).toBe(true);
      expect(normalizeWords({ words }).words).toHaveLength(words.length);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe('cut-audit.ts', () => {
  const words: WordTiming[] = [
    { e: 1.5, s: 1.0, w: 'First' },
    { e: 2.0, s: 1.6, w: 'point' },
    { e: 5.5, s: 5.0, w: 'Second' },
    { e: 6.0, s: 5.6, w: 'point' },
  ];

  test('passes clean silence-bounded cuts', () => {
    const res = auditCuts(
      [
        { end: 2.2, label: 'seg-1', start: 0.8 },
        { end: 6.2, label: 'seg-2', start: 4.8 },
      ],
      words,
      [
        { end: 1.0, start: 0.0 },
        { end: 5.0, start: 2.0 },
        { end: 7.0, start: 6.0 },
      ]
    );
    expect(res.status).toBe('PASS');
    expect(res.issues).toHaveLength(0);
    expect(formatCutAuditMarkdown(res)).toContain('**PASS**');
  });

  test('flags mid-word cuts (FAIL), double pauses (WARN), and doubled boundary words', () => {
    const midWord = auditCuts([{ end: 1.25, label: 'bad-slice', start: 0.8 }], words);
    expect(midWord.status).toBe('FAIL');
    expect(midWord.issues.some((i) => i.code === 'mid_word_cut')).toBe(true);

    const joinIssues = auditCuts(
      [
        { end: 2.8, label: 'seg-1', start: 0.8 },
        { end: 6.2, label: 'seg-2', start: 4.3 },
      ],
      [
        { e: 2.0, s: 1.5, w: 'ship' },
        { e: 5.4, s: 5.0, w: 'ship' },
      ],
      [{ end: 5.0, start: 2.0 }]
    );
    expect(joinIssues.issues.some((i) => i.code === 'double_pause')).toBe(true);
    expect(joinIssues.issues.some((i) => i.code === 'doubled_word')).toBe(true);
  });

  test('extracts segments from chapters/clips and CLI exits 1 on FAIL', () => {
    const segs = extractSegmentsFromPlan({
      chapters: [{ segments: [{ end: 2.2, start: 0.8 }], title: 'Intro' }],
    });
    expect(segs).toHaveLength(1);

    const dir = mkdtempSync(join(tmpdir(), 'audit-cli-'));
    try {
      const edlFile = join(dir, 'bad.edl.json');
      const wordsFile = join(dir, 'words.json');
      const outDir = join(dir, 'out');
      writeFileSync(edlFile, JSON.stringify({ segments: [{ end: 1.25, start: 0.8 }] }));
      writeFileSync(wordsFile, JSON.stringify(words));
      const res = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'cut-audit.ts'),
          '--edl',
          edlFile,
          '--words',
          wordsFile,
          '--out',
          outDir,
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(res.exitCode).toBe(1);
      expect(existsSync(join(outDir, 'cut-audit.json'))).toBe(true);
      expect(existsSync(join(outDir, 'cut-audit.md'))).toBe(true);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe('recap-build.ts', () => {
  const samplePlan: RecapPlan = {
    audio: {
      lra: 11,
      musicBed: { db: -40, fadeInSec: 0.5, fadeOutSec: 1.0, file: 'bed.mp3', offsetSec: 12 },
      segmentFadeMs: 18,
      targetLufs: -14,
      truePeakDbtp: -1.5,
      twoPass: true,
      voiceChain: true,
    },
    chapters: [
      {
        broll: [{ duration: 4, file: 'demo.mp4', mode: 'cutaway', startOffset: 5 }],
        segments: [{ end: 30, start: 10 }],
        title: 'Cold Open',
      },
      {
        segments: [
          { end: 90, start: 60 },
          { end: 130, start: 110 },
        ],
        title: 'Core Architecture',
      },
      {
        segments: [{ end: 210, start: 180 }],
        title: 'Ship Checklist',
      },
    ],
    signature: {
      anchor: 'top-left',
      file: 'asterisk-white.png',
      sizePx: 144,
      x: 1680,
      y: 96,
    },
    source: 'episode-raw.mp4',
    title: 'Episode 12 Recap',
  };

  test('validates plan, computes YouTube chapters, and builds filter graphs + proxy commands', () => {
    const check = validateRecapPlan(samplePlan);
    expect(check.valid).toBe(true);
    expect(check.warnings).toHaveLength(0);

    const chapters = computeYouTubeChapters(samplePlan);
    expect(chapters.totalDurationSec).toBe(100);
    expect(chapters.chaptersTxt).toBe(
      '00:00 Cold Open\n00:20 Core Architecture\n01:10 Ship Checklist\n'
    );

    const graph = buildRecapFilterGraph(
      samplePlan,
      'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json'
    );
    expect(graph.filterComplex).toContain('concat=n=4:v=1:a=1[vcat][acat]');
    expect(graph.filterComplex).toContain("enable='between(t,5.000,9.000)'");
    expect(graph.filterComplex).toContain('overlay=1680:96:format=auto[vout]');
    expect(graph.filterComplex).toContain('highpass=f=80');
    expect(graph.filterComplex).toContain('volume=-40dB');

    const cmds = buildRecapCommands(samplePlan, 'out/recap', { reviewProxy: true });
    expect(cmds.pass1Args).toContain('null');
    expect(cmds.pass2Args).toContain('libx264');
    expect(cmds.proxyArgs).toContain('scale=1280:720');
  });

  test('CLI --dry-run writes chapters.txt and outputs FFmpeg commands without rendering', () => {
    const dir = mkdtempSync(join(tmpdir(), 'recap-cli-'));
    try {
      const planFile = join(dir, 'plan.json');
      const outDir = join(dir, 'out');
      writeFileSync(planFile, JSON.stringify(samplePlan));
      const res = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'recap-build.ts'),
          '--plan',
          planFile,
          '--out',
          outDir,
          '--dry-run',
          '--review-proxy',
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(res.exitCode).toBe(0);
      const output = JSON.parse(res.stdout.toString());
      expect(output.dryRun).toBe(true);
      expect(output.commands.reviewProxy).toBeDefined();
      expect(readFileSync(join(outDir, 'chapters.txt'), 'utf8')).toContain('00:00 Cold Open');
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe('media-qa.ts', () => {
  test('detects and redacts API keys, emails, .env assignments and local home paths', () => {
    const leaky = [
      'OPENAI_API_KEY=sk-1234567890abcdefghijklmnop',
      'DATABASE_URL=postgres://user:pass@host/db',
      'Contact founder@example.com for details',
      `Found file at ${['', 'Users', 'example', 'secrets', 'key.pem'].join('/')}`,
    ].join('\n');
    const hits = scanPrivacySecrets(leaky);
    const kinds = hits.map((h) => h.kind);
    expect(kinds).toContain('api_key');
    expect(kinds).toContain('env_secret');
    expect(kinds).toContain('email');
    expect(kinds).toContain('local_home_path');
    expect(hits.every((h) => !h.redacted.includes('1234567890'))).toBe(true);
  });

  test('validates title length, safe-zone compliance, chapters and audio thresholds', () => {
    expect(
      checkTitleLength('Local FFmpeg Pipeline Beats Cloud Rendering Costs', 'vertical_9x16').status
    ).toBe('PASS');
    expect(checkTitleLength('x'.repeat(105), 'landscape_16x9').status).toBe('FAIL');

    expect(
      checkSafeZoneCompliance({
        canvas: [1080, 1920],
        captionBox: { xMax: 888, xMin: 48, yMax: 1248, yMin: 288 },
        safeZone: { xMax: 888, xMin: 48, yMax: 1460, yMin: 240 },
        signatureBox: { h: 120, w: 120, x: 760, y: 400 },
      }).status
    ).toBe('PASS');

    expect(
      checkSafeZoneCompliance({
        canvas: [1080, 1920],
        captionBox: { xMax: 1020, xMin: 48, yMax: 1248, yMin: 288 },
        safeZone: { xMax: 888, xMin: 48, yMax: 1460, yMin: 240 },
      }).status
    ).toBe('FAIL');

    expect(checkChapterMonotonicity('00:00 Intro\n00:30 Build\n01:20 Ship\n', 120).status).toBe(
      'PASS'
    );
    expect(
      checkChapterMonotonicity('00:00 Intro\n01:00 Build\n00:45 Out of order\n', 120).status
    ).toBe('FAIL');

    expect(
      checkAudioThresholds({ integratedLufs: -14.2, sideDb: -38, truePeakDbfs: -1.6 }).status
    ).toBe('PASS');
    expect(
      checkAudioThresholds({ integratedLufs: -14.0, sideDb: -38, truePeakDbfs: -0.2 }).status
    ).toBe('FAIL');
  });

  test('CLI --dry-run writes qa-report.json + qa-report.md and exits 0 on PASS / 1 on FAIL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qa-cli-'));
    try {
      const cleanPkg = join(dir, 'clean.json');
      const outClean = join(dir, 'out-clean');
      writeFileSync(
        cleanPkg,
        JSON.stringify({
          canvas: [1920, 1080],
          chapters: '00:00 Intro\n00:25 Demo\n01:15 Wrap\n',
          description: 'Walkthrough of our local FFmpeg recap pipeline.',
          durationSec: 120,
          format: 'landscape_16x9',
          measuredAudio: { integratedLufs: -14.1, sideDb: -41, truePeakDbfs: -1.6 },
          safeZone: { xMax: 1824, xMin: 96, yMax: 1026, yMin: 54 },
          signatureBox: { h: 144, w: 144, x: 1680, y: 96 },
          title: 'How Our Local FFmpeg Recap Pipeline Ships Every Episode',
        })
      );

      const passRes = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'media-qa.ts'),
          '--package',
          cleanPkg,
          '--out',
          outClean,
          '--dry-run',
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(passRes.exitCode).toBe(0);
      expect(existsSync(join(outClean, 'qa-report.json'))).toBe(true);
      expect(existsSync(join(outClean, 'qa-report.md'))).toBe(true);

      const leakyOcr = join(dir, 'ocr.txt');
      writeFileSync(leakyOcr, 'API_KEY=ghp_1234567890abcdefghij1234567890');
      const failRes = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'media-qa.ts'),
          '--package',
          cleanPkg,
          '--ocr-text',
          leakyOcr,
          '--dry-run',
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(failRes.exitCode).toBe(1);
      const report = runMediaQa(
        { title: 'Short' },
        { dryRun: true, ocrText: 'sk-abcdefghijklmnopqrstuvwx' }
      );
      expect(report.status).toBe('FAIL');
      expect(formatQaReportMarkdown(report)).toContain('Redacted Privacy Findings');
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
