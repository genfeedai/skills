import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCompositorHtml,
  checkImageTextHits,
  evaluateThumbnailTextQa,
  parseOcrHits,
  resolveFormatContext,
  resolveSignatureBox,
  type Spec,
  validateSpecVariants,
} from './compose.ts';

describe('thumbnail-compositor compose.ts', () => {
  test('resolveSignatureBox supports legacy corners, exact pixel boxes, anchor center, and ratio placements', () => {
    // Legacy corner placement (widthRatio + insetRatio)
    const legacy = resolveSignatureBox(
      { corner: 'top-left', file: 'brand/mark.svg', insetRatio: 0.0375, widthRatio: 0.075 },
      1280,
      720
    );
    expect(legacy).toEqual({
      asset: 'brand/mark.svg',
      height: 96,
      left: 48,
      top: 48,
      width: 96,
    });

    // V2 thumbnail_16x9 exact pixel box (top-left anchor)
    const thumbV2 = resolveSignatureBox(
      {
        anchor: 'top-left',
        asset: 'assets/brand/asterisk-white.png',
        color: '#FFFFFF',
        sizePx: 96,
        x: 1136,
        y: 576,
      },
      1280,
      720
    );
    expect(thumbV2).toEqual({
      asset: 'assets/brand/asterisk-white.png',
      color: '#FFFFFF',
      height: 96,
      left: 1136,
      top: 576,
      width: 96,
    });

    // V2 cover_9x16 centered anchor box
    const coverV2 = resolveSignatureBox(
      {
        anchor: 'center',
        asset: 'assets/brand/asterisk-red.png',
        color: '#E83B3B',
        sizePx: 120,
        x: 880,
        y: 345,
      },
      1080,
      1920
    );
    expect(coverV2).toEqual({
      asset: 'assets/brand/asterisk-red.png',
      color: '#E83B3B',
      height: 120,
      left: 820,
      top: 285,
      width: 120,
    });

    // V2 livestream_16x9 defined on 1920x1080 scaled down to 1280x720 canvas
    const liveScaled = resolveSignatureBox(
      {
        anchor: 'top-left',
        asset: 'assets/brand/asterisk-red.png',
        color: '#E83B3B',
        sizePx: 144,
        x: 1704,
        y: 864,
      },
      1280,
      720,
      [1920, 1080]
    );
    expect(liveScaled).toEqual({
      asset: 'assets/brand/asterisk-red.png',
      color: '#E83B3B',
      height: 96,
      left: 1136,
      top: 576,
      width: 96,
    });

    // Ratio coordinates (xRatio, yRatio, sizeRatio, anchor: center)
    const byXyRatio = resolveSignatureBox(
      {
        anchor: 'center',
        asset: 'brand/mark.svg',
        sizeRatio: 0.1,
        xRatio: 0.5,
        yRatio: 0.25,
      },
      1000,
      800
    );
    expect(byXyRatio).toEqual({
      asset: 'brand/mark.svg',
      height: 100,
      left: 450,
      top: 150,
      width: 100,
    });

    // Separate insetXRatio / insetYRatio + bottom-right position
    const byInsetRatios = resolveSignatureBox(
      {
        asset: 'brand/mark.svg',
        insetXRatio: 0.0375,
        insetYRatio: 0.0667,
        position: 'bottom-right',
        sizeRatio: 0.075,
      },
      1280,
      720
    );
    expect(byInsetRatios).toEqual({
      asset: 'brand/mark.svg',
      height: 96,
      left: 1136,
      top: 576,
      width: 96,
    });
  });

  test('supports video-brand-profile v2 per-format resolution and text-free artwork mode', () => {
    const v2Profile = {
      colors: { accentRed: '#E83B3B', ink: '#0D0D0D', white: '#FFFFFF' },
      formats: {
        cover_9x16: {
          canvas: [1080, 1920] as [number, number],
          signature: {
            anchor: 'center' as const,
            asset: 'assets/brand/asterisk-red.png',
            color: '#E83B3B',
            sizePx: 120,
            x: 880,
            y: 345,
          },
        },
        livestream_16x9: {
          canvas: [1920, 1080] as [number, number],
          signature: {
            anchor: 'top-left' as const,
            asset: 'assets/brand/asterisk-red.png',
            color: '#E83B3B',
            sizePx: 144,
            x: 1704,
            y: 864,
          },
        },
        thumbnail_16x9: {
          canvas: [1280, 720] as [number, number],
          signature: {
            anchor: 'top-left' as const,
            asset: 'assets/brand/asterisk-white.png',
            color: '#FFFFFF',
            sizePx: 96,
            x: 1136,
            y: 576,
          },
          textPolicy: 'none' as const,
        },
      },
      profileVersion: '2.0',
    };

    const spec: Spec = {
      mode: 'recap',
      profile: v2Profile,
      variants: [
        { backdropFile: 'art/a.png', hypothesis: 'Topic icon first', name: 'Variant A' },
        { backdropFile: 'art/b.png', hypothesis: 'Contrast split', name: 'Variant B' },
        { backdropFile: 'art/c.png', hypothesis: 'Minimal focal object', name: 'Variant C' },
      ],
    };

    const ctx = resolveFormatContext(spec);
    expect(ctx.formatKey).toBe('thumbnail_16x9');
    expect(ctx.textPolicy).toBe('none');
    expect(ctx.signatureBox).toEqual({
      asset: 'assets/brand/asterisk-white.png',
      color: '#FFFFFF',
      height: 96,
      left: 1136,
      top: 576,
      width: 96,
    });
    expect(validateSpecVariants(spec, ctx)).toHaveLength(0);

    // Rejects headline text when textPolicy is "none"
    const invalidSpec: Spec = {
      ...spec,
      variants: [
        { hypothesis: 'Should fail', name: 'Bad A', text: ['BIG TITLE'] },
        { hypothesis: 'Clean B', name: 'B' },
        { hypothesis: 'Clean C', name: 'C' },
      ],
    };
    const errors = validateSpecVariants(invalidSpec, ctx);
    expect(errors.some((e) => e.includes('textPolicy is "none"'))).toBe(true);

    // buildCompositorHtml in text-free mode omits scrim and headline, stamps only signature
    const firstVariant = spec.variants[0];
    if (!firstVariant) throw new Error('expected first variant');
    const html = buildCompositorHtml({
      height: ctx.height,
      profile: ctx.profile,
      resolveUrl: (p) => `file:///${p}`,
      signatureBox: ctx.signatureBox,
      textPolicy: ctx.textPolicy,
      variant: firstVariant,
      width: ctx.width,
    });
    expect(html).not.toContain('class="scrim"');
    expect(html).not.toContain('class="text"');
    expect(html).toContain('class="signature"');
    expect(html).toContain('left:1136px;top:576px;width:96px');
  });

  test('buildCompositorHtml preserves legacy text, accentWord, and scrim behavior', () => {
    const spec: Spec = {
      mode: 'recap',
      profile: {
        accent: '#7c5cff',
        dark: '#0b0b10',
        light: '#f5f5f7',
        maxWords: 4,
        signature: {
          corner: 'top-left',
          file: 'brand/mark.svg',
          insetRatio: 0.0375,
          widthRatio: 0.075,
        },
        uppercase: true,
        version: '1.0',
      },
      variants: [
        {
          accentWord: 'FREE',
          backdropGradient: ['#101820', '#2a1a4a'],
          hypothesis: 'Price anchor',
          name: 'A',
          text: ['FREE RENDER', 'NO BILL'],
        },
        { hypothesis: 'B', name: 'B', text: ['LOCAL'] },
        { hypothesis: 'C', name: 'C', text: ['FAST'] },
      ],
    };

    const ctx = resolveFormatContext(spec);
    expect(ctx.textPolicy).toBe('allow');
    expect(validateSpecVariants(spec, ctx)).toHaveLength(0);

    const firstVariant = spec.variants[0];
    if (!firstVariant) throw new Error('expected first variant');
    const html = buildCompositorHtml({
      height: ctx.height,
      profile: ctx.profile,
      resolveUrl: (p) => `file:///${p}`,
      signatureBox: ctx.signatureBox,
      textPolicy: ctx.textPolicy,
      variant: firstVariant,
      width: ctx.width,
    });
    expect(html).toContain('class="scrim"');
    expect(html).toContain('<span class="accent">FREE</span> RENDER');
    expect(html).toContain('left:48px;top:48px;width:96px');
  });

  test('evaluateThumbnailTextQa and checkImageTextHits handle stray AI text, allowedWords, and missing tesseract', () => {
    expect(parseOcrHits('  *  AI   GENERATED!!  *  ')).toEqual(['AI', 'GENERATED']);

    // Missing tesseract degrades gracefully to unavailable
    const missingProbe = checkImageTextHits('thumb.png', {
      runner: () => ({
        error: Object.assign(new Error('not found'), { code: 'ENOENT' }),
        status: null,
        stdout: '',
      }),
    });
    expect(missingProbe.available).toBe(false);
    expect(missingProbe.status).toBe('unavailable');

    const unavailableQa = evaluateThumbnailTextQa({
      ocr: missingProbe,
      textPolicy: 'none',
      variantName: 'Variant A',
    });
    expect(unavailableQa.status).toBe('unavailable');

    // Clean text-free thumbnail passes
    const cleanProbe = checkImageTextHits('thumb.png', {
      runner: () => ({ status: 0, stdout: ' * \n' }),
    });
    expect(cleanProbe.hits).toEqual([]);
    const passQa = evaluateThumbnailTextQa({
      ocr: cleanProbe,
      textPolicy: 'none',
      variantName: 'Variant A',
    });
    expect(passQa.status).toBe('PASS');

    // Stray AI-rendered text fails text-free thumbnail QA
    const dirtyProbe = checkImageTextHits('thumb.png', {
      runner: () => ({ status: 0, stdout: 'SUBSCRIBE NOW 10X' }),
    });
    const failQa = evaluateThumbnailTextQa({
      ocr: dirtyProbe,
      textPolicy: 'none',
      variantName: 'Variant B',
    });
    expect(failQa.status).toBe('FAIL');
    expect(failQa.hits).toContain('SUBSCRIBE');

    // Allowed topic logo words pass when explicitly whitelisted
    const allowedProbe = checkImageTextHits('thumb.png', {
      runner: () => ({ status: 0, stdout: 'OpenAI' }),
    });
    const allowedQa = evaluateThumbnailTextQa({
      allowedWords: ['OpenAI'],
      ocr: allowedProbe,
      textPolicy: 'none',
      variantName: 'Variant C',
    });
    expect(allowedQa.status).toBe('PASS');
  });

  test('CLI --dry-run resolves external --profile v2 placement and textPolicy without Chrome', () => {
    const dir = mkdtempSync(join(tmpdir(), 'thumb-cli-'));
    try {
      const profileFile = join(dir, 'profile.json');
      const specFile = join(dir, 'thumbs.json');
      writeFileSync(
        profileFile,
        JSON.stringify({
          formats: {
            thumbnail_16x9: {
              canvas: [1280, 720],
              signature: {
                anchor: 'top-left',
                asset: 'assets/brand/asterisk-white.png',
                color: '#FFFFFF',
                sizePx: 96,
                x: 1136,
                y: 576,
              },
              textPolicy: 'none',
            },
          },
          profileVersion: '2.0',
        })
      );
      writeFileSync(
        specFile,
        JSON.stringify({
          mode: 'recap',
          variants: [
            { hypothesis: 'H1', name: 'A' },
            { hypothesis: 'H2', name: 'B' },
            { hypothesis: 'H3', name: 'C' },
          ],
        })
      );

      const res = Bun.spawnSync(
        [
          'bun',
          'run',
          join(import.meta.dir, 'compose.ts'),
          '--spec',
          specFile,
          '--profile',
          profileFile,
          '--check-text',
          '--dry-run',
        ],
        { stderr: 'pipe', stdout: 'pipe' }
      );
      expect(res.exitCode).toBe(0);
      const out = JSON.parse(res.stdout.toString());
      expect(out.dryRun).toBe(true);
      expect(out.format).toBe('thumbnail_16x9');
      expect(out.textPolicy).toBe('none');
      expect(out.checkText).toBe(true);
      expect(out.signatureBox).toEqual({
        asset: 'assets/brand/asterisk-white.png',
        color: '#FFFFFF',
        height: 96,
        left: 1136,
        top: 576,
        width: 96,
      });
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
