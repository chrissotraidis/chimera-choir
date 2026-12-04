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

1. Type a song, or a song and its artist ("What a Fool Believes by the Doobie Brothers": the artist
   helps find the right words), pick who sings it (**By range**, **Men** or **Women**) and press
   **Make**. Each step shows as it's taken; a whole song takes a minute or two. With **Then record a
   Reels video** on (the default), the video is made as soon as the song opens.
2. Listen, and fix what's off in the side panel:
   - **MIDI file**: the other files found for the song, best first. Choosing one makes the song
     again from it.
   - **Singers**: men or women sing every part that sings like a voice.
   - Each part: its voice, mute, solo and volume; what its track is (**Lead vocal**, **Backing
     vocal**, **Instrument**, **Left out**) and octaves to move it. A track's role or octave makes
     the song again from its file (**Remake and sing**), keeping the voices, volumes and names given
     the other parts; the lead stays the lead unless another track is named it. Its notes, words or
     beat are under **Notes and words**.
   - **Song settings**: tempo, transpose, and timing the lead to a recording of the song you have.
3. Pick a format (Reels 9:16, Feed 4:5, Square) and press **Record video**. The clip is drawn a
   frame at a time at 60 fps (smooth at any number of heads), then the server mixes the parts'
   own tracks under it at -14 LUFS and saves an MP4 under about 95 MB in
   `public/shows/<song>/videos/`. The footer shows how far the video has got and about how long is
   left; when it's done it opens in a player (Escape closes it). **Videos** lists a song's videos,
   to watch again or show in the Finder.

On the song's page a head lights while it sings, clicking a head brings its part up in the side
panel, and Space plays and pauses. The home page lists the songs made before, each with a frame of
its newest video.

A video's captions are the words of the first part and of every part named "Lead vocal…" (Good
Vibrations passes its lead to "Lead vocal (chorus)", the low voice of "I'm pickin' up good
vibrations"), in time order.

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

## From a recording alone (a cappella)

`POST /band/acappella` builds the band from a recording of the song you have, with no MIDI file
(`tools/band-stems.py` then `tools/recording-to-band.ts`). It's off the page: on Elenore its parts
came out far from the record by ear (bass and beatbox especially), so songs are made from MIDI files.

1. Demucs splits vocals, drums, bass and the rest. A karaoke model splits the vocals into lead and
   backing.
2. The lead: its words timed as in *Match a recording*, its pitch by pyin. A syllable is moved an
   octave only when it lands about an octave from the notes before it (a pitch-tracker slip), so a
   chorus that leaps up stays up.
3. Harmonies: Basic Pitch's notes from the backing stem and from the whole vocal stem (a mono mix's
   blended harmonies stay mostly in the lead stem), less the lead's own pitch class, dealt to up to
   three voices. They sing the lead's words where they move with it, else "ooh", in the lead's kind
   of voice when it reaches the notes.
4. Bass: a voice singing "dum" from the bass stem's pitch and onsets. Drums: a beatbox part.
5. **Compare with the record** plays 10 s of the record and then the heads' same 10 s
   (`videos/compare.mp3`).

The song runs at 240 BPM so every part keeps the record's own timing to 31 ms.

## What Make does

`tools/band-plugin.ts` (the dev server's `/band/*` routes) and `tools/band.ts` (the CLI), with
`tools/midi-to-band.ts` making the parts:

- **Finds MIDI files** on bitmidi.com and midis101.com named for the song (every word asked for, as
  many times: "Monday Monday" isn't "Manic Monday"), and takes the one with the most voice tracks,
  less 5 for each track named for one instrument and set to another. A file with its own karaoke
  lyrics is taken instead if it plays two thirds as much: its words are timed to its own tune (on
  Amazing Grace the fullest file borrowed none that fitted, and its lead sang 3 lines of 16; the
  karaoke file's sang all 16). The rest are kept in `found.json`, for the page's **MIDI file** menu.
- **Words**: the file's own karaoke lyrics; else those of another file of the song, its melody
  aligned note for note with this one's; else lines timed on the recording from lrclib.net (the
  artist with the most entries of the song's length: an original has many reissues, a cover one),
  stretched and moved to fit the arrangement's tempo and intro. The line they fit best sings them,
  even an instrument playing the tune; voices moving with it sing each word at the same moment.
  Karaoke words on a busy instrument (a piano with the tune in its chords) get a lead of their own:
  the top note each syllable starts on, else the note another track starts then nearest the tune.
- **Tempo**: a file that changes tempo keeps every note at its time in seconds, on one grid (the
  fastest tempo that holds for a tenth of the song); sung at its first tempo, Bohemian Rhapsody's
  144 BPM sections came out twice as long.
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
