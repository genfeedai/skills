import type { ReactNode } from 'react';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

// A slanted stroke cuts up through the old frame. Match its angle to the artwork.
export function RuleWipe({
  from,
  to,
  brand,
}: {
  from: ReactNode;
  to: ReactNode;
  brand: { accent: string };
}) {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames } = useVideoConfig();
  const rise = Math.min(width, height) * 0.19;
  const progress = interpolate(frame, [0, durationInFrames - 1], [0, 1], {
    easing: Easing.bezier(0.65, 0, 0.2, 1),
  });
  const edge = (height + rise) * (1 - progress);
  const mask = (y: number) => `polygon(0 ${y}px,100% ${y - rise}px,100% 100%,0 100%)`;
  return (
    <AbsoluteFill style={{ overflow: 'hidden' }}>
      {from}
      <AbsoluteFill style={{ background: brand.accent, clipPath: mask(edge) }} />
      <AbsoluteFill style={{ clipPath: mask(edge + rise * 0.45 * Math.sin(Math.PI * progress)) }}>
        {to}
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
