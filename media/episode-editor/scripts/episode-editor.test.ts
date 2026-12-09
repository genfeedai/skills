import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BrollManifest,
  buildAlphaMovArgs,
  buildBrollRenderPlan,
  buildClipUrl,
  computeFrameSchedule,
  validateBrollManifest,
} from './broll-render.ts';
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
  buildPixelTransitionPlan,
  buildTransitionEncodeArgs,
  computeChunkMaskAtProgress,
  generateChunkGrid,
  renderTransitionFramePam,
  renderTransitionFramePpm,
  renderTransitionFrameSvg,
} from './pixel-transition.ts';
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

  test('normalizeWords parses whisper.cpp transcription offsets JSON directly', () => {
    const parsed = normalizeWords({
      transcription: [
        { offsets: { from: 0, to: 40 }, text: '[_BEG_]' },
        { offsets: { from: 120, to: 540 }, text: ' Hello' },
        { offsets: { from: 560, to: 980 }, text: ' world' },
      ],
    });
    expect(parsed.words).toEqual([
      { e: 0.54, s: 0.12, w: 'Hello' },
      { e: 0.98, s: 0.56, w: 'world' },
    ]);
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

describe('broll-render.ts', () => {
  const sampleManifest: BrollManifest = {
    clips: [
      {
        durationSeconds: 3.5,
        fps: 15,
        height: 520,
        htmlFile: 'cards/chart.html',
        id: 'revenue-chart',
        query: { metric: 'mrr', theme: 'dark' },
        targetFps: 30,
        width: 600,
      },
      {
        codec: 'prores_ks',
        durationSeconds: 2.0,
        height: 260,
        htmlFile: 'cards/lower-third.html',
        id: 'host-lower-third',
        width: 500,
      },
    ],
  };

  test('validates compact manifests and flags bad dimensions, duplicate ids, or bad codecs', () => {
    const ok = validateBrollManifest(sampleManifest);
    expect(ok.valid).toBe(true);
    expect(ok.errors).toHaveLength(0);

    const bad = validateBrollManifest({
      clips: [
        { durationSeconds: 2, height: 261, htmlFile: 'a.html', id: 'dup', width: 500 },
        { durationSeconds: -1, height: 260, htmlFile: '', id: 'dup', width: 500 },
      ],
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.includes('must be even'))).toBe(true);
    expect(bad.errors.some((e) => e.includes('duplicate clip id'))).toBe(true);
    expect(bad.errors.some((e) => e.includes('htmlFile is required'))).toBe(true);
    expect(bad.errors.some((e) => e.includes('durationSeconds'))).toBe(true);
  });

  test('computes deterministic frame schedules and RGBA alpha MOV args for qtrle and prores_ks', () => {
    const sched = computeFrameSchedule(2.0, 15, 30);
    expect(sched.frameCount).toBe(30);
    expect(sched.captureFps).toBe(15);
    expect(sched.targetFps).toBe(30);
    expect(sched.timestamps[0]).toBe(0);
    expect(sched.timestamps[15]).toBe(1);

    const qtrleArgs = buildAlphaMovArgs({
      codec: 'qtrle',
      framePattern: 'frames/frame-%05d.png',
      inputFps: 15,
      outputFile: 'out/card.mov',
      targetFps: 30,
    });
    expect(qtrleArgs).toContain('fps=30,format=rgba');
    expect(qtrleArgs).toContain('qtrle');

    const proresArgs = buildAlphaMovArgs({
      codec: 'prores_ks',
      framePattern: 'frames/frame-%05d.png',
      inputFps: 30,
      outputFile: 'out/card.mov',
      targetFps: 30,
    });
    expect(proresArgs).toContain('prores_ks');
    expect(proresArgs).toContain('4444');
    expect(proresArgs).toContain('yuva444p10le');

    const staticArgs = buildAlphaMovArgs({
      codec: 'qtrle',
      framePattern: 'frames/frame-00000.png',
      inputFps: 30,
      loopDurationSeconds: 2.5,
      outputFile: 'out/static.mov',
      targetFps: 30,
    });
    expect(staticArgs).toContain('-loop');
    expect(staticArgs).toContain('2.5');

    const url = buildClipUrl('cards/chart.html', { metric: 'mrr', step: 2 });
    expect(url).toContain('?metric=mrr&step=2');

    const plan = buildBrollRenderPlan(sampleManifest, 'out/broll');
    expect(plan).toHaveLength(2);
    expect(plan[0]?.frameCount).toBe(53);
    expect(plan[1]?.codec).toBe('prores_ks');
  });

  test('CLI --dry-run prints exact Chrome screenshot + FFmpeg alpha MOV commands without Chrome', () => {
    const dir = mkdtempSync(join(tmpdir(), 'broll-cli-'));
    try {
      const manifestFile = join(dir, 'broll.json');
      writeFileSync(manifestFile, JSON.stringify(sampleManifest));
      const res = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'broll-render.ts'),
          '--manifest',
          manifestFile,
          '--out',
          join(dir, 'out'),
          '--workers',
          '4',
          '--dry-run',
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.toString());
      expect(parsed.dryRun).toBe(true);
      expect(parsed.workers).toBe(4);
      expect(parsed.clips).toHaveLength(2);
      expect(parsed.clips[0].ffmpegCommand).toContain('qtrle');
      expect(parsed.clips[0].chromeScreenshotCommand).toContain('--window-size=600,520');
      expect(parsed.clips[1].ffmpegCommand).toContain('prores_ks');
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe('pixel-transition.ts', () => {
  test('generates deterministic seeded chunk grids and respects open vs cut progress masks', () => {
    const gridA = generateChunkGrid({
      chunkSize: 160,
      direction: 'topright',
      height: 1080,
      seed: 1337,
      width: 1920,
    });
    const gridB = generateChunkGrid({
      chunkSize: 160,
      direction: 'topright',
      height: 1080,
      seed: 1337,
      width: 1920,
    });
    expect(gridA.chunks).toEqual(gridB.chunks);
    expect(gridA.chunks.length).toBe(gridA.cols * gridA.rows);

    // Open mode: starts 100% opaque, decays monotonically to 0%
    const openStart = computeChunkMaskAtProgress(gridA, 0, 'open');
    const openMid = computeChunkMaskAtProgress(gridA, 0.5, 'open');
    const openEnd = computeChunkMaskAtProgress(gridA, 1, 'open');
    expect(openStart.activeCount).toBe(gridA.chunks.length);
    expect(openMid.activeCount).toBeGreaterThan(0);
    expect(openMid.activeCount).toBeLessThan(gridA.chunks.length);
    expect(openEnd.activeCount).toBe(0);

    // Cut mode: starts 0%, reaches 100% opaque bridge at midpoint 0.5, returns to 0%
    const cutStart = computeChunkMaskAtProgress(gridA, 0, 'cut');
    const cutPeak = computeChunkMaskAtProgress(gridA, 0.5, 'cut');
    const cutEnd = computeChunkMaskAtProgress(gridA, 1, 'cut');
    expect(cutStart.activeCount).toBe(0);
    expect(cutPeak.activeCount).toBe(gridA.chunks.length);
    expect(cutEnd.activeCount).toBe(0);

    // Pure frame renderers produce valid PAM, PPM, and SVG outputs
    const tinyGrid = generateChunkGrid({ chunkSize: 16, height: 32, seed: 7, width: 32 });
    const tinyMask = computeChunkMaskAtProgress(tinyGrid, 0, 'open');
    const pam = renderTransitionFramePam(tinyGrid, tinyMask, {
      accentColor: '#E83B3B',
      primaryColor: '#0D0D0D',
    });
    expect(Buffer.from(pam.slice(0, 2)).toString('ascii')).toBe('P7');
    const ppm = renderTransitionFramePpm(tinyGrid, tinyMask, {
      accentColor: '#E83B3B',
      primaryColor: '#0D0D0D',
    });
    expect(Buffer.from(ppm.slice(0, 2)).toString('ascii')).toBe('P6');
    const svg = renderTransitionFrameSvg(tinyGrid, tinyMask, {
      accentColor: '#E83B3B',
      primaryColor: '#0D0D0D',
    });
    expect(svg).toContain('<svg ');
    expect(svg).toContain('<rect ');
  });

  test('builds transition plans, FFmpeg pipe encode args with optional mark, and CLI --dry-run', () => {
    const openPlan = buildPixelTransitionPlan({
      accentColor: '#E83B3B',
      aspect: '16:9',
      direction: 'right',
      durationSeconds: 0.6,
      fps: 30,
      holdSeconds: 0.3,
      markFile: 'assets/brand/asterisk-white.svg',
      mode: 'open',
      primaryColor: '#0D0D0D',
      seed: 99,
    });
    expect(openPlan.width).toBe(1920);
    expect(openPlan.height).toBe(1080);
    expect(openPlan.holdFrames).toBe(9);
    expect(openPlan.transitionFrames).toBe(18);
    expect(openPlan.totalFrames).toBe(27);

    const openArgs = buildTransitionEncodeArgs(openPlan, 'out/open.mov');
    expect(openArgs).toContain('pam');
    expect(openArgs).toContain('pipe:0');
    expect(openArgs).toContain('assets/brand/asterisk-white.svg');
    expect(openArgs.join(' ')).toContain('alphamerge');
    expect(openArgs).toContain('qtrle');

    const cutPlan = buildPixelTransitionPlan({
      aspect: '9:16',
      codec: 'libx264',
      durationSeconds: 0.4,
      mode: 'cut',
    });
    expect(cutPlan.width).toBe(1080);
    expect(cutPlan.height).toBe(1920);
    expect(cutPlan.frameFormat).toBe('ppm');
    const cutArgs = buildTransitionEncodeArgs(cutPlan, 'out/cut.mp4');
    expect(cutArgs).toContain('ppm');
    expect(cutArgs).toContain('libx264');

    const res = Bun.spawnSync(
      [
        'bun',
        'run',
        join(import.meta.dir, 'pixel-transition.ts'),
        '--mode',
        'open',
        '--aspect',
        '9:16',
        '--direction',
        'topright',
        '--hold',
        '0.25',
        '--duration',
        '0.5',
        '--dry-run',
      ],
      { stderr: 'pipe', stdout: 'pipe' }
    );
    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout.toString());
    expect(out.dryRun).toBe(true);
    expect(out.width).toBe(1080);
    expect(out.height).toBe(1920);
    expect(out.direction).toBe('topright');
    expect(out.ffmpegCommand).toContain('qtrle');
  });
});
