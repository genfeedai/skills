import {
  AbsoluteFill,
  Easing,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';

export function Revision({
  brand,
  before,
  after,
}: {
  brand: { background: string; text: string; accent: string; font: string };
  before: string;
  after: string;
}) {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const stroke = interpolate(frame / fps, [0.24, 0.52], [0, 1], {
    easing: Easing.inOut(Easing.cubic),
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const edit = spring({
    frame: frame - 0.44 * fps,
    fps,
    durationInFrames: Math.round(fps * 0.54),
    config: { damping: 16 },
  });
  const size = Math.min(
    height * 0.25,
    width * 0.23,
    (width * 1.24) / Math.max(after.length, before.length)
  );
  return (
    <AbsoluteFill
      style={{
        background: brand.background,
        color: brand.text,
        alignItems: 'center',
        justifyContent: 'center',
        paddingBottom: height > width ? height * 0.12 : 0,
        fontFamily: brand.font,
        fontSize: size,
        fontWeight: 700,
        lineHeight: 1.15,
        letterSpacing: '-.05em',
        textAlign: 'center',
        overflowWrap: 'anywhere',
      }}
    >
      <div
        style={{
          position: 'relative',
          maxWidth: '74%',
          transform: `translateY(${50 * (1 - edit)}%)`,
        }}
      >
        <span style={{ opacity: 1 - 0.55 * edit }}>{before}</span>
        <div
          style={{
            position: 'absolute',
            top: '52%',
            left: '-4%',
            width: '108%',
            height: '.065em',
            background: brand.accent,
            transformOrigin: 'left',
            transform: `rotate(-6deg) scaleX(${stroke})`,
          }}
        />
      </div>
      <div
        style={{
          maxWidth: '76%',
          fontStyle: 'italic',
          color: brand.accent,
          opacity: edit,
          transform: `rotate(${(edit - 1) * 12}deg) scale(${edit})`,
        }}
      >
        {after}
      </div>
    </AbsoluteFill>
  );
}
