# The band page

`?band` turns a song into a grid of 3D heads, each singing one part, and records it as a video for
Reels, TikTok or Shorts. It's built on the same engine as the rest of CHIMERA: every head is a
`chimera render notes` (or `render beat`) voice, replayed on the duet page's 3D head.

## Run it

Needs what the README lists (Rust with the `wasm32-unknown-unknown` target, Bun), plus Node 20.19
or 22.12+ (Vite's minimum), `ffmpeg` on the PATH, and Chrome (it encodes the video).

```sh
bun install
cargo build --release -p chimera-cli
bun run band          # builds the wasm and opens http://127.0.0.1:5317/?band=
```

## Make a video

1. Type a song's name and press **Make**. Takes a minute or two for a whole song.
2. Listen. Each part has mute, solo and volume; edit its notes, words or voice and press **Render**.
3. Pick a format (Reels 9:16, Feed 4:5, Square) and press **Record video**. The clip is drawn a
   frame at a time at 60 fps (smooth at any number of heads), then the server mixes the parts'
   own tracks under it at -14 LUFS and saves an MP4 under about 95 MB in
   `public/shows/<song>/videos/`.

## Match a recording (for the lead to sing as the record does)

A MIDI arrangement's tune is a simplification of the singing, and lyric sites time only whole lines,
so without a recording the words are fitted to the MIDI tune: the rhythm is close, the entries and
the bends are guesses. With a recording of the song you have, **Match a recording** on the song's
page measures the real vocal (`tools/band-align.py`, once: `tools/band-align-setup.sh`):

1. Demucs separates the vocal from the band.
2. Whisper hears what words it can; they place each lyric line in the recording. Then wav2vec2
   force-aligns each line's known words in its stretch of the vocal.
3. pyin tracks the vocal's pitch every 11.6 ms.
4. The MIDI file's timeline is fitted to the record (its singing-range parts against the vocal's
   onsets; of the strongest fits, the one most heard words land on).

The lead is then built from that: each syllable at its time and pitch on the record, bends within a
syllable sung as held notes, octave slips in the pitch tracking corrected, and the voice chosen by
the range. The MIDI file's own stand-ins for the singer (a voice track doubling the tune) go, and an
instrument doubling it keeps only its own playing. The recording, its stems and the measurements stay
in the song's folder in `public/shows/` (gitignored); the video's voices are all CHIMERA's.

## What Make does

`tools/band-plugin.ts` (the dev server's `/band/*` routes) and `tools/band.ts` (the CLI), with
`tools/midi-to-band.ts` making the parts:

- **Finds MIDI files** on bitmidi.com named for the song (every word asked for, as many times:
  "Monday Monday" isn't "Manic Monday"), and takes the one with the most voice tracks, less 5 for
  each track named for one instrument and set to another.
- **Words**: the file's own karaoke lyrics; else those of another file of the song, its melody
  aligned note for note with this one's; else lines timed on the recording from lrclib.net (the
  artist with the most entries of the song's length: an original has many reissues, a cover one),
  stretched and moved to fit the arrangement's tempo and intro. The line they fit best sings them,
  even an instrument playing the tune; voices moving with it sing each word at the same moment.
- **Parts**: each track a head (up to 16), at the file's pitch where a voice can sing it; a voice
  track singing chords becomes two voices; a backing line doubling the lead keeps only where it
  parts from it; drums become a beatbox part.
- **The video** shows nine boxes; with more parts, a head takes a box while it sounds and gives it
  up when it rests.

Songs live in `public/shows/`, which git ignores: the MIDI files and lyrics are fetched for local
use and never committed.

## By hand

```sh
bun tools/band.ts import <id> [--title t] [--lyrics-search q]   # public/shows/<id>/source.mid → song.json
bun tools/band.ts render <id>                                   # sing song.json
```

A song file is `{ "title", "bpm", "transpose"?, "parts": [...] }`; a part is
`{ "name", "body": "male" | "female" | "child", "gain"?, "notes": "G3:1 Bb3:.5 r:2 | …", "lyrics" | "scat" }`
or `{ "name", "body", "gain"?, "beat": "B . t . | Pf . t . | …" }` (beatbox notation).
