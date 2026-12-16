import { AbsoluteFill, spring, useCurrentFrame, useVideoConfig } from 'remotion';

export function LineLift({
  brand,
  lead,
  answer,
}: {
  brand: { background: string; text: string; accent: string; font: string };
  lead: string;
  answer: string;
}) {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const size = Math.min(
    height * 0.26,
    width * 0.23,
    (width * 1.36) / Math.max(lead.length, answer.length)
  );
  return (
    <AbsoluteFill
      style={{
        background: brand.background,
        justifyContent: 'center',
        paddingInline: '10%',
        paddingBottom: height > width ? height * 0.12 : 0,
        fontFamily: brand.font,
        fontSize: size,
        fontWeight: 700,
        letterSpacing: '-.055em',
        lineHeight: 1.12,
      }}
    >
      {([false, true] as const).map((second) => {
        const lift = spring({
          frame: frame - (second ? 0.16 : 0) * fps,
          fps,
          config: { damping: 24 },
          durationInFrames: Math.round(fps * 0.56),
        });
        return (
          <div
            key={String(second)}
            style={{
              overflow: 'hidden',
              overflowWrap: 'anywhere',
              color: second ? brand.accent : brand.text,
            }}
          >
            <div
              style={{
                transform: `translateY(${(1 - lift) * (second ? 112 : 8)}%) rotate(${(1 - lift) * (second ? -3 : 0)}deg)`,
                transformOrigin: 'left bottom',
              }}
            >
              {second ? answer : lead}
            </div>
          </div>
        );
      })}
    </AbsoluteFill>
  );
}
