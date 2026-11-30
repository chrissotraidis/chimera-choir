#!/usr/bin/env bash
# One-time setup for matching a recording (tools/band-align.py), in ~/.cache/chimera-band: Demucs,
# faster-whisper (the small.en model, ~0.5 GB, downloads on first use) and librosa. For a band made
# from a recording alone (tools/band-stems.py): Basic Pitch, and audio-separator in an environment of
# its own (its numpy and protobuf clash with Basic Pitch's); its karaoke model downloads on first use.
set -euo pipefail
dir="$HOME/.cache/chimera-band"
mkdir -p "$dir"
[ -x "$dir/.venv/bin/python" ] || uv venv -q --python 3.12 "$dir/.venv"
uv pip install -q --python "$dir/.venv/bin/python" demucs==4.0.1 faster-whisper==1.2.1 librosa==1.0.1 pretty_midi==0.2.11.post0 soundfile==0.14.0
# setuptools under 81 keeps pkg_resources, which Basic Pitch's resampy still imports
uv pip install -q --python "$dir/.venv/bin/python" basic-pitch==0.3.0 protobuf==4.25.9 "setuptools<81"
[ -x "$dir/.sep-venv/bin/python" ] || uv venv -q --python 3.12 "$dir/.sep-venv"
uv pip install -q --python "$dir/.sep-venv/bin/python" "audio-separator[cpu]==0.49.0" audioread==3.1.0
echo "ready: $dir/.venv/bin/python tools/band-align.py"
