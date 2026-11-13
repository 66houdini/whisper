#!/usr/bin/env bash
# Downloads one public-domain LibriVox chapter and cuts the spike's test clips with ffmpeg.
# Output goes to spike/audio/ (git-ignored).
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)/audio"
SRC_URL="https://archive.org/download/art_of_war_librivox/art_of_war_01-02_sun_tzu_64kb.mp3"
mkdir -p "$DIR"

if [ ! -f "$DIR/source.mp3" ]; then
  curl -L --fail -o "$DIR/source.mp3" "$SRC_URL"
fi

# Skip the first 30 s (LibriVox disclaimer) so the clips are continuous reading.
cut() { # name seconds extra-ffmpeg-args...
  local name="$1" secs="$2"; shift 2
  ffmpeg -hide_banner -loglevel error -y -ss 30 -t "$secs" -i "$DIR/source.mp3" -ac 1 -ar 16000 "$@" "$DIR/$name"
}
cut clip60.mp3 60 -b:a 32k
cut clip300.mp3 300 -b:a 32k
cut clip60.wav 60 -c:a pcm_s16le
cut clip300.wav 300 -c:a pcm_s16le

ls -l "$DIR"
