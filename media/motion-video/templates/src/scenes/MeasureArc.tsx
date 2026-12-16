import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

// A percentage is printed once. Only the arc moves, so no intermediate claim appears.
export function MeasureArc({
  brand,
  percent,
}: {
  brand: { background: string; accent: string; text: string; font: string };
  percent: number;
}) {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  if (!(percent >= 0 && percent <= 100)) throw new Error('Expected a percentage from 0 to 100');
  const progress = interpolate(frame, [0, fps * 0.9], [0, 1], {
    easing: Easing.bezier(0.5, 0, 0.15, 1),
    extrapolateRight: 'clamp',
  });
  const size = Math.min(width, height) * 0.77;
  const turn = percent * progress * 3.6;
  return (
    <AbsoluteFill
      style={{
        background: brand.background,
        alignItems: 'center',
        justifyContent: 'center',
        paddingBottom: height > width ? height * 0.12 : 0,
      }}
    >
      <svg width={size} height={size} viewBox="-50 -50 100 100">
        <title>{percent}%</title>
        <g fill="none" strokeWidth="5" transform="rotate(-90)">
          <circle r="44" stroke={brand.text} opacity=".12" />
          <circle
            r="44"
            stroke={brand.accent}
            pathLength="100"
            strokeDasharray={`${percent * progress} 100`}
          />
        </g>
        <path d="M0 -49V-39" stroke={brand.text} strokeWidth="1.4" transform={`rotate(${turn})`} />
        <text
          textAnchor="middle"
          y="0"
          dy=".34em"
          fontFamily={brand.font}
          fill={brand.text}
          fontWeight="700"
          fontSize={Math.min(31, 96 / (String(percent).length + 1))}
          letterSpacing="-.055em"
        >
          {percent}%
        </text>
      </svg>
    </AbsoluteFill>
  );
}
