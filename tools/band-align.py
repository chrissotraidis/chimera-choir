"""
Measure a recording of a song for the band page (tools/band.ts import uses the result):

  python tools/band-align.py <recording> <source.mid> <timed-lyrics.json> <out.json> [--work dir]

1. Demucs (htdemucs) separates the vocal from the band.
2. faster-whisper hears what words it can in the vocal (on sung words it catches about a third); the
   song's known lyric lines (timed-lyrics.json) are matched to them word by word, which places each
   line in the recording (a line no word was heard in: from its time in the lyrics, moved as the
   heard lines are). Then each line's words are force-aligned in its stretch of the vocal with
   wav2vec2 (torchaudio's WAV2VEC2_ASR_BASE_960H): knowing the words, the model only decides where
   each letter falls, which holds up on singing where transcribing doesn't.
3. librosa's pyin tracks the vocal's pitch every 256 samples at 22.05 kHz (11.6 ms).
4. The MIDI arrangement's timeline is fitted to the recording: the onsets of its notes in the
   singing range (the parts that stand in for the voice) against the vocal's onset strength,
   stretched 0.97 to 1.03 times and moved up to 40 s; of the strongest fits, the one most heard
   words land on (within 70 ms of such a note).

The output: {"words": [{"text", "line", "start", "end", "heard"}], "f0": {"hop", "midi": [...|null]},
"warp": {"scale", "offset", "score"}}, recording seconds = MIDI seconds * scale + offset.
Setup: tools/band-align-setup.sh. Nothing of the recording is kept but what this writes and the stems
in --work.
"""
import json, re, sys, difflib
from pathlib import Path

import numpy as np

SR = 22050
HOP = 256


def separate(audio: Path, work: Path) -> tuple[Path, Path]:
    """The vocal and the rest, each a WAV in `work` (kept: a second run reuses them). The model runs
    here and soundfile writes the stems (demucs' own writer needs torchaudio's torchcodec)."""
    vocals, band = work / "vocals.wav", work / "no_vocals.wav"
    if vocals.exists() and band.exists():
        return vocals, band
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
    voice = stems[model.sources.index("vocals")]
    rest = stems.sum(0) - voice
    soundfile.write(str(vocals), voice.T.numpy(), model.samplerate)
    soundfile.write(str(band), rest.T.numpy(), model.samplerate)
    return vocals, band


def norm(w: str) -> str:
    return re.sub(r"[^a-z']", "", w.lower()).strip("'")


def word_times(vocals: Path, lines: list[dict], work: Path) -> list[dict]:
    import librosa
    from faster_whisper import WhisperModel

    known = [{"text": w, "line": i} for i, line in enumerate(lines) for w in re.sub(r"[^A-Za-z' ]", " ", line["text"]).split()]
    prompt = " ".join(line["text"] for line in lines)[:600]
    # the samples, not the path: faster-whisper's own decoder breaks on newer PyAV releases
    audio, _ = librosa.load(str(vocals), sr=16000, mono=True)
    # what Whisper hears, once per recording (kept in work): one greedy pass, no retries at higher
    # temperatures (on singing they loop for minutes), silence skipped
    cache = work / "heard.json"
    if cache.exists():
        heard = json.loads(cache.read_text())
    else:
        model = WhisperModel("small.en", device="cpu", compute_type="int8")
        segments, _ = model.transcribe(audio, language="en", word_timestamps=True, initial_prompt=prompt, condition_on_previous_text=False, vad_filter=True, beam_size=1, temperature=0.0)
        heard = [{"w": norm(w.word), "start": w.start, "end": w.end} for s in segments for w in (s.words or []) if norm(w.word)]
        cache.write_text(json.dumps(heard))
    # each known word matched to a heard one, in order
    matcher = difflib.SequenceMatcher(a=[norm(k["text"]) for k in known], b=[h["w"] for h in heard], autojunk=False)
    for block in matcher.get_matching_blocks():
        for j in range(block.size):
            k, h = known[block.a + j], heard[block.b + j]
            k.update(start=h["start"], end=h["end"], heard=True)
    # how far the recording sits from the lyrics' line times: the median over lines a word was heard in
    shifts = [k["start"] - lines[k["line"]]["time"] for i, k in enumerate(known) if k.get("heard") and (i == 0 or known[i - 1]["line"] != k["line"])]
    shift = float(np.median(shifts)) if shifts else 0.0
    # each line's stretch of the recording: from its first heard word (else its time, moved) to the next line's
    starts = []
    for i, line in enumerate(lines):
        first = next((k for k in known if k["line"] == i and k.get("heard")), None)
        starts.append(first["start"] - 0.25 if first else line["time"] + shift)
    for i in range(1, len(starts)):
        starts[i] = max(starts[i], starts[i - 1] + 0.3)
    force_align(audio, known, starts)
    return known


def force_align(audio: np.ndarray, known: list[dict], starts: list[float]) -> None:
    """Each line's words placed in its stretch of the vocal (16 kHz samples) by CTC forced alignment;
    a word the aligner can't place keeps a time between its neighbours."""
    import torch, torchaudio

    bundle = torchaudio.pipelines.WAV2VEC2_ASR_BASE_960H
    model = bundle.get_model().eval()
    labels = bundle.get_labels()
    index = {c: i for i, c in enumerate(labels)}
    for line in range(len(starts)):
        words = [k for k in known if k["line"] == line]
        letters = [[index[c] for c in re.sub(r"[^A-Z']", "", k["text"].upper()) if c in index] for k in words]
        if not words or not any(letters):
            continue
        lo = max(0.0, starts[line] - 0.3)
        hi = min(len(audio) / 16000, (starts[line + 1] if line + 1 < len(starts) else lo + 8.0) + 0.3)
        seg = torch.tensor(audio[int(lo * 16000) : int(hi * 16000)], dtype=torch.float32)[None]
        if seg.shape[1] < 1600:
            continue
        with torch.inference_mode():
            emission, _ = model(seg)
        tokens, spans = [], []
        for w, ls in zip(words, letters):
            if tokens and ls:
                tokens.append(index["|"])
            tokens.extend(ls)
        frames = emission.shape[1]
        # CTC needs a frame a letter and one more between repeated letters; a stretch too short for its
        # words is left to the neighbours' placing
        repeats = sum(1 for a, b in zip(tokens, tokens[1:]) if a == b)
        if len(tokens) + repeats > frames:
            continue
        try:
            aligned, _ = torchaudio.functional.forced_align(emission.log_softmax(-1), torch.tensor([tokens], dtype=torch.int32), blank=0)
        except RuntimeError:
            continue
        sec = (hi - lo) / frames
        # each token's first and last frame, then each word's letters
        path = aligned[0].tolist()
        where = []
        t = 0
        for f, tok in enumerate(path):
            if tok != 0 and (f == 0 or path[f - 1] != tok):
                where.append([f, f])
            elif tok != 0 and where:
                where[-1][1] = f
        k = 0
        for w, ls in zip(words, letters):
            if not ls:
                continue
            span = where[k : k + len(ls)]
            k += len(ls) + 1  # the word's letters and the "|" after it
            if len(span) == len(ls):
                w.update(start=round(lo + span[0][0] * sec, 3), end=round(lo + (span[-1][1] + 1) * sec, 3), aligned=True)
    # a word nothing placed: between its neighbours
    for i, k in enumerate(known):
        if "start" in k:
            continue
        before = next((known[j] for j in range(i - 1, -1, -1) if "start" in known[j]), None)
        after = next((known[j] for j in range(i + 1, len(known)) if "start" in known[j]), None)
        lo = before["end"] if before else starts[k["line"]]
        hi = after["start"] if after else lo + 0.5
        k.update(start=lo, end=max(lo + 0.08, min(hi, lo + 0.4)))


def pitch(vocals: Path) -> list:
    import librosa

    y, _ = librosa.load(str(vocals), sr=SR, mono=True)
    f0, voiced, _ = librosa.pyin(y, fmin=70, fmax=1100, sr=SR, frame_length=2048, hop_length=HOP)
    midi = librosa.hz_to_midi(f0)
    return [round(float(m), 2) if v and np.isfinite(m) else None for m, v in zip(midi, voiced)]


def warp(vocals: Path, midi_path: Path, words: list[dict]) -> dict:
    import librosa, pretty_midi

    y, _ = librosa.load(str(vocals), sr=SR, mono=True)
    env = librosa.onset.onset_strength(y=y, sr=SR, hop_length=512)
    env = (env - env.mean()) / (env.std() + 1e-9)
    rate = SR / 512
    pm = pretty_midi.PrettyMIDI(str(midi_path))
    # the parts in the singing range (not drums, not basses): the voice and what stands in for it
    sung = [i for i in pm.instruments if not i.is_drum and i.notes and 55 <= np.median([n.pitch for n in i.notes]) <= 84 and not 32 <= i.program <= 39]
    onsets = np.array(sorted(n.start for i in sung for n in i.notes))
    heard = np.array([w["start"] for w in words if w.get("heard")])
    span = int(40 * rate)
    fits = []
    for scale in np.arange(0.97, 1.0301, 0.0005):
        frames = np.round(onsets * scale * rate).astype(int)
        n = max(len(env), frames.max() + 1) + span
        imp = np.zeros(n)
        np.add.at(imp, frames, 1.0)
        imp = np.convolve(imp, np.hanning(5), mode="same")
        size = 1 << int(np.ceil(np.log2(len(env) + n)))
        corr = np.fft.irfft(np.fft.rfft(env, size) * np.conj(np.fft.rfft(imp, size)), size) / len(onsets)
        lags = np.r_[size - span : size, 0:span]
        values = corr[lags]
        for k in np.argsort(values)[-6:]:
            lag = lags[k] if lags[k] < size // 2 else lags[k] - size
            fits.append((float(values[k]), float(scale), float(lag / rate)))
    fits.sort(reverse=True)
    best_corr = fits[0][0]
    # among the fits within 10% of the best: the one most heard words land on (within 70 ms of a sung note)
    def landed(scale, offset):
        at = onsets * scale + offset
        return int(sum(np.min(np.abs(at - t)) <= 0.07 for t in heard)) if len(heard) else 0
    near = [f for f in fits if f[0] >= 0.9 * best_corr]
    corr, scale, offset = max(near, key=lambda f: (landed(f[1], f[2]), f[0]))
    return {"scale": round(scale, 4), "offset": round(offset, 3), "score": round(corr, 4), "landed": landed(scale, offset), "heard": int(len(heard))}


def main():
    args = sys.argv[1:]
    work = Path(args[args.index("--work") + 1]) if "--work" in args else Path("/tmp/chimera-band-align")
    audio, midi_path, lyrics_path, out = (Path(a) for a in [a for a in args if not a.startswith("--") and a != str(work)][:4])
    work.mkdir(parents=True, exist_ok=True)
    lines = json.loads(lyrics_path.read_text())["lines"]
    vocals, band = separate(audio, work)
    words = word_times(vocals, lines, work)
    result = {"words": words, "f0": {"hop": HOP / SR, "midi": pitch(vocals)}, "warp": warp(vocals, midi_path, words)}
    out.write_text(json.dumps(result))
    print(json.dumps({"words": len(words), "heard": sum(1 for w in words if w.get("heard")), "aligned": sum(1 for w in words if w.get("aligned")), "warp": result["warp"]}))


if __name__ == "__main__":
    main()
