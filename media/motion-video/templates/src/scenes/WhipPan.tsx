import type { ReactNode } from 'react';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

export function WhipPan({
  from,
  to,
  brand,
  direction = 'left',
}: {
  from: ReactNode;
  to: ReactNode;
  brand: { background: string };
  direction?: 'left' | 'right';
}) {
  const frame = useCurrentFrame();
  const { width, durationInFrames } = useVideoConfig();
  const pan = (f: number) =>
    interpolate(f, [0, durationInFrames - 1], [0, width], {
      easing: Easing.inOut(Easing.cubic),
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
    });
  const sign = direction === 'left' ? -1 : 1;
  const offset = Math.round(pan(frame));
  // One moving strip. Only soften the fastest exposures, never the landing.
  const blur = Math.max(0, (pan(frame + 1) - pan(frame - 1)) * 0.035 - width * 0.001);
  return (
    <AbsoluteFill style={{ background: brand.background, overflow: 'hidden' }}>
      <AbsoluteFill
        style={{
          filter:
            frame > 0 && frame < durationInFrames - 1 && blur > 0 ? `blur(${blur}px)` : undefined,
        }}
      >
        <AbsoluteFill style={{ transform: `translateX(${sign * offset}px)`, overflow: 'hidden' }}>
          {from}
        </AbsoluteFill>
        <AbsoluteFill
          style={{ transform: `translateX(${sign * (offset - width)}px)`, overflow: 'hidden' }}
        >
          {to}
        </AbsoluteFill>
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
