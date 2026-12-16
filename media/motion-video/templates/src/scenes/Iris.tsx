import type { ReactNode } from 'react';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

// Adapted from MIT-licensed reference code. Keep THIRD_PARTY_NOTICES with copies.
export function Iris({
  from,
  to,
  brand,
  x,
  y,
}: {
  from: ReactNode;
  to: ReactNode;
  brand: { accent: string };
  /** Centre of the outgoing detail, as fractions of the frame. */
  x: number;
  y: number;
}) {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames } = useVideoConfig();
  const t = interpolate(frame, [0, durationInFrames - 1], [0, 1], {
    easing: Easing.inOut(Easing.quad),
  });
  const origin = `${x * 100}% ${y * 100}%`;
  const reach = Math.hypot(width * Math.max(x, 1 - x), height * Math.max(y, 1 - y)) + 2;
  const radius = t * reach;
  const rim = Math.sin(t * Math.PI) * Math.min(width, height) * 0.024;
  return (
    <AbsoluteFill style={{ overflow: 'hidden' }}>
      {from}
      <AbsoluteFill
        style={{ background: brand.accent, clipPath: `circle(${radius + rim}px at ${origin})` }}
      />
      <AbsoluteFill style={{ clipPath: `circle(${radius}px at ${origin})` }}>
        <AbsoluteFill
          style={{ transformOrigin: origin, transform: `scale(${1 + 0.18 * (1 - t) ** 3})` }}
        >
          {to}
        </AbsoluteFill>
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
