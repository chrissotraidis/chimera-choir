"""
Measure a recording for an a cappella band built from the record alone, no MIDI file:

  python tools/band-stems.py <recording> <timed-lyrics.json> <out.json> --work <dir>

1. Demucs (htdemucs) splits it into vocals, drums, bass and the rest.
2. A karaoke model (UVR_MDXNET_KARA_2, through audio-separator) splits the vocals into the lead and
   the backing voices.
3. The lead: its words' times (Whisper, then wav2vec2 forced alignment, as tools/band-align.py) and its
   pitch (pyin), from the lead stem alone.
4. The backing voices: their notes, chords included, by Basic Pitch (Spotify's note transcriber), from
   the backing stem and from the whole vocal stem. A mono mix's blended harmonies stay mostly in the
   karaoke model's lead, so the vocal stem's notes are where most of them are found. The lead's own
   notes among them are left out later (tools/recording-to-band.ts).
5. The bass: its pitch (pyin, 30 to 350 Hz) and where its notes start (onsets in the bass stem).
6. The drums: each hit (onsets in the drum stem) named by where its energy is: kick (mostly under
   150 Hz), snare (mostly 150 Hz to 5 kHz), hat (mostly over 5 kHz), crash (loud and high).

Output: {"duration", "tempo", "words", "f0": {"hop", "midi"}, "backing": [[start, end, midi, level]],
"bass": {"hop", "midi", "onsets"}, "drums": [[time, kind]]}, all in seconds of the recording.
Setup: tools/band-align-setup.sh. The stems stay in --work.
"""
import importlib.util, json, sys
from pathlib import Path

import numpy as np

here = Path(__file__).parent
spec = importlib.util.spec_from_file_location("band_align", here / "band-align.py")
align = importlib.util.module_from_spec(spec)
spec.loader.exec_module(align)
SR, HOP = align.SR, align.HOP


def four_stems(audio: Path, work: Path) -> dict:
    names = ["vocals", "drums", "bass", "other"]
    paths = {n: work / (n + ".wav") for n in names}
    if all(p.exists() for p in paths.values()):
        return paths
    import librosa, soundfile, torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    model = get_model("htdemucs")
    model.eval()
    y, _ = librosa.load(str(audio), sr=model.samplerate, mono=False)
    if y.ndim == 1:
        y = np.stack([y, y])
    wav = torch.tensor(y, dtype=torch.float32)
    ref = wav.mean(0)
    wav = (wav - ref.mean()) / (ref.std() + 1e-8)
    with torch.no_grad():
        stems = apply_model(model, wav[None], device="cpu", progress=False)[0]
    stems = stems * (ref.std() + 1e-8) + ref.mean()
    for n in names:
        soundfile.write(str(paths[n]), stems[model.sources.index(n)].T.numpy(), model.samplerate)
    return paths


def lead_and_backing(vocals: Path, work: Path) -> tuple[Path, Path]:
    lead, backing = work / "lead.wav", work / "backing.wav"
    if lead.exists() and backing.exists():
        return lead, backing
    import subprocess

    # audio-separator has its own environment: its numpy and protobuf clash with basic-pitch's
    cache = Path.home() / ".cache/chimera-band"
    subprocess.run(
        [str(cache / ".sep-venv/bin/audio-separator"), str(vocals), "-m", "UVR_MDXNET_KARA_2.onnx",
         "--model_file_dir", str(cache / "models"), "--output_dir", str(work), "--output_format", "WAV", "--log_level", "warning"],
        check=True,
    )
    out = list(work.glob(vocals.stem + "_*.wav"))
    # the karaoke model's "Vocals" is the lead, its "Instrumental" the rest of the voices
    lead_out = next(p for p in out if "(Vocals)" in p.name)
    back_out = next(p for p in out if "(Instrumental)" in p.name)
    lead_out.rename(lead)
    back_out.rename(backing)
    return lead, backing


def backing_notes(backing: Path) -> list:
    import os
    import scipy.signal
    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch.inference import predict

    # basic-pitch still calls scipy.signal.gaussian, which newer scipy keeps only under signal.windows
    scipy.signal.gaussian = scipy.signal.windows.gaussian
    # the ONNX copy of the model (the default is TensorFlow's, which isn't installed)
    model = os.path.join(os.path.dirname(ICASSP_2022_MODEL_PATH), "nmp.onnx")
    _, _, events = predict(str(backing), model, onset_threshold=0.55, frame_threshold=0.35, minimum_note_length=110, minimum_frequency=110, maximum_frequency=1000)
    return sorted([[round(float(s), 3), round(float(e), 3), int(p), round(float(a), 3)] for s, e, p, a, *_ in events])


def bass_line(bass: Path) -> dict:
    import librosa

    y, _ = librosa.load(str(bass), sr=SR, mono=True)
    f0, voiced, _ = librosa.pyin(y, fmin=30, fmax=350, sr=SR, frame_length=4096, hop_length=HOP)
    midi = librosa.hz_to_midi(f0)
    onsets = librosa.onset.onset_detect(y=y, sr=SR, hop_length=HOP, units="time", backtrack=True)
    return {"hop": HOP / SR, "midi": [round(float(m), 2) if v and np.isfinite(m) else None for m, v in zip(midi, voiced)], "onsets": [round(float(t), 3) for t in onsets]}


def drum_hits(drums: Path) -> list:
    import librosa

    y, _ = librosa.load(str(drums), sr=SR, mono=True)
    times = librosa.onset.onset_detect(y=y, sr=SR, hop_length=HOP, units="time", backtrack=False, delta=0.08)
    spec = np.abs(librosa.stft(y, n_fft=2048, hop_length=HOP))
    freqs = librosa.fft_frequencies(sr=SR, n_fft=2048)
    bands = [(freqs < 150), (freqs >= 150) & (freqs < 5000), (freqs >= 5000)]
    loud = np.sqrt((spec**2).sum(0))
    level = np.percentile(loud, 95)
    hits = []
    for t in times:
        f = int(t * SR / HOP)
        window = spec[:, f : f + 4].mean(1)
        low, mid, high = (float(window[b].sum()) for b in bands)
        total = low + mid + high + 1e-9
        if loud[f : f + 4].max() < 0.12 * level:
            continue
        if low / total > 0.45:
            kind = "kick"
        elif high / total > 0.45:
            kind = "crash" if loud[f : f + 4].max() > 0.8 * level else "hat"
        else:
            kind = "snare"
        hits.append([round(float(t), 3), kind])
    return hits


def main():
    args = sys.argv[1:]
    work = Path(args[args.index("--work") + 1])
    audio, lyrics_path, out = (Path(a) for a in [a for a in args if not a.startswith("--") and a != str(work)][:3])
    work.mkdir(parents=True, exist_ok=True)
    import librosa

    stems = four_stems(audio, work)
    lead, backing = lead_and_backing(stems["vocals"], work)
    lines = json.loads(lyrics_path.read_text())["lines"]
    words = align.word_times(lead, lines, work)
    y, _ = librosa.load(str(audio), sr=SR, mono=True)
    tempo, _ = librosa.beat.beat_track(y=y, sr=SR)
    result = {
        "duration": round(len(y) / SR, 3),
        "tempo": round(float(np.atleast_1d(tempo)[0]), 1),
        "words": words,
        "f0": {"hop": HOP / SR, "midi": align.pitch(lead)},
        "backing": sorted(backing_notes(backing) + backing_notes(stems["vocals"])),
        "bass": bass_line(stems["bass"]),
        "drums": drum_hits(stems["drums"]),
    }
    out.write_text(json.dumps(result))
    print(json.dumps({"duration": result["duration"], "tempo": result["tempo"], "words": len(words), "aligned": sum(1 for w in words if w.get("aligned")), "backing notes": len(result["backing"]), "bass onsets": len(result["bass"]["onsets"]), "drum hits": len(result["drums"])}))


if __name__ == "__main__":
    main()
