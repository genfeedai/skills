import { AbsoluteFill, Img, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';

export function LogoLock({
  brand,
}: {
  brand: { logo: string; background: string; accent: string };
}) {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const size = Math.min(width, height);
  const hit = spring({
    frame,
    fps,
    durationInFrames: Math.round(fps * 0.55),
    config: { damping: 13, stiffness: 180 },
  });
  const pulse = spring({
    frame,
    fps,
    durationInFrames: Math.round(fps * 0.75),
    config: { damping: 22 },
  });
  return (
    <AbsoluteFill
      style={{
        background: brand.background,
        alignItems: 'center',
        justifyContent: 'center',
        paddingBottom: height > width ? height * 0.12 : 0,
      }}
    >
      <div
        style={{
          position: 'absolute',
          width: size * 0.66,
          height: size * 0.66,
          borderRadius: '50%',
          border: `${size * 0.016}px solid ${brand.accent}`,
          transform: `scale(${0.38 + 0.62 * pulse})`,
          opacity: 1 - pulse,
        }}
      />
      <Img
        src={staticFile(brand.logo.replace(/^public\//, ''))}
        style={{
          width: width * 0.61,
          height: size * 0.39,
          objectFit: 'contain',
          transform: `scale(${0.48 + 0.52 * hit})`,
        }}
      />
    </AbsoluteFill>
  );
}
