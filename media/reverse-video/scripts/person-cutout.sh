#!/bin/sh
# Cuts the person out of a clip with the macOS person detection (any Mac, no download).
# ./person-cutout.sh <in.mp4> <person.webm>
set -e
here=$(cd "$(dirname "$0")" && pwd); work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/frames" "$work/masks"
swiftc -O "$here/person-mask.swift" -o "$work/person-mask"
fps=$(ffprobe -v error -select_streams v -show_entries stream=r_frame_rate -of csv=p=0 "$1")
ffmpeg -v error -i "$1" "$work/frames/%04d.png"
"$work/person-mask" "$work/frames" "$work/masks"
ffmpeg -v error -y -i "$1" -framerate "$fps" -i "$work/masks/%04d.png" \
  -filter_complex "[1]format=gray[m];[0][m]alphamerge,format=yuva420p" \
  -an -c:v libvpx-vp9 -crf 18 -b:v 0 "$2"
