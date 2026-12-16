import { AbsoluteFill, Img, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';

export function ProductFocus({
  brand,
  src,
  aspect,
  x,
  y,
  zoom = 2,
}: {
  brand: { background: string; accent: string };
  src: string;
  /** Capture width / height and the target's fractional position in the original. */
  aspect: number;
  x: number;
  y: number;
  zoom?: number;
}) {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const size = Math.min(width, height);
  const w = width * 0.81;
  const h = Math.min(height * 0.68, w * 0.94);
  const push = spring({
    frame,
    fps,
    config: { damping: 25 },
    durationInFrames: Math.round(fps * 0.86),
  });
  const aim = spring({
    frame: frame - fps * 0.28,
    fps,
    config: { damping: 19 },
    durationInFrames: Math.round(fps * 0.58),
  });
  const imageWidth = Math.max(w, h * aspect) * (1 + (Math.max(1, zoom) - 1) * push);
  const imageHeight = imageWidth / aspect;
  const offset = (point: number, extent: number, box: number) =>
    Math.max(box - extent, Math.min(0, box / 2 - point * extent));
  const left = offset(x, imageWidth, w);
  const top = offset(y, imageHeight, h);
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
          position: 'relative',
          width: w,
          height: h,
          borderRadius: size * 0.028,
          overflow: 'hidden',
        }}
      >
        <Img
          src={staticFile(src.replace(/^public\//, ''))}
          style={{ position: 'absolute', left, top, width: imageWidth, height: imageHeight }}
        />
        <svg
          width={size * 0.08}
          height={size * 0.09}
          viewBox="0 0 40 45"
          style={{
            position: 'absolute',
            left: left + x * imageWidth + (1 - aim) * w * 0.17,
            top: top + y * imageHeight + (1 - aim) * h * 0.29,
          }}
        >
          <title>Pointer</title>
          <path
            d="M2 2L36 24L22 26L15 40Z"
            fill={brand.accent}
            stroke={brand.background}
            strokeWidth="2"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    </AbsoluteFill>
  );
}
