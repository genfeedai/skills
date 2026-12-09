import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildKaraokeAss,
  buildSegmentsFilter,
  buildSignatureOverlayFilter,
  buildTwoPassLoudnormFilter,
  buildVoiceChainFilter,
  type CaptionStyle,
  computeMusicOffset,
  DEFAULT_PROFILE,
  parseLoudnormJson,
  parseSideDb,
  resolveSegmentCrop,
} from './cut.ts';

const KARAOKE_STYLE: CaptionStyle = {
  fontName: 'Arial Bold',
  fontSize: 52,
  highlightColor: '#E83B3B',
  karaoke: true,
  marginV: 672,
  maxWordsPerGroup: 3,
  outlineColor: '#000000',
  outlinePx: 3,
  primaryColor: '#FFFFFF',
  safeBox: { xMax: 888, xMin: 48, yMax: 1248, yMin: 288 },
  uppercase: true,
};

describe('buildSegmentsFilter', () => {
  test('builds a single-segment fill filter without concat overhead', () => {
    const out = buildSegmentsFilter([{ end: 42, focusX: 0.35, layout: 'fill', start: 12 }], {
      fps: 30,
      segmentFadeMs: 18,
    });
    expect(out.totalDuration).toBe(30);
    expect(out.videoLabel).toBe('segv0');
    expect(out.audioLabel).toBe('sega0');
    expect(out.filter).toContain('trim=start=12.000:end=42.000');
    expect(out.filter).toContain('(iw-1080)*0.35:0');
    expect(out.filter).not.toContain('concat=');
  });

  test('builds multi-segment cuts with explicit crop boxes and 18ms audio micro-fades', () => {
    const out = buildSegmentsFilter(
      [
        {
          crop: { h: 720, w: 600, x: 100, y: 120 },
          end: 25,
          focusX: 0.5,
          layout: 'fill',
          start: 10,
        },
        {
          crop: { h: 540, w: 480, x: 1320, y: 40 },
          end: 50,
          focusX: 0.5,
          layout: 'fill',
          start: 35,
        },
      ],
      { fps: 30, segmentFadeMs: 18 }
    );
    expect(out.totalDuration).toBe(30);
    expect(out.videoLabel).toBe('vseg');
    expect(out.audioLabel).toBe('aseg');
    expect(out.filter).toContain('crop=600:720:100:120');
    expect(out.filter).toContain('crop=480:540:1320:40');
    expect(out.filter).toContain('afade=t=out:st=14.982:d=0.018');
    expect(out.filter).toContain('afade=t=in:st=0:d=0.018');
    expect(out.filter).toContain('concat=n=2:v=1:a=1[vseg][aseg]');
  });
});

describe('resolveSegmentCrop', () => {
  test('resolves named layout speaker tile over layout default', () => {
    const profile = {
      ...DEFAULT_PROFILE,
      layouts: {
        '2-shot': {
          mode: 'fill' as const,
          speakers: {
            hostA: { h: 720, w: 640, x: 0, y: 180 },
            hostB: { h: 720, w: 640, x: 1280, y: 180 },
          },
        },
        screenshare: {
          crop: { h: 360, w: 320, x: 1560, y: 680 },
          mode: 'fill' as const,
        },
      },
    };
    const hostA = resolveSegmentCrop({ layout: '2-shot', speaker: 'hostA' }, {}, profile);
    expect(hostA.crop).toEqual({ h: 720, w: 640, x: 0, y: 180 });
    const screen = resolveSegmentCrop({ layout: 'screenshare' }, {}, profile);
    expect(screen.crop).toEqual({ h: 360, w: 320, x: 1560, y: 680 });
  });
});

describe('buildKaraokeAss', () => {
  test('emits \\kf karaoke per-word highlight events capped at 3 words and clamped to safeBox', () => {
    const words = [
      { e: 10.4, s: 10.0, w: 'Ship' },
      { e: 10.9, s: 10.4, w: 'fast' },
      { e: 11.4, s: 10.9, w: 'today' },
      { e: 20.5, s: 20.0, w: 'always' },
    ];
    const ass = buildKaraokeAss(
      words,
      [
        { end: 12, start: 10 },
        { end: 22, start: 20 },
      ],
      KARAOKE_STYLE
    );
    // MarginL=48, MarginR=1080-888=192, MarginV=1920-1248=672
    expect(ass).toContain(',48,192,672,1');
    // Highlight color #E83B3B in ASS &HAABBGGRR is &H003B3BE8
    expect(ass).toContain('{\\1c&H003B3BE8\\2c&H00FFFFFF\\kf40}SHIP{\\1c&H00FFFFFF}');
    expect(ass).toContain('{\\1c&H003B3BE8\\2c&H00FFFFFF\\kf50}FAST{\\1c&H00FFFFFF}');
    expect(ass).toContain('{\\1c&H003B3BE8\\2c&H00FFFFFF\\kf50}TODAY{\\1c&H00FFFFFF}');
    // Second segment starts at output t=2.00s
    expect(ass).toContain('Dialogue: 0,0:00:02.00,0:00:02.50,Cap');
    expect(ass).toContain('ALWAYS');
  });

  test('clamps out-of-bounds marginV inside safeBox vertically', () => {
    const ass = buildKaraokeAss([{ e: 1.0, s: 0.0, w: 'Test' }], [{ end: 2, start: 0 }], {
      ...KARAOKE_STYLE,
      marginV: 100,
    });
    // Min MarginV = 1920 - 1248 = 672
    expect(ass).toContain(',48,192,672,1');
  });
});

describe('computeMusicOffset', () => {
  test('is deterministic per clipId and varies across clipIds within valid range', () => {
    const a1 = computeMusicOffset('clip-alpha', 240, 60);
    const a2 = computeMusicOffset('clip-alpha', 240, 60);
    const b1 = computeMusicOffset('clip-beta', 240, 60);
    expect(a1).toBe(a2);
    expect(a1).toBeGreaterThanOrEqual(0);
    expect(a1).toBeLessThanOrEqual(180);
    expect(b1).not.toBe(a1);
  });

  test('returns 0 when track is shorter than clip', () => {
    expect(computeMusicOffset('clip-short-track', 30, 60)).toBe(0);
  });
});

describe('buildVoiceChainFilter', () => {
  test('includes highpass 80Hz, -19 LUFS pre-level, acompressor, and deesser', () => {
    const chain = buildVoiceChainFilter();
    expect(chain).toContain('highpass=f=80');
    expect(chain).toContain('loudnorm=I=-19:TP=-2:LRA=11');
    expect(chain).toContain('acompressor=');
    expect(chain).toContain('deesser');
  });
});

describe('buildTwoPassLoudnormFilter', () => {
  test('produces pass-1 json print filter when no measurement is supplied', () => {
    const pass1 = buildTwoPassLoudnormFilter({ lra: 11, targetLufs: -14, truePeakDbtp: -1.5 });
    expect(pass1).toBe('loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json');
  });

  test('produces pass-2 linear filter with measured stats', () => {
    const pass2 = buildTwoPassLoudnormFilter(
      { lra: 11, targetLufs: -14, truePeakDbtp: -1.5 },
      {
        inputI: '-18.40',
        inputLra: '7.20',
        inputThresh: '-29.10',
        inputTp: '-2.30',
        targetOffset: '0.45',
      }
    );
    expect(pass2).toContain('measured_I=-18.40');
    expect(pass2).toContain('measured_TP=-2.30');
    expect(pass2).toContain('offset=0.45');
    expect(pass2).toContain('linear=true');
  });

  test('parses loudnorm json and stereo sideDb from ffmpeg stderr', () => {
    const sample = `
[Parsed_loudnorm_0 @ 0x1] {
  "input_i" : "-17.50",
  "input_tp" : "-1.80",
  "input_lra" : "6.40",
  "input_thresh" : "-28.00",
  "target_offset" : "0.25"
}`;
    expect(parseLoudnormJson(sample)).toEqual({
      inputI: '-17.50',
      inputLra: '6.40',
      inputThresh: '-28.00',
      inputTp: '-1.80',
      targetOffset: '0.25',
    });
    expect(parseSideDb('[Parsed_volumedetect_1] mean_volume: -42.3 dB')).toBe(-42.3);
  });
});

describe('buildSignatureOverlayFilter', () => {
  test('places centered coordinates accurately for 9:16 red mark at 820,460 / 120px', () => {
    const sig = buildSignatureOverlayFilter('vseg', 1, {
      anchor: 'center',
      image: 'mark.png',
      sizePx: 120,
      x: 820,
      y: 460,
    });
    expect(sig.filter).toContain('[1:v]scale=120:-1[sig]');
    expect(sig.filter).toContain('overlay=760:400:format=auto[vsig]');
  });
});

describe('cut.ts --dry-run CLI', () => {
  test('plans multi-segment karaoke clip without requiring a media file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clip-cutter-test-'));
    try {
      const clipsPath = join(dir, 'clips.json');
      writeFileSync(
        clipsPath,
        JSON.stringify({
          clips: [
            {
              id: 'multi-short',
              segments: [
                { end: 25, layout: '2-shot', speaker: 'hostA', start: 10 },
                { end: 55, layout: 'screenshare', start: 40 },
              ],
              words: [
                { e: 11, s: 10.2, w: 'Build' },
                { e: 12, s: 11.1, w: 'faster' },
              ],
            },
          ],
          layouts: {
            '2-shot': { speakers: { hostA: { h: 720, w: 600, x: 80, y: 180 } } },
            screenshare: { crop: { h: 360, w: 320, x: 1560, y: 680 } },
          },
          profile: {
            captions: { highlightColor: '#E83B3B', maxWordsPerGroup: 3 },
            loudnessLufs: -14,
            truePeakDb: -1.5,
          },
        })
      );
      const res = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'cut.ts'),
          '--clips',
          clipsPath,
          '--source-duration',
          '600',
          '--voice-chain',
          '--review-proxy',
          '--dry-run',
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(res.exitCode).toBe(0);
      const output = JSON.parse(res.stdout.toString());
      expect(output.dryRun).toBe(true);
      expect(output.loudnorm.targetLufs).toBe(-14);
      expect(output.loudnorm.twoPass).toBe(true);
      expect(output.voiceChain).toBe(true);
      expect(output.reviewProxy).toBe(true);
      expect(output.plan[0].seconds).toBe(30);
      expect(output.plan[0].karaoke).toBe(true);
      expect(output.plan[0].segments).toHaveLength(2);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
