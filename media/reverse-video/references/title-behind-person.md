# Titles behind a person, and exits that break into grains

Read this when the reference puts large type behind the subject, tilts or scales type with the camera, or dissolves a shot into particles. It is built in [Remotion](https://www.remotion.dev) on top of the generated clips.

## Cut the person out

```bash
./scripts/person-cutout.sh shot.mp4 shot-person.webm
```

The script runs on macOS with ffmpeg and the Xcode command line tools installed. The person detection is part of macOS, so nothing is downloaded and nothing leaves the machine. On another system, use any video matting tool that writes a video with an alpha channel.

Check the cut-out on full-size frames before going on. Dark clothes on a dark set are where a cut-out gets holes, so ask for mid-tone clothes when you write the shot prompt.

## Stack the layers

Bottom to top: the clip, the title, the cut-out of the same clip from the same start frame and at the same speed, then the small supporting lines.

- Split the title around the head (`PUSH` and `IN`, `RO` and `LL`) so it stays readable. A shoulder may cover the bottom of a letter; a head must not hide a whole one.
- Move the title with the camera so it sits in the room: scale up on a push in, scale down on a pull out, rotate on a roll. Read the angle or size from the clip's first and last frames, and tween between them.
- Look at the last frame of every shot, not only the first. That is where a rotating title runs into the supporting lines and a moving subject covers them.

## Break the outgoing shot into grains

[assets/particle-exit.ts](../assets/particle-exit.ts) is a presentation for `TransitionSeries` from `@remotion/transitions`. Use `particles({})` with `linearTiming({ durationInFrames: 10 })`, and render with `--gl=angle`.

The shot lengths overlap by the length of each transition: the reel is the sum of the shots minus the sum of the transitions.

## Pace

- Start the first real move within about 3 seconds. Each shot ends when its line has been said and read.
- Speed the clip up in the edit (`playbackRate` 1.4 to 1.7 holds up for a camera move) so the whole move fits a 2 to 2.5 second shot. Give the cut-out the same rate.
- Play a shot where lips move at normal speed, and fit the voice to the lips.
- Place the voice first, then set each shot's length from its line. Check that no line starts before the last one ends.
