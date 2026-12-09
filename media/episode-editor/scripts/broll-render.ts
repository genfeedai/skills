#!/usr/bin/env bun
/**
 * broll-render: compact-viewport HTML/CSS/GSAP -> transparent RGBA .mov renderer.
 * Driven by a declarative JSON manifest. Supports deterministic CDP frame stepping
 * via window.setTime(sec, dur) with true alpha transparency, or headless Chrome
 * --screenshot static fallback when CDP/Playwright is unavailable. Encodes to
 * QuickTime Animation (qtrle) or ProRes 4444 (prores_ks) with configurable parallel
 * workers. Zero external npm packages.
 *
 *   bun run scripts/broll-render.ts --manifest broll.json [--out out/broll] \
 *     [--workers 4] [--codec qtrle|prores_ks] [--dry-run] [--force]
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type AlphaMovCodec = 'prores_ks' | 'qtrle';

export interface BrollClipSpec {
  codec?: AlphaMovCodec;
  durationSeconds: number;
  fps?: number;
  height: number;
  htmlFile: string;
  id: string;
  query?: Record<string, boolean | number | string> | string;
  targetFps?: number;
  width: number;
}

export interface BrollManifest {
  clips: BrollClipSpec[];
  codec?: AlphaMovCodec;
  fps?: number;
  targetFps?: number;
}

export interface BrollManifestValidation {
  errors: string[];
  valid: boolean;
  warnings: string[];
}

export interface FrameSchedule {
  captureFps: number;
  durationSeconds: number;
  frameCount: number;
  targetFps: number;
  timestamps: number[];
}

export interface AlphaMovArgsOptions {
  codec?: AlphaMovCodec;
  framePattern: string;
  inputFps: number;
  loopDurationSeconds?: number;
  outputFile: string;
  targetFps?: number;
}

export interface BrollClipPlan {
  captureMode: 'cdp' | 'static-screenshot';
  chromeScreenshotArgs: string[];
  codec: AlphaMovCodec;
  durationSeconds: number;
  ffmpegArgs: string[];
  frameCount: number;
  fps: number;
  height: number;
  htmlFile: string;
  id: string;
  outputFile: string;
  targetFps: number;
  url: string;
  width: number;
}

const VALID_CODECS = new Set<AlphaMovCodec>(['prores_ks', 'qtrle']);
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/brave-browser',
  '/opt/pw-browsers/chromium/chrome-linux64/chrome',
  '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome'),
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(`broll-render: ${message}\n`);
  process.exit(1);
}

function findChrome(override?: string): string {
  const list = override ? [override, ...CHROME_CANDIDATES] : CHROME_CANDIDATES;
  for (const candidate of list) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return fail('no Chrome or Chromium found. Install one or set CHROME_PATH.');
}

export function validateBrollManifest(manifest: BrollManifest): BrollManifestValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!manifest || !Array.isArray(manifest.clips) || manifest.clips.length === 0) {
    return {
      errors: ['manifest.clips must be a non-empty array'],
      valid: false,
      warnings,
    };
  }

  if (manifest.codec && !VALID_CODECS.has(manifest.codec)) {
    errors.push(`manifest.codec "${manifest.codec}" must be qtrle or prores_ks`);
  }
  if (manifest.fps !== undefined && (!Number.isFinite(manifest.fps) || manifest.fps <= 0)) {
    errors.push(`manifest.fps (${manifest.fps}) must be a positive number`);
  }
  if (
    manifest.targetFps !== undefined &&
    (!Number.isFinite(manifest.targetFps) || manifest.targetFps <= 0)
  ) {
    errors.push(`manifest.targetFps (${manifest.targetFps}) must be a positive number`);
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < manifest.clips.length; i++) {
    const clip = manifest.clips[i];
    if (!clip) continue;
    const label = clip.id || `clip[${i}]`;

    if (!clip.id || !SAFE_ID_PATTERN.test(clip.id)) {
      errors.push(`${label}: id must match ${SAFE_ID_PATTERN.source}`);
    } else if (seenIds.has(clip.id)) {
      errors.push(`${label}: duplicate clip id "${clip.id}"`);
    } else {
      seenIds.add(clip.id);
    }

    if (!clip.htmlFile || !clip.htmlFile.trim()) {
      errors.push(`${label}: htmlFile is required`);
    }

    if (!Number.isInteger(clip.width) || clip.width <= 0) {
      errors.push(`${label}: width (${clip.width}) must be a positive integer`);
    } else if (clip.width % 2 !== 0) {
      errors.push(`${label}: width (${clip.width}) must be even for video encoding`);
    }

    if (!Number.isInteger(clip.height) || clip.height <= 0) {
      errors.push(`${label}: height (${clip.height}) must be a positive integer`);
    } else if (clip.height % 2 !== 0) {
      errors.push(`${label}: height (${clip.height}) must be even for video encoding`);
    }

    if (clip.width > 1920 || clip.height > 1080) {
      warnings.push(
        `${label}: viewport ${clip.width}x${clip.height} exceeds 1080p; compact card viewports (e.g. 600x520) render significantly faster`
      );
    }

    if (!Number.isFinite(clip.durationSeconds) || clip.durationSeconds <= 0) {
      errors.push(`${label}: durationSeconds (${clip.durationSeconds}) must be > 0`);
    }

    const fps = clip.fps ?? manifest.fps ?? 30;
    if (!Number.isFinite(fps) || fps <= 0 || fps > 120) {
      errors.push(`${label}: fps (${fps}) must be within (0, 120]`);
    }

    const targetFps = clip.targetFps ?? manifest.targetFps ?? fps;
    if (!Number.isFinite(targetFps) || targetFps <= 0 || targetFps > 120) {
      errors.push(`${label}: targetFps (${targetFps}) must be within (0, 120]`);
    }

    const codec = clip.codec ?? manifest.codec ?? 'qtrle';
    if (!VALID_CODECS.has(codec)) {
      errors.push(`${label}: unsupported codec "${codec}" (use qtrle or prores_ks)`);
    }
  }

  return { errors, valid: errors.length === 0, warnings };
}

export function computeFrameSchedule(
  durationSeconds: number,
  captureFps: number,
  targetFps?: number
): FrameSchedule {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`durationSeconds must be positive (got ${durationSeconds})`);
  }
  if (!Number.isFinite(captureFps) || captureFps <= 0) {
    throw new Error(`captureFps must be positive (got ${captureFps})`);
  }
  const outFps = targetFps ?? captureFps;
  if (!Number.isFinite(outFps) || outFps <= 0) {
    throw new Error(`targetFps must be positive (got ${outFps})`);
  }

  const frameCount = Math.max(1, Math.round(durationSeconds * captureFps));
  const timestamps: number[] = [];
  for (let i = 0; i < frameCount; i++) {
    const raw = Math.min(durationSeconds, i / captureFps);
    timestamps.push(Math.round(raw * 1_000_000) / 1_000_000);
  }
  return {
    captureFps,
    durationSeconds,
    frameCount,
    targetFps: outFps,
    timestamps,
  };
}

export function buildAlphaMovArgs(opts: AlphaMovArgsOptions): string[] {
  const codec: AlphaMovCodec = opts.codec ?? 'qtrle';
  const targetFps = opts.targetFps ?? opts.inputFps;

  const codecArgs =
    codec === 'prores_ks'
      ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16']
      : ['-c:v', 'qtrle'];

  if (opts.loopDurationSeconds !== undefined) {
    return [
      '-y',
      '-loop',
      '1',
      '-framerate',
      String(opts.inputFps),
      '-i',
      opts.framePattern,
      '-t',
      String(opts.loopDurationSeconds),
      '-vf',
      `fps=${targetFps},format=rgba`,
      ...codecArgs,
      opts.outputFile,
    ];
  }

  return [
    '-y',
    '-framerate',
    String(opts.inputFps),
    '-i',
    opts.framePattern,
    '-vf',
    `fps=${targetFps},format=rgba`,
    ...codecArgs,
    opts.outputFile,
  ];
}

export function buildClipUrl(
  htmlFile: string,
  query?: Record<string, boolean | number | string> | string
): string {
  const baseUrl = pathToFileURL(resolve(htmlFile)).href;
  if (!query) return baseUrl;
  if (typeof query === 'string') {
    const trimmed = query.replace(/^\?/, '');
    return trimmed ? `${baseUrl}?${trimmed}` : baseUrl;
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${baseUrl}?${qs}` : baseUrl;
}

export function buildChromeScreenshotArgs(opts: {
  height: number;
  outputPng: string;
  url: string;
  width: number;
}): string[] {
  return [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--allow-file-access-from-files',
    '--default-background-color=00000000',
    `--window-size=${opts.width},${opts.height}`,
    `--screenshot=${opts.outputPng}`,
    opts.url,
  ];
}

export function buildBrollRenderPlan(
  manifest: BrollManifest,
  outDir: string,
  options?: { codecOverride?: AlphaMovCodec; staticFallback?: boolean }
): BrollClipPlan[] {
  return manifest.clips.map((clip) => {
    const fps = clip.fps ?? manifest.fps ?? 30;
    const targetFps = clip.targetFps ?? manifest.targetFps ?? fps;
    const codec = options?.codecOverride ?? clip.codec ?? manifest.codec ?? 'qtrle';
    const schedule = computeFrameSchedule(clip.durationSeconds, fps, targetFps);
    const outputFile = join(outDir, `${clip.id}.mov`);
    const url = buildClipUrl(clip.htmlFile, clip.query);
    const captureMode =
      options?.staticFallback || schedule.frameCount === 1 ? 'static-screenshot' : 'cdp';
    const framePattern =
      captureMode === 'static-screenshot'
        ? join(outDir, `.frames-${clip.id}`, 'frame-00000.png')
        : join(outDir, `.frames-${clip.id}`, 'frame-%05d.png');

    const ffmpegArgs = buildAlphaMovArgs({
      codec,
      framePattern,
      inputFps: fps,
      loopDurationSeconds: captureMode === 'static-screenshot' ? clip.durationSeconds : undefined,
      outputFile,
      targetFps,
    });

    const chromeScreenshotArgs = buildChromeScreenshotArgs({
      height: clip.height,
      outputPng: join(outDir, `.frames-${clip.id}`, 'frame-00000.png'),
      url,
      width: clip.width,
    });

    return {
      captureMode,
      chromeScreenshotArgs,
      codec,
      durationSeconds: clip.durationSeconds,
      ffmpegArgs,
      frameCount: schedule.frameCount,
      fps,
      height: clip.height,
      htmlFile: clip.htmlFile,
      id: clip.id,
      outputFile,
      targetFps,
      url,
      width: clip.width,
    };
  });
}

async function waitForWsUrl(proc: ReturnType<typeof spawn>, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buffer = '';
    const timer = setTimeout(() => {
      rejectUrl(new Error('timed out waiting for Chrome DevTools WebSocket URL'));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
      if (match?.[1]) {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        resolveUrl(match[1]);
      }
    };

    proc.stderr?.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Chrome exited early (${code ?? 'null'}) before DevTools opened`));
    });
  });
}

class SimpleCdpClient {
  private nextId = 1;
  private pending = new Map<
    number,
    { reject: (err: Error) => void; resolve: (val: Record<string, unknown>) => void }
  >();
  private ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        error?: { message?: string };
        id?: number;
        result?: Record<string, unknown>;
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message ?? 'CDP error'));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    return new Promise((resolveClient, rejectClient) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(
        () => rejectClient(new Error('CDP WebSocket connect timeout')),
        10_000
      );
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolveClient(new SimpleCdpClient(ws));
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        rejectClient(new Error('CDP WebSocket connection failed'));
      });
    });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { reject: rejectCmd, resolve: resolveCmd });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function captureFramesViaCdp(
  chromeBinary: string,
  clipPlan: BrollClipPlan,
  framesDir: string
): Promise<boolean> {
  const schedule = computeFrameSchedule(clipPlan.durationSeconds, clipPlan.fps, clipPlan.targetFps);
  const proc = spawn(
    chromeBinary,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      '--allow-file-access-from-files',
      '--remote-debugging-port=0',
      `--window-size=${clipPlan.width},${clipPlan.height}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let client: SimpleCdpClient | null = null;
  try {
    const browserWs = await waitForWsUrl(proc);
    client = await SimpleCdpClient.connect(browserWs);
    const created = await client.send('Target.createTarget', {
      height: clipPlan.height,
      url: 'about:blank',
      width: clipPlan.width,
    });
    const targetId = String(created.targetId ?? '');
    const attached = await client.send('Target.attachToTarget', {
      flatten: true,
      targetId,
    });
    const sessionId = String(attached.sessionId ?? '');

    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
    await client.send(
      'Emulation.setDeviceMetricsOverride',
      {
        deviceScaleFactor: 1,
        height: clipPlan.height,
        mobile: false,
        width: clipPlan.width,
      },
      sessionId
    );
    await client.send(
      'Emulation.setDefaultBackgroundColorOverride',
      { color: { a: 0, b: 0, g: 0, r: 0 } },
      sessionId
    );
    await client.send('Page.navigate', { url: clipPlan.url }, sessionId);

    // Wait for document readyState === 'complete' and fonts ready
    for (let attempt = 0; attempt < 50; attempt++) {
      const ready = await client.send(
        'Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true },
        sessionId
      );
      const val = (ready.result as { value?: string } | undefined)?.value;
      if (val === 'complete') break;
      await Bun.sleep(50);
    }
    await client.send(
      'Runtime.evaluate',
      {
        awaitPromise: true,
        expression: 'document.fonts ? document.fonts.ready.then(() => true) : true',
        returnByValue: true,
      },
      sessionId
    );

    for (let i = 0; i < schedule.timestamps.length; i++) {
      const sec = schedule.timestamps[i] ?? 0;
      await client.send(
        'Runtime.evaluate',
        {
          awaitPromise: true,
          expression: `typeof window.setTime === 'function' ? Promise.resolve(window.setTime(${sec}, ${clipPlan.durationSeconds})) : Promise.resolve()`,
          returnByValue: true,
        },
        sessionId
      );
      const shot = await client.send(
        'Page.captureScreenshot',
        { format: 'png', omitBackground: true },
        sessionId
      );
      const b64 = String(shot.data ?? '');
      const framePath = join(framesDir, `frame-${String(i).padStart(5, '0')}.png`);
      await Bun.write(framePath, Buffer.from(b64, 'base64'));
    }

    await client.send('Target.closeTarget', { targetId }).catch(() => {});
    return true;
  } catch {
    return false;
  } finally {
    client?.close();
    proc.kill();
  }
}

async function renderClip(
  chromeBinary: string,
  clipPlan: BrollClipPlan,
  force: boolean
): Promise<{ captureMode: 'cdp' | 'static-screenshot'; id: string; outputFile: string }> {
  if (existsSync(clipPlan.outputFile) && !force) {
    throw new Error(
      `refusing to overwrite existing clip ${clipPlan.outputFile} (pass --force to replace)`
    );
  }
  if (!existsSync(resolve(clipPlan.htmlFile))) {
    throw new Error(`htmlFile not found for clip "${clipPlan.id}": ${clipPlan.htmlFile}`);
  }

  const framesDir = mkdtempSync(join(tmpdir(), `broll-${clipPlan.id}-`));
  try {
    let usedMode: 'cdp' | 'static-screenshot' = clipPlan.captureMode;
    if (usedMode === 'cdp') {
      const ok = await captureFramesViaCdp(chromeBinary, clipPlan, framesDir);
      if (!ok) usedMode = 'static-screenshot';
    }

    if (usedMode === 'static-screenshot') {
      const pngPath = join(framesDir, 'frame-00000.png');
      const chromeArgs = buildChromeScreenshotArgs({
        height: clipPlan.height,
        outputPng: pngPath,
        url: clipPlan.url,
        width: clipPlan.width,
      });
      const shot = spawnSync(chromeBinary, chromeArgs, { encoding: 'utf8', timeout: 120_000 });
      if (shot.status !== 0) {
        throw new Error(
          `chrome screenshot failed for ${clipPlan.id}: ${shot.stderr.slice(0, 300)}`
        );
      }
    }

    const framePattern =
      usedMode === 'static-screenshot'
        ? join(framesDir, 'frame-00000.png')
        : join(framesDir, 'frame-%05d.png');

    const ffmpegArgs = buildAlphaMovArgs({
      codec: clipPlan.codec,
      framePattern,
      inputFps: clipPlan.fps,
      loopDurationSeconds: usedMode === 'static-screenshot' ? clipPlan.durationSeconds : undefined,
      outputFile: clipPlan.outputFile,
      targetFps: clipPlan.targetFps,
    });

    const enc = spawnSync('ffmpeg', ffmpegArgs, { encoding: 'utf8', timeout: 300_000 });
    if (enc.status !== 0) {
      throw new Error(`ffmpeg encode failed for ${clipPlan.id}: ${enc.stderr.slice(0, 400)}`);
    }
    return { captureMode: usedMode, id: clipPlan.id, outputFile: clipPlan.outputFile };
  } finally {
    rmSync(framesDir, { force: true, recursive: true });
  }
}

async function main(): Promise<void> {
  const manifestPath = arg('manifest');
  if (!manifestPath) fail('--manifest <broll.json> is required');
  if (!existsSync(resolve(manifestPath))) fail(`manifest not found: ${manifestPath}`);

  const manifest = JSON.parse(readFileSync(resolve(manifestPath), 'utf8')) as BrollManifest;
  const validation = validateBrollManifest(manifest);
  if (!validation.valid) {
    fail(`invalid manifest:\n  - ${validation.errors.join('\n  - ')}`);
  }

  const outDir = resolve(arg('out') ?? 'broll-out');
  const workersRaw = Number(arg('workers') ?? 4);
  const workers = Number.isFinite(workersRaw)
    ? Math.min(Math.max(Math.floor(workersRaw), 1), 16)
    : 4;
  const codecArg = arg('codec') as AlphaMovCodec | undefined;
  if (codecArg && !VALID_CODECS.has(codecArg)) {
    fail(`--codec must be qtrle or prores_ks (got "${codecArg}")`);
  }
  const dryRun = process.argv.includes('--dry-run');
  const staticFallback = process.argv.includes('--static-fallback');
  const force = process.argv.includes('--force');

  const plans = buildBrollRenderPlan(manifest, outDir, {
    codecOverride: codecArg,
    staticFallback,
  });

  if (dryRun) {
    const payload = {
      clips: plans.map((p) => ({
        captureMode: p.captureMode,
        chromeScreenshotCommand: ['chrome', ...p.chromeScreenshotArgs],
        codec: p.codec,
        durationSeconds: p.durationSeconds,
        ffmpegCommand: ['ffmpeg', ...p.ffmpegArgs],
        frameCount: p.frameCount,
        fps: p.fps,
        height: p.height,
        id: p.id,
        outputFile: p.outputFile,
        targetFps: p.targetFps,
        url: p.url,
        width: p.width,
      })),
      dryRun: true,
      outDir,
      totalFrames: plans.reduce((sum, p) => sum + p.frameCount, 0),
      warnings: validation.warnings,
      workers,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  const chromeBinary = findChrome(arg('chrome'));
  mkdirSync(outDir, { recursive: true });

  const results: Array<{ captureMode: string; id: string; outputFile: string }> = [];
  let cursor = 0;

  const workerCount = Math.min(workers, plans.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < plans.length) {
        const current = plans[cursor++];
        if (!current) break;
        const rendered = await renderClip(chromeBinary, current, force);
        results.push(rendered);
      }
    })
  );

  process.stdout.write(
    `${JSON.stringify(
      {
        clips: results,
        outDir,
        warnings: validation.warnings,
        workers: workerCount,
      },
      null,
      2
    )}\n`
  );
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    fail(err instanceof Error ? err.message : String(err));
  });
}
