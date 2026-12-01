#!/usr/bin/env bash
# Cuts the integration clips from the M0 LibriVox source (public domain): two pre-split chunks of a
# 2-minute stretch with a 2 s overlap, as the upload CLI will produce them. Mono, 16 kHz, 32 kbps MP3.
set -euo pipefail
cd "$(dirname "$0")/.."
A=spike/audio
[ -f "$A/source.mp3" ] || bash spike/scripts/make-clips.sh >/dev/null
[ -f "$A/it-0.mp3" ] || ffmpeg -hide_banner -loglevel error -y -ss 30 -t 62 -i "$A/source.mp3" -ac 1 -ar 16000 -b:a 32k "$A/it-0.mp3"
[ -f "$A/it-1.mp3" ] || ffmpeg -hide_banner -loglevel error -y -ss 90 -t 62 -i "$A/source.mp3" -ac 1 -ar 16000 -b:a 32k "$A/it-1.mp3"
ls -l "$A"/it-*.mp3
