#!/usr/bin/env bash
# One-time setup for matching a recording (tools/band-align.py), in ~/.cache/chimera-band: Demucs,
# faster-whisper (the small.en model, ~0.5 GB, downloads on first use) and librosa.
set -euo pipefail
dir="$HOME/.cache/chimera-band"
mkdir -p "$dir"
[ -x "$dir/.venv/bin/python" ] || uv venv -q --python 3.12 "$dir/.venv"
uv pip install -q --python "$dir/.venv/bin/python" demucs==4.0.1 faster-whisper==1.2.1 librosa==1.0.1 pretty_midi==0.2.11.post0 soundfile==0.14.0
echo "ready: $dir/.venv/bin/python tools/band-align.py"
