import type { ReactNode } from 'react';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

// Keep the subject pinned. Use on full-bleed art, with titles outside the lens.
export function PushIn({
  children,
  x,
  y,
  zoom = 1.14,
}: {
  children: ReactNode;
  x: number;
  y: number;
  zoom?: number;
}) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const t = interpolate(frame, [0, durationInFrames - 1], [0, 1], {
    easing: Easing.inOut(Easing.sin),
  });
  return (
    <AbsoluteFill style={{ overflow: 'hidden' }}>
      <AbsoluteFill
        style={{
          transformOrigin: `${x * 100}% ${y * 100}%`,
          transform: `scale(${Math.max(1, zoom) ** t})`,
        }}
      >
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
}
