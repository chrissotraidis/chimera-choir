/**
 * A MIDI file → a band song (tools/band.ts): each track one head, on the file's own tempo, its
 * notes on a 32nd-note grid (the drums on sixteenths, the beatbox's step). A head sings one note
 * at a time, so a track's chords give their
 * top note (the bottom one for a bass). Drums (channel 10) become a beatbox part. Karaoke lyrics
 * (lyric or text events) are sung by the track whose notes they fall on; every other part sings
 * one syllable for its instrument ("dum" for a bass, "dah" for a guitar, "ah" for a choir); another
 * tune whose notes fall on the lyrics (a second vocal, a backing line) sings the words too. Every part
 * keeps the file's pitch when a voice can sing it (a whole part moves an octave only when it can't,
 * and is reported; a lone note out of reach moves an octave).
 *
 * The vocal layers: a choir or voice track that sings chords becomes two voices (its top and bottom
 * notes); a backing phrase that answers the lead (as "(all the leaves are brown)" does) sings the
 * words of the line it answers. A file without lyrics can borrow them from another file of the same
 * song (a karaoke file): its melody is matched note for note to the other's, and each word goes to
 * the note it was sung on there. Harmony voices can be added on the lines the song repeats (the
 * chorus, the title): they sing the melody's words and rhythm on the chord the other tracks play.
 */
import { Midi } from "@tonejs/midi";
import { parseMidi, writeMidi } from "midi-file";
import type { BandPart, BandSong } from "./band.ts";

export interface MidiImport {
  title: string;
  /** where the song starts (s), rounded down to a bar */
  start?: number;
  /** how long it runs (s); 0 or missing is the whole song */
  length?: number;
  /** harmony voices to add on the lines the song repeats (0–3): below the melody, further below, above it */
  harmonies?: number;
  /** another MIDI file of the song with lyrics, for a file that has none */
  lyricsFrom?: Uint8Array;
  /** the song's lyric lines timed on a recording `duration` s long (from a lyrics site), for a file with no lyrics of its own or borrowed */
  timedLyrics?: { duration: number; lines: { time: number; text: string }[] };
  /** a recording of the song measured by tools/band-align.py: the lead is sung as it is there */
  sung?: Alignment;
  /** the syllables `render notes` will read in a text (the engine's lyricsToSyllables) */
  syllables: (text: string) => number;
  /** what the user says a track is (by its index among the tracks with notes), and octaves to move it */
  roles?: Arrange;
}

/** what a track is: the singer, a backing voice, an instrument played on a voice, or left out */
export type Role = "lead" | "backing" | "instrument" | "off";
/** by track: what it is, the octaves it moves, and (for one left out, to list it) what it was called */
export type Arrange = Record<number, { role?: Role; octave?: number; name?: string }>;

export type Note = { start: number; end: number; midi: number };

/** a recording measured (tools/band-align.py): its words' times, its vocal's pitch, its timeline against the MIDI file's */
export interface Alignment {
  words: { text: string; line: number; start: number; end: number; heard?: boolean }[];
  /** the vocal's pitch (MIDI note, fractional) every `hop` s; null where it isn't voiced */
  f0: { hop: number; midi: (number | null)[] };
  /** recording seconds = MIDI seconds × scale + offset */
  warp: { scale: number; offset: number; score: number };
}
type Piece = { step: number; text: string; endsWord: boolean; lineStart: boolean };
type Line = { name: string; family: string; notes: Note[]; low: boolean; vocal: boolean; lyrics?: string; harmony?: boolean; doubled?: boolean; together?: boolean; recorded?: boolean; track: number };

/**
 * heads a song gets at most: a clip shows nine at a time (the rest take turns in their boxes), and
 * Chrome keeps about 16 WebGL contexts alive, one a head, so a few stay spare
 */
const MAX_PARTS = 13;
export const STEPS = 8; // grid steps per beat for the tunes (32nds: quick syllables stay apart)
const BEAT_STEPS = 4; // per beat for the drums (the beatbox notation's sixteenths)
const SIXTEENTH = STEPS / 4;
const NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
const RANGE = { male: [36, 69], female: [55, 81], child: [57, 84] } as const;
type Body = keyof typeof RANGE;
/** General MIDI drum notes → beatbox sounds, the earlier winning a step two of them share */
const DRUMS: [number[], string][] = [
  [[35, 36], "B"],
  [[38, 39, 40], "Pf"],
  [[49, 52, 55, 57], "kch"],
  [[37, 41, 43, 45, 47, 48, 50], "K"],
  [[46], "tss"],
];
const OTHER_DRUM = "t";
const SCAT: Record<string, string> = { bass: "dum", guitar: "dah", brass: "bah", reed: "doo", pipe: "doo", strings: "ah", ensemble: "ah", "synth lead": "la", "synth pad": "ooh" };
/** the mix a new song starts from: the lead a little in front, the other voices under it */
const GAIN = { lead: 1, backing: 0.5, harmony: 0.38, together: 0.75, vocal: 0.7, bass: 0.85, other: 0.65, drums: 3.2 };
/** a track that stands for a voice: a choir or voice patch, or a name that says so ("Lead 2" is a sung part) */
const isVoice = (t: { name: string; instrument: { number: number } }) => [52, 53, 54].includes(t.instrument.number) || /voc|voice|vox|choir|sing|melod|\blead\s*\d/i.test(t.name);
/** harmony voices: which voice each is placed against (-1 the melody), and on which side */
const HARMONY = [
  { name: "Harmony (low)", against: -1, side: -1, bodies: ["male", "female"] as Body[] },
  { name: "Harmony (lower)", against: 0, side: -1, bodies: ["male", "female"] as Body[] },
  { name: "Harmony (high)", against: -1, side: 1, bodies: ["female", "child"] as Body[] },
];

const bits = (mask: number) => [...Array(12).keys()].filter((pc) => mask & (1 << pc)).length;

/**
 * Harmony voices for a melody: each note a chord tone a third to a sixth from the voice it's placed
 * against, on the pitch classes the other tracks sound at that step that are in the song's `scale`
 * (`chords`, a bit per pitch class; passing notes off the scale left out; the scale itself where
 * fewer than two remain), the nearest to the voice's last note.
 */
function harmonize(melody: Note[], chords: Uint16Array, scale: number, count: number): Note[][] {
  const voices: Note[][] = [];
  for (const h of HARMONY.slice(0, count)) {
    const against = h.against < 0 ? melody : voices[h.against];
    let last = against[0].midi + 4 * h.side;
    voices.push(
      against.map((n) => {
        // the note a third to a sixth away, in `mask`, nearest the voice's last note
        const nearest = (mask: number) => {
          let pick: number | null = null;
          for (let d = 3; d <= 9; d++) {
            const p = n.midi + d * h.side;
            if (mask & (1 << (p % 12)) && (pick === null || Math.abs(p - last) < Math.abs(pick - last))) pick = p;
          }
          return pick;
        };
        const chord = (chords[n.start] ?? 0) & scale;
        const pick = (bits(chord) >= 2 ? nearest(chord) : null) ?? nearest(scale) ?? n.midi + 4 * h.side;
        last = pick;
        return { ...n, midi: pick };
      }),
    );
  }
  return voices;
}

/**
 * The tune a track's lyrics are sung to. Most karaoke files give the words a track of their own, the
 * melody; some put them on a busy one (a piano playing the tune in its chords), whose top line is
 * mostly accompaniment. With more than one and a half notes a syllable, the tune is the top note each
 * syllable starts on (within a sixteenth), held until the next syllable: on Bohemian Rhapsody's
 * karaoke file the piano's top line was 783 notes for 481 syllables, 397 of them held vowels. A
 * syllable the track has no note for takes the note another track (\`others\`) starts then, nearest
 * the tune's last pitch, else that pitch again: every syllable is sung (32 were "la" without).
 */
type RawNote = { ticks: number; durationTicks: number; midi: number };
function wordsLine(notes: RawNote[], ppq: number, pieces: Piece[], others: RawNote[] = []): Note[] {
  const top = toLine(notes, ppq, false);
  if (!pieces.length || top.length <= 1.5 * pieces.length) return top;
  const step = (ticks: number) => Math.round((ticks / ppq) * STEPS);
  const steps = (list: RawNote[]) => list.map((n) => ({ start: step(n.ticks), end: step(n.ticks + n.durationTicks), midi: n.midi }));
  const own = steps(notes), rest = steps(others);
  const line: Note[] = [];
  pieces.forEach((p, k) => {
    const next = pieces[k + 1]?.step ?? Infinity;
    const last = line[line.length - 1]?.midi;
    const mine = own.filter((n) => Math.abs(n.start - p.step) <= SIXTEENTH);
    const theirs = rest.filter((n) => Math.abs(n.start - p.step) <= SIXTEENTH && (last === undefined || Math.abs(n.midi - last) <= 12));
    const note = mine.length
      ? mine.reduce((a, b) => (b.midi > a.midi ? b : a))
      : theirs.length
        ? theirs.reduce((a, b) => (Math.abs(b.midi - (last ?? b.midi)) < Math.abs(a.midi - (last ?? a.midi)) ? b : a))
        : last !== undefined
          ? { start: p.step, end: Math.min(next, p.step + STEPS), midi: last }
          : null;
    if (!note || (line.length && line[line.length - 1].start >= note.start)) return;
    line.push({ start: note.start, end: Math.max(note.start + 1, Math.min(note.end, next)), midi: note.midi });
  });
  // one at a time
  line.forEach((n, i) => i + 1 < line.length && (n.end = Math.min(n.end, line[i + 1].start)));
  return line;
}

/**
 * a track's notes as one line: one note per grid step, each cut off where the next begins and held
 * over a gap of a sixteenth (MIDI files play notes a little short; a sung rest is a breath)
 */
function toLine(notes: { ticks: number; durationTicks: number; midi: number }[], ppq: number, low: boolean): Note[] {
  const step = (ticks: number) => Math.round((ticks / ppq) * STEPS);
  const byStart = new Map<number, Note>();
  for (const n of notes) {
    const start = step(n.ticks);
    const held = byStart.get(start);
    if (!held || (low ? n.midi < held.midi : n.midi > held.midi)) byStart.set(start, { start, end: Math.max(start + 1, step(n.ticks + n.durationTicks)), midi: n.midi });
  }
  const line = [...byStart.values()].sort((a, b) => a.start - b.start);
  line.forEach((n, i) => {
    const next = line[i + 1];
    if (next) n.end = next.start - n.end <= SIXTEENTH ? next.start : Math.min(n.end, next.start);
  });
  return line;
}

/** the file's lyrics, in order, as pieces on the grid (lyric events, else karaoke text events) */
function lyricPieces(bytes: Uint8Array, ppq: number): Piece[] {
  const lyrics: { ticks: number; text: string }[] = [];
  const texts: { ticks: number; text: string }[] = [];
  for (const track of parseMidi(bytes).tracks) {
    let ticks = 0;
    for (const e of track) {
      ticks += e.deltaTime;
      if (e.type === "lyrics") lyrics.push({ ticks, text: e.text });
      // a .kar file's lyrics are text events; "@" lines are its header, NULs pad track labels
      else if (e.type === "text" && ticks > 0 && !e.text.startsWith("@") && !e.text.includes("\u0000")) texts.push({ ticks, text: e.text });
    }
  }
  const events = (lyrics.length ? lyrics : texts).sort((a, b) => a.ticks - b.ticks);
  const pieces: Piece[] = [];
  let lineStart = true;
  for (const e of events) {
    const startsWord = /^[\s/\\]/.test(e.text);
    const startsLine = /^[/\\]/.test(e.text) || /^[\r\n]/.test(e.text);
    const text = e.text.replace(/[^A-Za-z']/g, "");
    const prev = pieces.at(-1);
    if ((startsWord || startsLine || !text) && prev) prev.endsWord = true;
    if (startsLine || /[\r\n]/.test(e.text)) lineStart = true;
    if (!text) continue;
    pieces.push({ step: Math.round((e.ticks / ppq) * STEPS), text, endsWord: /[\s.,!?;:"]$/.test(e.text), lineStart });
    lineStart = false;
  }
  return pieces;
}

/** how many pieces fall on a note of the line (within a sixteenth) */
function lyricMatches(notes: Note[], pieces: Piece[]): number {
  const starts = notes.map((n) => n.start);
  return pieces.filter((p) => starts.some((s) => Math.abs(s - p.step) <= SIXTEENTH)).length;
}

/** how many of the line's notes have a piece of the lyrics on them (within a sixteenth) */
function notesOnLyrics(notes: Note[], pieces: Piece[]): number {
  const steps = pieces.map((p) => p.step);
  return notes.filter((n) => steps.some((s) => Math.abs(s - n.start) <= SIXTEENTH)).length;
}

/**
 * The line's lyrics, one syllable per note: each piece goes to the next note at or after it; a
 * word is syllabified as a whole, as `render notes` will, and holds its last vowel over notes it
 * has no syllable for. A note with no word holds the previous vowel if it follows on, or sings
 * `scat`. With `lone` false (a backing line) a word is sung only with the word before or after it
 * in the lyrics: a chord that happens to start on a word goes on singing `scat`. Null when the
 * words can't be fitted to the notes.
 */
function fitLyrics(notes: Note[], pieces: Piece[], scat: string, syllables: (t: string) => number, lone = true): string | null {
  const at: (Piece | undefined)[] = [];
  /** which piece of the lyrics each note took */
  const pieceOf: number[] = [];
  let next = 0;
  pieces.forEach((p, k) => {
    while (next < notes.length && notes[next].start < p.step - SIXTEENTH) next++;
    if (next < notes.length && notes[next].start <= p.step + STEPS) {
      pieceOf[next] = k;
      at[next++] = p;
    }
  });
  // the words: each from a piece that starts one, through the pieces after it in the lyrics up to the
  // one that ends it; a word some of whose pieces fell on no note of this line isn't sung by it
  const words: { first: number; last: number; text: string; lineStart: boolean }[] = [];
  for (let i = 0; i < notes.length; i++) {
    const p = at[i];
    if (!p) continue;
    let last = i;
    const parts = [p.text];
    let whole = pieceOf[i] === 0 || pieces[pieceOf[i] - 1].endsWord;
    while (!at[last]?.endsWord) {
      let j = last + 1;
      while (j < notes.length && !at[j]) j++;
      if (j >= notes.length || pieceOf[j] !== pieceOf[last] + 1) {
        whole = false;
        break;
      }
      parts.push(at[j]!.text);
      last = j;
    }
    if (whole) words.push({ first: i, last, text: parts.join(""), lineStart: p.lineStart });
    i = last;
  }
  const follows = (a: { last: number } | undefined, b: { first: number } | undefined) => !!a && !!b && pieceOf[b.first] === pieceOf[a.last] + 1;
  const kept = lone ? words : words.filter((w, k) => follows(words[k - 1], w) || follows(w, words[k + 1]));
  // per note: a word on its first note (null on the notes its other syllables take), "-", or scat
  const sung: (string | null)[] = notes.map((n, i) => (i > 0 && notes[i - 1].end === n.start ? "-" : scat));
  const breaks = new Set<number>();
  for (const w of kept) {
    const notesInWord = w.last - w.first + 1;
    const n = syllables(w.text);
    if (w.lineStart) breaks.add(w.first);
    if (n < 1 || n > notesInWord) {
      for (let k = w.first; k <= w.last; k++) sung[k] = scat;
      continue;
    }
    sung[w.first] = w.text;
    for (let k = w.first + 1; k <= w.last; k++) sung[k] = k < w.first + n ? null : "-";
  }
  // a held vowel needs one before it: a line's first note sings
  sung.forEach((s, i) => s === "-" && (i === 0 || breaks.has(i)) && (sung[i] = scat));
  const lyrics = sung
    .map((s, i) => (breaks.has(i) && i > 0 ? "\n" : "") + (s ?? ""))
    .filter(Boolean)
    .join(" ")
    .replace(/ ?\n ?/g, "\n");
  return syllables(lyrics) === notes.length ? lyrics : null;
}

/**
 * The voice for a line, and the octaves it moves (0 unless `shifts` allow more): the first of
 * `bodies` that sings 80% of it where it is, else the voice and shift that reach the most notes
 */
function voiceFor(notes: Note[], bodies: Body[], shifts = [0, -12, 12, -24, 24]): { body: Body; shift: number } {
  const reach = (body: Body, shift: number) => notes.filter((n) => n.midi + shift >= RANGE[body][0] && n.midi + shift <= RANGE[body][1]).length;
  const asWritten = bodies.find((body) => reach(body, shifts[0]) >= 0.8 * notes.length);
  if (asWritten) return { body: asWritten, shift: shifts[0] };
  let best = { body: bodies[0], shift: shifts[0], reached: -1 };
  for (const shift of shifts) for (const body of bodies) if (reach(body, shift) > best.reached) best = { body, shift, reached: reach(body, shift) };
  return best;
}

/** a line from a voice track (a choir, a voice patch), not an instrument that plays the tune */
const isVoiceLine = (l: { vocal: boolean; family: string }) => l.vocal && l.family !== "synth lead";

/** a sung line's lyric lines: the notes each takes, its text as sung ("-" holds) and its words */
function lyricLines(lyrics: string, syllables: (t: string) => number): { first: number; count: number; sung: string; words: string }[] {
  const out = [];
  let first = 0;
  for (const sung of lyrics.split("\n")) {
    const count = sung.trim() ? syllables(sung) : 0;
    if (count) out.push({ first, count, sung, words: sung.replace(/(^|\s)-(?=\s|$)/g, " ").replace(/\s+/g, " ").trim() });
    first += count;
  }
  return out;
}

/**
 * Lyrics for a backing line that answers the lead: each phrase (notes a beat or more from the next)
 * that starts within two bars of a lead line's start sings that line's words if it has the notes for
 * them (up to three over, held); other phrases sing `scat`. Null unless two phrases answer.
 */
function answerLyrics(notes: Note[], lead: Note[], lines: ReturnType<typeof lyricLines>, barSteps: number, scat: string, syllables: (t: string) => number): string | null {
  const phrases: Note[][] = [];
  notes.forEach((n, i) => (i > 0 && n.start - notes[i - 1].end < STEPS ? phrases[phrases.length - 1].push(n) : phrases.push([n])));
  let answered = 0;
  const sung = phrases.map((p) => {
    const line = lines.filter((l) => lead[l.first].start <= p[0].start && p[0].start - lead[l.first].start <= 2 * barSteps).pop();
    const n = line ? syllables(line.words) : 0;
    if (!line || n < 1 || p.length < n || p.length > n + 3) return Array(p.length).fill(scat).join(" ");
    answered++;
    return [line.words, ...Array(p.length - n).fill("-")].join(" ");
  });
  const lyrics = sung.join("\n");
  return answered >= 2 && syllables(lyrics) === notes.length ? lyrics : null;
}

/**
 * Another file's lyrics on this file's melody: the other file's sung line (the one its lyrics fall
 * on) is aligned note for note with each of `lines` (in the key that matches best; either may have
 * notes the other hasn't at its ends), and each word goes to the note matched to the one it was sung
 * on. The best match is the line with the best alignment score (an arpeggio that has every note
 * pays for each one the melody hasn't). A word comes over whole or not at all (a word cut by a note
 * one melody has and the other hasn't would be sung as a fragment). Its pieces, on this file's
 * grid; none if fewer than eight words land.
 */
function borrowLyrics(donor: Uint8Array, lines: { notes: Note[] }[], seconds: number): { pieces: Piece[]; share: number } {
  donor = steadyTempo(donor, []);
  const midi = new Midi(donor);
  const pieces = lyricPieces(donor, midi.header.ppq);
  const played = midi.tracks.filter((t) => !t.instrument.percussion && t.notes.length >= 8);
  const tunes = played.map((t) => wordsLine(t.notes, midi.header.ppq, pieces, played.filter((o) => o !== t).flatMap((o) => o.notes)));
  if (!pieces.length || !tunes.length) return { pieces: [], share: 0 };
  const sung = tunes.reduce((a, b) => (lyricMatches(b, pieces) > lyricMatches(a, pieces) ? b : a));
  // the note of the sung line each piece is on (as fitLyrics gives them out), and each piece's word
  const pieceAt = new Map<number, number>();
  const wordOf: number[] = [];
  pieces.forEach((p, k) => (wordOf[k] = k > 0 && !pieces[k - 1].endsWord ? wordOf[k - 1] : k));
  let next = 0;
  pieces.forEach((p, k) => {
    while (next < sung.length && sung[next].start < p.step - SIXTEENTH) next++;
    if (next < sung.length && sung[next].start <= p.step + STEPS) pieceAt.set(next++, k);
  });
  const histogram = (notes: Note[]) => notes.reduce((h, n) => ((h[n.midi % 12] += n.end - n.start), h), Array(12).fill(0) as number[]);
  const theirs = histogram(sung);
  let best: Piece[] = [];
  let bestScore = -Infinity;
  /** the words of the best match that landed on the note they were sung on there */
  let sameNote = 0;
  for (const line of lines) {
    const mine = histogram(line.notes);
    const key = [...Array(12).keys()].reduce((a, k) => (theirs.reduce((s, w, pc) => s + w * mine[(pc + k) % 12], 0) > theirs.reduce((s, w, pc) => s + w * mine[(pc + a) % 12], 0) ? k : a), 0);
    const a = sung.map((n) => (n.midi + key) % 12), b = line.notes.map((n) => n.midi % 12);
    // alignment scores: a match 2, a mismatch -1, a gap -1; the other file's ends are free
    const D = Array.from({ length: a.length + 1 }, () => new Float32Array(b.length + 1));
    for (let j = 1; j <= b.length; j++) D[0][j] = -j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++) D[i][j] = Math.max(D[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 2 : -1), D[i - 1][j] - 1, D[i][j - 1] - 1);
    let i = 0;
    for (let k = 1; k <= a.length; k++) if (D[k][b.length] > D[i][b.length]) i = k;
    const score = D[i][b.length];
    const moved: { k: number; step: number; same: boolean }[] = [];
    for (let j = b.length; i > 0 && j > 0; ) {
      if (D[i][j] === D[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 2 : -1)) {
        const k = pieceAt.get(i - 1);
        if (k !== undefined) moved.push({ k, step: line.notes[j - 1].start, same: a[i - 1] === b[j - 1] });
        i--;
        j--;
      } else if (D[i][j] === D[i - 1][j] - 1) i--;
      else j--;
    }
    if (score > bestScore) {
      bestScore = score;
      moved.reverse();
      // whole words only: every piece of the word came over
      const came = new Set(moved.map((m) => m.k));
      const whole = moved.filter((m) => pieces.every((_, k) => wordOf[k] !== wordOf[m.k] || came.has(k)));
      sameNote = whole.filter((m) => m.same).length;
      best = whole.map((m, x) => ({
        ...pieces[m.k],
        step: m.step,
        // a word or line that ends where words were left out ends here
        endsWord: pieces[m.k].endsWord || whole[x + 1]?.k !== m.k + 1,
        lineStart: pieces[m.k].lineStart || (x > 0 && pieces.slice(whole[x - 1].k + 1, m.k + 1).some((p) => p.lineStart)),
      }));
    }
  }
  // the share of the words that landed on the same note as there, of those a clip this long would hold
  const share = sameNote / Math.max(1, pieces.length * Math.min(1, seconds / midi.duration));
  return { pieces: best.length >= 8 ? best : [], share };
}

/**
 * Lyric lines timed on a recording, fitted to a sung line that has no lyrics on its notes: each line
 * starts on the note nearest its time (`at(time)` gives the step a recording time falls on), a
 * phrase's first note (one a beat or more after the last) preferred by half a beat, and never before
 * the end of the line before; its syllables go a note each from there. A line with no note within two
 * beats of its time isn't this voice's (another sings it, as "Aah" between verses may be). Notes no
 * syllable reaches hold the last vowel if they follow on, else sing `scat`. The lyrics and each word
 * with the step it starts on; null when the words can't be fitted.
 */
function fitTimedLyrics(
  notes: Note[],
  lines: { time: number; text: string }[],
  at: (line: { time: number }) => number,
  scat: string,
  syllables: (t: string) => number,
): { lyrics: string; words: TimedWord[] } | null {
  const phraseStart = (i: number) => i === 0 || notes[i].start - notes[i - 1].end >= STEPS;
  const words: TimedWord[] = [];
  let next = 0;
  for (const line of lines) {
    const text = line.text.replace(/[^A-Za-z' ]/g, " ").replace(/\s+/g, " ").trim();
    const n = text ? syllables(text) : 0;
    if (!n) continue;
    const want = at(line);
    const cost = (i: number) => Math.abs(notes[i].start - want) - (phraseStart(i) ? STEPS / 2 : 0);
    let first: number | null = null;
    for (let i = next; i + n <= notes.length; i++) if (first === null || cost(i) < cost(first)) first = i;
    if (first === null) break;
    if (Math.abs(notes[first].start - want) > 2 * STEPS) continue;
    // its words a syllable a note from there
    let k = first;
    text.split(" ").forEach((word, w) => {
      words.push({ text: word, step: notes[Math.min(k, notes.length - 1)].start, lineStart: w === 0 });
      k += Math.max(1, syllables(word));
    });
    next = first + n;
  }
  const lyrics = fitWordsAt(notes, words, scat, syllables);
  return lyrics ? { lyrics, words } : null;
}

/**
 * Lyric lines timed on a recording, sung on notes taken line by line from the parts that play the
 * tune: a MIDI arrangement often has the melody on one part in the chorus and another in the verse.
 * Each line looks only at the notes in its own window (from half a beat before its time, `at(line)`,
 * to half a beat before the next line's), so a line no part plays can't push the ones after it out of
 * place. In each source's window the longest notes split when it has too few (up to twice as many);
 * the line takes the source that fits best: enough notes, the fewest spare, starting nearest its
 * time, the first source (the singer) and voices before instruments. A syllable a note from there;
 * the notes running straight on from the last syllable held (a beat at most). What each source has
 * left is its own playing (`rest`); the singer's notes in a window another source took are dropped
 * (they'd overlap). Lines no source can sing come back as `unsung`.
 */
function fitTimedTune(sources: { notes: Note[]; voice: boolean }[], lines: { time: number; text: string }[], at: (line: { time: number }) => number, syllables: (t: string) => number) {
  /** each sung note: its word (on a word's first syllable), null (its other syllables) or "-" (held) */
  const entries: SungNote[] = [];
  const unsung: { time: number; text: string; step: number }[] = [];
  const used = sources.map(() => new Set<Note>());
  const spare: Note[] = [];
  const timed = lines.map((line) => ({ ...line, step: at(line), words: line.text.replace(/[^A-Za-z' ]/g, " ").replace(/\s+/g, " ").trim() })).filter((l) => l.words && syllables(l.words) > 0);
  timed.forEach((line, i) => {
    const end = i + 1 < timed.length ? timed[i + 1].step : Infinity;
    // a word with no syllable for the voice to sing (a hum written without a vowel) takes no note
    const words = line.words
      .split(" ")
      .map((w) => ({ w, n: syllables(w) }))
      .filter((w) => w.n > 0);
    if (!words.length) return;
    const need = words.reduce((sum, w) => sum + w.n, 0);
    const inWindow = (n: Note) => n.start >= line.step - STEPS / 2 && n.start < end - STEPS / 2;
    const options = sources.map((source, s) => {
      const win = source.notes.filter(inWindow).map((n) => ({ ...n }));
      // too few notes: the longest (an eighth or more) split in two, up to twice as many as there were
      const most = 2 * win.length;
      while (win.length > 0 && win.length < need && win.length < most) {
        const longest = win.reduce((x, y) => (y.end - y.start > x.end - x.start ? y : x));
        if (longest.end - longest.start < 2 * SIXTEENTH) break;
        const mid = longest.start + Math.round((longest.end - longest.start) / 2);
        win.splice(win.indexOf(longest) + 1, 0, { start: mid, end: longest.end, midi: longest.midi });
        longest.end = mid;
      }
      const cost = win.length < need ? Infinity : (win.length - need) / 4 + Math.abs(win[0].start - line.step) / STEPS + (s === 0 ? 0 : 1) + (source.voice ? 0 : 2);
      return { s, win, cost };
    });
    const best = options.reduce((x, y) => (y.cost < x.cost ? y : x));
    if (best.cost === Infinity) {
      unsung.push(line);
      return;
    }
    for (const n of sources[best.s].notes) if (inWindow(n)) used[best.s].add(n);
    // the singer's own notes under another source's line would overlap it: dropped
    if (best.s !== 0) for (const n of sources[0].notes) if (inWindow(n)) used[0].add(n);
    const win = best.win;
    let k = 0;
    for (const { w, n } of words) {
      win.slice(k, k + n).forEach((note, j) => entries.push({ note, token: j === 0 ? w : null, lineStart: k === 0 && j === 0 }));
      k += n;
    }
    const lastWord = win[k - 1].end;
    while (k < win.length && win[k].start - win[k - 1].end <= 1 && win[k].end - lastWord <= STEPS) entries.push({ note: win[k++], token: "-", lineStart: false });
    // the singer's spare notes in its own window are its own (a voice's "oh", an instrument's fill)
    if (best.s === 0) for (const n of win.slice(k)) spare.push(n);
  });
  const rest = sources.map((source, s) => (s === 0 ? [...spare, ...source.notes.filter((n) => !used[0].has(n))] : source.notes.filter((n) => !used[s].has(n))).sort((x, y) => x.start - y.start));
  return { entries, rest, unsung };
}

/** a note of a sung line: the word it starts (or null for a word's later syllables, "-" for a held vowel) */
type SungNote = { note: Note; token: string | null; lineStart: boolean };

/** a sung line's lyrics, in note order: its tokens, a new lyric line where one starts */
function lyricsOf(entries: SungNote[]): string {
  return entries
    .map((e, i) => (e.lineStart && i > 0 ? "\n" : "") + (e.token ?? ""))
    .filter(Boolean)
    .join(" ")
    .replace(/ ?\n ?/g, "\n");
}

/** a word of a song's lyrics, the step it starts on, and whether it starts a lyric line */
export type TimedWord = { text: string; step: number; lineStart: boolean };

/**
 * Words with the times they start, sung by a line: each on the note nearest its step (within a beat;
 * a word with no note that near isn't this voice's), its syllables on the notes after; notes between
 * words hold the last vowel if they follow on, else sing `scat`. So voices that sing one text in
 * different rhythms start each word together. Null when the words can't be fitted.
 */
export function fitWordsAt(notes: Note[], words: TimedWord[], scat: string, syllables: (t: string) => number): string | null {
  const sung: (string | null)[] = notes.map(() => "");
  const breaks = new Set<number>();
  let next = 0;
  for (const w of words) {
    const n = Math.max(1, syllables(w.text));
    let at: number | null = null;
    for (let i = next; i + n <= notes.length; i++) if (at === null || Math.abs(notes[i].start - w.step) < Math.abs(notes[at].start - w.step)) at = i;
    if (at === null || Math.abs(notes[at].start - w.step) > STEPS) continue;
    if (w.lineStart) breaks.add(at);
    sung[at] = w.text;
    for (let k = at + 1; k < at + n; k++) sung[k] = null;
    next = at + n;
  }
  if (!breaks.size) return null;
  sung.forEach((s, i) => s === "" && (sung[i] = i > 0 && !breaks.has(i) && notes[i - 1].end === notes[i].start && sung[i - 1] !== scat ? "-" : scat));
  const lyrics = sung
    .map((s, i) => (breaks.has(i) && i > 0 ? "\n" : "") + (s ?? ""))
    .filter(Boolean)
    .join(" ")
    .replace(/ ?\n ?/g, "\n");
  return syllables(lyrics) === notes.length ? lyrics : null;
}

/**
 * The lead as a recording sings it: each word at its time there, its syllables split where the pitch
 * moves (more than 0.7 of a semitone over 35 ms) or the voice stops, nearest an even split of the
 * word, else evenly; the last syllable held while the voice goes on near its pitch, up to the next
 * word. Within a syllable, each run of 100 ms or more on another semitone (of the pitch smoothed
 * over five frames) is a note of its own, the vowel held onto it, as a melisma: the bends are sung.
 * A syllable an octave (or two) from the median of the eight before it, give or take 2 semitones, is
 * taken as the pitch tracker's octave error and moved back by those octaves. A leap of a fifth or a
 * sixth into a chorus is the tune and stays. `stepAt` turns recording seconds into this file's
 * steps. The notes (one at a time) and lyrics, a new lyric line where the words reach a new line.
 */
export function leadFromRecording(
  a: Pick<Alignment, "words" | "f0">,
  stepAt: (t: number) => number,
  syllables: (t: string) => number,
): { notes: Note[]; lyrics: string; words: TimedWord[] } {
  const { hop, midi } = a.f0;
  const frame = (t: number) => Math.max(0, Math.min(midi.length - 1, Math.round(t / hop)));
  const at = (t: number) => midi[frame(t)];
  // the pitch smoothed over five frames (a median: a lone wrong frame doesn't count)
  const smooth = (t: number) => {
    const v: number[] = [];
    for (let i = frame(t) - 2; i <= frame(t) + 2; i++) if (midi[i] !== null && midi[i] !== undefined) v.push(midi[i]!);
    return v.length >= 3 ? v.sort((x, y) => x - y)[v.length >> 1] : null;
  };
  const median = (t0: number, t1: number) => {
    const v: number[] = [];
    for (let i = frame(t0); i <= frame(t1); i++) if (midi[i] !== null) v.push(midi[i]!);
    return v.length ? v.sort((x, y) => x - y)[v.length >> 1] : null;
  };
  const words = a.words.filter((w) => syllables(w.text) > 0).sort((x, y) => x.start - y.start);
  const entries: SungNote[] = [];
  const recent: number[] = [];
  let lastLine = -1;
  /** a pitch an octave or more from the recent ones (within 2 semitones of whole octaves) moved back */
  const inOctave = (p: number) => {
    if (recent.length < 3) return p;
    const m = [...recent].sort((x, y) => x - y)[recent.length >> 1];
    const octaves = Math.round((p - m) / 12);
    const octaveError = Math.abs(p - m) > 9 && Math.abs(p - m - 12 * octaves) <= 2;
    return octaveError ? p - 12 * octaves : p;
  };
  words.forEach((w, i) => {
    const n = syllables(w.text);
    const next = words[i + 1]?.start ?? w.end + 1;
    const s = w.start, e = Math.max(w.end, s + 0.06 * n);
    // where the pitch moves or the voice stops, within the word
    const cuts: number[] = [];
    for (let t = s + 0.05; t < e - 0.05; t += hop) {
      const p = at(t - 0.035), q = at(t);
      if ((p === null) !== (q === null) || (p !== null && q !== null && Math.abs(p - q) > 0.7)) cuts.push(t);
    }
    const bounds = [s];
    for (let k = 1; k < n; k++) {
      const even = s + ((e - s) * k) / n;
      const near = cuts.filter((c) => c > bounds[bounds.length - 1] + 0.04 && Math.abs(c - even) < (0.4 * (e - s)) / n).sort((x, y) => Math.abs(x - even) - Math.abs(y - even))[0];
      bounds.push(near ?? even);
    }
    bounds.push(e);
    const startsLine = w.line > lastLine;
    lastLine = Math.max(lastLine, w.line);
    for (let k = 0; k < n; k++) {
      let end = bounds[k + 1];
      const whole = median(bounds[k], end) ?? recent[recent.length - 1] ?? median(s - 0.3, e + 0.3);
      if (whole === null) return;
      const p = inOctave(whole);
      // the word's last syllable held while the voice carries on near its pitch
      if (k === n - 1) while (end + hop < next && at(end) !== null && Math.abs(inOctave(at(end)!) - p) < 1) end += hop;
      // the syllable's runs on one semitone (100 ms or more; shorter ones join the run before)
      const runs: { t: number; m: number }[] = [];
      for (let t = bounds[k]; t < end; t += hop) {
        const q = smooth(t);
        const m = q === null ? (runs[runs.length - 1]?.m ?? Math.round(p)) : Math.round(inOctave(q));
        if (!runs.length || runs[runs.length - 1].m !== m) runs.push({ t, m });
      }
      const kept = runs.filter((r, j) => j === 0 || (runs[j + 1]?.t ?? end) - r.t >= 0.1);
      if (!kept.length) kept.push({ t: bounds[k], m: Math.round(p) });
      kept[0].m = Math.round(p);
      kept.forEach((r, j) => {
        const until = kept[j + 1]?.t ?? end;
        entries.push({ note: { start: Math.round(stepAt(r.t)), end: Math.round(stepAt(until)), midi: r.m }, token: j > 0 ? "-" : k === 0 ? w.text : null, lineStart: j === 0 && k === 0 && startsLine });
      });
      recent.push(p);
      if (recent.length > 8) recent.shift();
    }
  });
  // one note at a time, each at least a step long, in order; a held note that lands on the same step
  // as the one before it is dropped (it has no length to sing)
  entries.sort((x, y) => x.note.start - y.note.start);
  const out: SungNote[] = [];
  for (const e of entries) {
    const prev = out[out.length - 1];
    if (prev && e.note.start <= prev.note.start) {
      if (e.token === "-") continue;
      e.note.start = prev.note.start + 1;
    }
    e.note.end = Math.max(e.note.start + 1, e.note.end);
    if (prev && prev.note.end > e.note.start) prev.note.end = e.note.start;
    out.push(e);
  }
  const kept = out.filter((e) => e.note.start >= 0);
  while (kept.length && kept[0].token === "-") kept.shift();
  if (kept.length && kept[0].token === null) kept[0].token = "ah";
  const timedWords = kept.filter((e) => e.token && e.token !== "-").map((e) => ({ text: e.token!, step: e.note.start, lineStart: e.lineStart }));
  return { notes: kept.map((e) => e.note), lyrics: lyricsOf(kept), words: timedWords };
}

/** a line as the song file writes it: "G3:1 r:.5 | …", bar lines and a new line every four bars */
export function notesText(notes: Note[], barSteps: number): string {
  const out: string[] = [];
  const beats = (steps: number) => String(steps / STEPS).replace(/^0\./, ".");
  let at = 0, marked = 0;
  const bar = (step: number) => {
    if (step === marked || step % barSteps) return;
    marked = step;
    out.push(step % (4 * barSteps) ? "|" : "|\n");
  };
  const rest = (until: number) => {
    while (at < until) {
      const stop = Math.min(until, (Math.floor(at / barSteps) + 1) * barSteps);
      bar(at);
      out.push("r:" + beats(stop - at));
      at = stop;
    }
  };
  for (const n of notes) {
    rest(n.start);
    bar(at);
    out.push(NAMES[n.midi % 12] + (Math.floor(n.midi / 12) - 1) + ":" + beats(n.end - n.start));
    at = n.end;
  }
  return out.join(" ").replace(/\n /g, "\n");
}

/** a drum track's notes as a beat: one sound per sixteenth, from beat `from` to beat `to` */
function beatText(notes: { ticks: number; midi: number }[], ppq: number, from: number, to: number, barBeats: number): string {
  const rank = (s: string) => (s === OTHER_DRUM ? DRUMS.length : DRUMS.findIndex((d) => d[1] === s));
  const barSteps = Math.round(barBeats * BEAT_STEPS);
  const steps: string[] = Array(Math.round((to - from) * BEAT_STEPS)).fill(".");
  for (const n of notes) {
    const s = Math.round((n.ticks / ppq - from) * BEAT_STEPS);
    if (s < 0 || s >= steps.length) continue;
    const sound = DRUMS.find((d) => d[0].includes(n.midi))?.[1] ?? OTHER_DRUM;
    if (steps[s] === "." || rank(sound) < rank(steps[s])) steps[s] = sound;
  }
  const bars: string[] = [];
  for (let b = 0; b < steps.length; b += barSteps) {
    const groups = [];
    for (let g = b; g < Math.min(b + barSteps, steps.length); g += BEAT_STEPS) groups.push(steps.slice(g, g + BEAT_STEPS).join(" "));
    bars.push(groups.join("  "));
  }
  return bars.map((b, i) => b + (i % 4 === 3 ? " |\n" : " | ")).join("").replace(/[ |\n]+$/, "");
}

/**
 * A file that changes tempo (a ballad that turns into rock, or a sequence played to the record's
 * rubato) made into one of a single tempo, every event at the same moment in seconds: the song is
 * sung at one tempo, and its notes would otherwise fall where the beats do at the first tempo (a
 * 144 BPM section at 72 came out twice as long). The grid is the fastest tempo that holds for a
 * tenth of the song, so a quick section keeps its 32nds. A file of one tempo comes back as it is.
 */
export function steadyTempo(bytes: Uint8Array, warnings: string[]): Uint8Array {
  const midi = new Midi(bytes);
  const tempos = midi.header.tempos;
  if (new Set(tempos.map((t) => Math.round(t.bpm))).size <= 1) return bytes;
  // how long each tempo (to the nearest BPM) holds, in seconds
  const held = new Map<number, number>();
  tempos.forEach((t, i) => {
    const until = i + 1 < tempos.length ? midi.header.ticksToSeconds(tempos[i + 1].ticks) : midi.duration;
    held.set(Math.round(t.bpm), (held.get(Math.round(t.bpm)) ?? 0) + Math.max(0, until - midi.header.ticksToSeconds(t.ticks)));
  });
  const grid = Math.max(...[...held].filter(([, s]) => s >= 0.1 * midi.duration).map(([bpm]) => bpm), Math.round(tempos[0].bpm));
  const ppq = midi.header.ppq;
  const data = parseMidi(bytes);
  data.tracks = data.tracks.map((track, k) => {
    let ticks = 0;
    const timed = track
      .map((e) => ({ e, at: Math.round(midi.header.ticksToSeconds((ticks += e.deltaTime)) * (grid / 60) * ppq) }))
      .filter(({ e }) => e.type !== "setTempo");
    // the one tempo, at the start of the first track
    if (k === 0) timed.unshift({ e: { deltaTime: 0, meta: true, type: "setTempo", microsecondsPerBeat: Math.round(60e6 / grid) }, at: 0 });
    let last = 0;
    return timed.map(({ e, at }) => {
      const moved = { ...e, deltaTime: at - last };
      last = at;
      return moved;
    });
  });
  const lo = Math.round(Math.min(...tempos.map((t) => t.bpm))), hi = Math.round(Math.max(...tempos.map((t) => t.bpm)));
  warnings.push("The file changes tempo (" + tempos.length + " times, " + lo + " to " + hi + " BPM): each note keeps its time, on a " + grid + " BPM grid.");
  return new Uint8Array(writeMidi(data));
}


export function midiToSong(bytes: Uint8Array, o: MidiImport): { song: BandSong; warnings: string[]; borrowed?: number } {
  const warnings: string[] = [];
  bytes = steadyTempo(bytes, warnings);
  const midi = new Midi(bytes);
  const ppq = midi.header.ppq;
  const bpm = Math.round((midi.header.tempos[0]?.bpm ?? 120) * 100) / 100;
  const [num, den] = midi.header.timeSignatures[0]?.timeSignature ?? [4, 4];
  const barBeats = (num * 4) / den;
  const barSteps = Math.max(1, Math.round(barBeats * STEPS));

  // a sequencer's placeholder name ("Track 11") says nothing: the instrument names the part instead
  for (const t of midi.tracks) if (/^\s*track\s*\d+\s*$/i.test(t.name)) t.name = "";
  // a track with notes and no name takes the name of the empty track before it (some files name a part
  // on a track of its own)
  midi.tracks.forEach((t, i) => {
    const before = midi.tracks[i - 1];
    if (!t.name.trim() && t.notes.length && before && !before.notes.length && before.name.trim()) t.name = before.name.trim();
  });
  const tracks = midi.tracks.filter((t) => t.notes.length > 0);
  if (!tracks.length) throw new Error("the MIDI file has no notes");
  // from the bar of the first note (or of the chosen start), for the chosen length
  const stepOf = (ticks: number) => Math.round((ticks / ppq) * STEPS);
  const first = Math.min(...tracks.map((t) => stepOf(t.notes[0].ticks)));
  const skip = Math.floor(((o.start ?? 0) * bpm * STEPS) / 60 / barSteps) * barSteps;
  const from = Math.floor(first / barSteps) * barSteps + skip;
  const last = Math.max(...tracks.flatMap((t) => t.notes.map((n) => stepOf(n.ticks + n.durationTicks))));
  const to = o.length ? Math.min(last, from + Math.round((o.length * bpm * STEPS) / 60)) : last;
  if (to <= from) throw new Error("the song is shorter than that start");
  const crop = (notes: Note[]) =>
    notes.filter((n) => n.start >= from && n.start < to).map((n) => ({ start: n.start - from, end: Math.min(n.end, to) - from, midi: n.midi }));

  const lines: Line[] = [];
  const seen = new Set<string>();
  const drums: string[] = [];
  // every drum track's hits, one beat for them all (a kit split across tracks: kick, snare, castanets)
  const drumNotes: { ticks: number; midi: number }[] = [];
  // the pitch classes sounding at each step, per track (for harmonies), and the song's scale
  const masks = new Map<number, Uint16Array>();
  const weight = Array(12).fill(0);
  tracks.forEach((t, track) => {
    if (t.instrument.percussion) return;
    const mask = new Uint16Array(to - from);
    for (const n of t.notes) {
      const start = Math.max(stepOf(n.ticks), from), end = Math.min(stepOf(n.ticks + n.durationTicks), to);
      for (let s = start; s < end; s++) mask[s - from] |= 1 << n.midi % 12;
      weight[n.midi % 12] += Math.max(0, end - start);
    }
    masks.set(track, mask);
  });
  const scale = [...weight.keys()].sort((a, b) => weight[b] - weight[a]).slice(0, 7).reduce((m, pc) => m | (1 << pc), 0);
  // a synth lead stands in for the singer only in a file with no voice track: beside one it's a keyboard
  // a track the user named a voice or an instrument is that; else it's a voice by its name and sound
  const roleOf = (track: number) => o.roles?.[track]?.role;
  const voiceTrack = (t: (typeof tracks)[number], track: number) => (roleOf(track) ? roleOf(track) === "lead" || roleOf(track) === "backing" : isVoice(t));
  const hasVoiceTrack = tracks.some((t, track) => !t.instrument.percussion && t.notes.length >= 8 && voiceTrack(t, track));
  tracks.forEach((t, track) => {
    if (t.instrument.percussion) {
      drumNotes.push(...t.notes);
      return;
    }
    if (roleOf(track) === "off") return;
    const family = t.instrument.family;
    const low = family === "bass";
    // a notation program's default track name ("Staff-3", "Track 2") says nothing: the instrument's does
    const generic = /^(staff|track|untitled|instrument|part|music)?[\s_-]*\d*$/i.test(t.name.trim());
    const named = roleOf(track) === "lead" ? "Lead vocal" : roleOf(track) === "backing" ? "Backing vocal" : generic ? t.instrument.name : t.name.trim();
    const name = named.replace(/^./, (c) => c.toUpperCase());
    const vocal = voiceTrack(t, track) || (family === "synth lead" && !hasVoiceTrack && !roleOf(track));
    const octave = 12 * (o.roles?.[track]?.octave ?? 0);
    // a voice track that sings chords a quarter of the time is two voices: its top and bottom notes
    const starts = new Map<number, number>();
    for (const n of t.notes) starts.set(stepOf(n.ticks), (starts.get(stepOf(n.ticks)) ?? 0) + 1);
    const chords = [...starts.values()].filter((c) => c > 1).length / starts.size;
    const voices = voiceTrack(t, track) && chords >= 0.25 ? [{ suffix: " (high)", bottom: false }, { suffix: " (low)", bottom: true }] : [{ suffix: "", bottom: low }];
    for (const v of voices) {
      const notes = crop(toLine(t.notes, ppq, v.bottom)).map((n) => ({ ...n, midi: n.midi + octave }));
      const key = notes.map((n) => n.start + ":" + n.midi).join(",");
      if (notes.length < 8 || seen.has(key)) continue;
      seen.add(key);
      lines.push({ name: name + v.suffix, family, notes, low, vocal, track });
    }
  });
  const beat = beatText(drumNotes, ppq, from / STEPS, to / STEPS, barBeats);
  if (/[^.\s|]/.test(beat)) drums.push(beat);
  // the track the user named the singer, if they did: it takes the words, however well others fit them
  const namedLead = lines.find((l) => roleOf(l.track) === "lead");

  // the lyrics go to the line most of them fall on: the file's own, else borrowed from another file of the song
  let pieces = lyricPieces(bytes, ppq).map((p) => ({ ...p, step: p.step - from })).filter((p) => p.step >= 0 && p.step < to - from);
  let borrowed: number | undefined;
  if (!pieces.length && o.lyricsFrom) {
    const lent = borrowLyrics(o.lyricsFrom, lines.filter((l) => !l.low), ((to - from) / STEPS) * (60 / bpm));
    pieces = lent.pieces;
    borrowed = lent.share;
    if (!pieces.length) warnings.push("The other file's melody didn't match this one's, so its lyrics couldn't be borrowed.");
  }
  if (pieces.length) {
    let singer = namedLead ?? lines.reduce<Line | null>((best, l) => (!best || lyricMatches(l.notes, pieces) > lyricMatches(best.notes, pieces) ? l : best), null);
    // the words on a busy instrument (a piano with the tune in its chords): the lead sings the notes
    // they start on, a part of its own, and the instrument keeps playing
    if (singer && singer.track >= 0 && !isVoiceLine(singer)) {
      const others = tracks.filter((t, i) => i !== singer!.track && !t.instrument.percussion).flatMap((t) => t.notes);
      const tune = crop(wordsLine(tracks[singer.track].notes, ppq, pieces.map((p) => ({ ...p, step: p.step + from })), others));
      if (tune.length < singer.notes.length && tune.length >= 8) {
        singer = { name: "Lead vocal", family: "ensemble", notes: tune, low: false, vocal: true, track: -1 };
        lines.push(singer);
      }
    }
    if (singer && (singer === namedLead || lyricMatches(singer.notes, pieces) >= pieces.length / 2)) {
      const lyrics = fitLyrics(singer.notes, pieces, "la", o.syllables);
      if (lyrics) {
        singer.lyrics = lyrics;
        singer.name = "Lead vocal";
      } else warnings.push("The lyrics didn't fit the melody's notes; " + singer.name + " sings \"la\" instead.");
    } else warnings.push("The lyrics don't line up with any track's notes, so no part sings them.");
    // a voice line doubling the lead (the same note, or an octave from it, at the same time) is heard
    // as the lead: it keeps only the notes where it parts from it, and goes if fewer than eight are left
    if (singer?.lyrics) {
      const leadAt = new Map(singer.notes.map((n) => [n.start, n.midi % 12]));
      for (const l of [...lines]) {
        if (l === singer || l.low || !l.vocal) continue;
        const own = l.notes.filter((n) => ![n.start - 1, n.start, n.start + 1].some((s) => leadAt.get(s) === n.midi % 12));
        if (own.length < 8) lines.splice(lines.indexOf(l), 1);
        else if (own.length < l.notes.length) {
          l.notes = own;
          // it was singing the words with the lead: where it parts from it, it still is
          l.doubled = true;
        }
      }
    }
    // other tunes whose notes fall on the words sing them where they sing: a voice-like track (a second
    // vocal, a choir) with 70% of its notes on them; another (a guitar strumming on the beat) only at 90%
    let backing = 1;
    for (const l of lines) {
      if (!singer?.lyrics || l === singer || l.low || (!l.doubled && notesOnLyrics(l.notes, pieces) < (l.vocal ? 0.7 : 0.9) * l.notes.length)) continue;
      const lyrics = fitLyrics(l.notes, pieces, "ah", o.syllables, false);
      if (!lyrics) continue;
      l.lyrics = lyrics;
      l.vocal = true;
      l.name = "Vocal " + ++backing;
    }
    // voice tracks that answer the lead sing the words of the lines they answer
    if (singer?.lyrics) {
      const leadLines = lyricLines(singer.lyrics, o.syllables);
      for (const l of lines) {
        if (l === singer || l.lyrics || l.low || !isVoiceLine(l)) continue;
        const lyrics = answerLyrics(l.notes, singer.notes, leadLines, barSteps, "ah", o.syllables);
        if (lyrics) l.lyrics = lyrics;
      }
    }
  }

  // a recording measured: the lead sings as it does there, and the parts that only stood in for the
  // voice (the tune doubled on a synth voice or a sax) give up the notes it now sings
  if (o.sung && !lines.some((l) => l.lyrics)) {
    const w = o.sung.warp;
    const lead = leadFromRecording(o.sung, (t) => ((t - w.offset) / w.scale) * (bpm / 60) * STEPS - from, o.syllables);
    if (lead.notes.length >= 8) {
      const sung = lead.notes.map((n) => ({ start: n.start, pc: n.midi % 12 }));
      for (const l of [...lines]) {
        if (l.low) continue;
        const stands = l.notes.filter((n) => sung.some((x) => x.pc === n.midi % 12 && Math.abs(x.start - n.start) <= 2 * SIXTEENTH));
        if (stands.length < 0.4 * l.notes.length) continue;
        // a voice track that mostly doubles the tune was the arranger's stand-in for the singer: it goes;
        // an instrument keeps its own playing and gives up the doubled notes
        l.notes = isVoiceLine(l) ? [] : l.notes.filter((n) => !stands.includes(n));
        if (l.notes.length < 8) lines.splice(lines.indexOf(l), 1);
      }
      lines.unshift({ name: "Lead vocal", family: "ensemble", notes: lead.notes, low: false, vocal: true, lyrics: lead.lyrics, recorded: true, track: -1 });
    } else warnings.push("The recording's vocal couldn't be measured, so the lyrics are fitted to the MIDI file's tune instead.");
  }

  // a file with no lyrics of its own or borrowed: timed lines from a recording, sung by the line they
  // fit best (a voice track's; failing those, the instrument playing the tune, as many files have it)
  // and the voices moving with it (the same rhythm: a vocal trio sings the words together)
  if (!lines.some((l) => l.lyrics) && o.timedLyrics?.lines.length) {
    const voices = lines.filter((l) => isVoiceLine(l) && !l.low);
    const candidates = namedLead ? [namedLead] : voices.length ? voices : lines.filter((l) => !l.low);
    const phraseStarts = (l: Line) => l.notes.filter((n, i) => i === 0 || n.start - l.notes[i - 1].end >= STEPS).map((n) => n.start);
    // where the recording's seconds fall in this file: stretched (an arrangement's tempo is seldom the
    // record's: from 0.8 to 1.25 times) and moved (its intro is seldom as long: within 12 s), as puts
    // the most lyric lines within half a beat of the start of one of a candidate's phrases; among
    // equals, the stretch nearest the two lengths' ratio and the smallest move
    type Warp = { scale: number; offset: number };
    const ratio = midi.duration / o.timedLyrics.duration;
    const stepAt = (time: number, w: Warp) => (time * w.scale + w.offset) * (bpm / 60) * STEPS - from;
    const landedOn = (starts: number[], w: Warp) => o.timedLyrics!.lines.filter((line) => starts.some((s) => Math.abs(s - stepAt(line.time, w)) <= STEPS / 2)).length;
    const bestWarp = (starts: number[]) => {
      let best: Warp = { scale: ratio, offset: 0 };
      let most = landedOn(starts, best);
      const nearer = (a: Warp, b: Warp) => Math.abs(a.scale - ratio) + Math.abs(a.offset) / 60 < Math.abs(b.scale - ratio) + Math.abs(b.offset) / 60;
      for (let scale = 0.8; scale <= 1.25; scale += 0.005)
        for (let k = -120; k <= 120; k++) {
          const tried = { scale, offset: k * 0.1 };
          const n = landedOn(starts, tried);
          if (n > most || (n === most && nearer(tried, best))) [best, most] = [tried, n];
        }
      return best;
    };
    // the singer: the candidate whose phrases and the lyric lines start together most, as a share of
    // both (a part with a phrase on every beat, as chord stabs have, is no singer for landing many)
    const fits = candidates.map((l) => {
      const starts = phraseStarts(l);
      const warp = bestWarp(starts);
      return { l, warp, score: (2 * landedOn(starts, warp)) / (starts.length + o.timedLyrics!.lines.length) };
    });
    const best = fits.sort((a, b) => b.score - a.score || b.l.notes.length - a.l.notes.length)[0];
    const singer = best?.l;
    const at = (line: { time: number }) => stepAt(line.time, best.warp);
    if (singer) {
      // lines the tune has no notes for (backing calls) go to a backing voice, an eighth note a syllable
      // at their time, on the chord tone nearest the tune's middle
      const singUnsung = (unsung: { text: string; step: number }[], sung: Note[]) => {
        if (!unsung.length) return;
        const middle = [...sung].sort((x, y) => x.midi - y.midi)[sung.length >> 1].midi;
        const backing: Note[] = [];
        const said: string[] = [];
        for (const line of unsung) {
          const words = line.text.replace(/[^A-Za-z' ]/g, " ").replace(/\s+/g, " ").trim();
          let step = Math.max(Math.round(line.step / (STEPS / 2)) * (STEPS / 2), backing.length ? backing[backing.length - 1].end : 0);
          const chord = [...masks].filter(([t]) => t !== singer.track).reduce((m, [, mask]) => m | (mask[Math.max(0, step)] ?? 0), 0) & scale;
          const near = [...Array(13).keys()].map((d) => middle + (d % 2 ? -1 : 1) * Math.ceil(d / 2)).find((p) => chord & (1 << ((p % 12) + 12) % 12)) ?? middle;
          for (let k = 0; k < o.syllables(words); k++, step += STEPS / 2) backing.push({ start: step, end: step + STEPS / 2, midi: near });
          said.push(words);
        }
        // made here, of no track of the file's (-1): what a track is said to be doesn't change it
        lines.push({ name: "Backing vocal", family: "ensemble", notes: backing, low: false, vocal: true, lyrics: said.join("\n"), track: -1 });
        warnings.push(unsung.length + " lyric line(s) aren't in the tune's part, so a backing voice sings them at their time, an eighth note a syllable.");
      };
      const failed = "The lyrics found online couldn't be fitted to the melody, so the voices sing without words.";
      const starts = singer.notes.map((n) => n.start);
      const onSinger = (l: Line) => l.notes.filter((n) => starts.some((s) => Math.abs(s - n.start) <= SIXTEENTH)).length;
      const together = isVoiceLine(singer) ? lines.filter((l) => l === singer || (isVoiceLine(l) && !l.low && onSinger(l) >= 0.7 * l.notes.length)) : [singer];
      // the voices with the singer start each word when it does
      const singAlong = (words: TimedWord[]) => {
        for (const l of together) {
          if (l === singer) continue;
          const lyrics = fitWordsAt(l.notes, words, "oh", o.syllables);
          if (!lyrics) continue;
          l.lyrics = lyrics;
          l.vocal = true;
        }
        for (const l of together) l.together = l.lyrics !== undefined && together.filter((x) => x.lyrics).length > 1;
      };
      // a voice track whose rhythm is a syllable a note: the words' times from the voice nearest that
      // (the fewest notes of those that place the most lines), every voice with it starting each word then
      const fits = isVoiceLine(singer) ? together.map((l) => ({ l, fit: fitTimedLyrics(l.notes, o.timedLyrics!.lines, at, "ah", o.syllables) })) : [];
      const placed = (f: (typeof fits)[number]) => f.fit?.words.filter((w) => w.lineStart).length ?? 0;
      const guide = fits.filter((f) => f.fit).sort((a, b) => placed(b) - placed(a) || a.l.notes.length - b.l.notes.length)[0]?.fit;
      if (guide) {
        singer.lyrics = fitWordsAt(singer.notes, guide.words, "ah", o.syllables) ?? undefined;
        singAlong(guide.words);
      } else {
        // otherwise each line on the notes in its own window (an instrument playing the tune, or a sung
        // part simpler than the words): its extra notes are an instrument's fills, or for a voice, sung "oh"
        // the singer first, then the other parts that could carry the tune: in its register (the middle
        // within an octave of the singer's: a riff two octaves down isn't the tune), voices first
        const middleOf = (l: Line) => [...l.notes].sort((x, y) => x.midi - y.midi)[l.notes.length >> 1].midi;
        const others = lines
          .filter((l) => l !== singer && !l.low && !together.includes(l) && Math.abs(middleOf(l) - middleOf(singer)) <= 12)
          .sort((x, y) => Number(isVoiceLine(y)) - Number(isVoiceLine(x)));
        const sources = [singer, ...others];
        const fit = fitTimedTune(sources.map((l) => ({ notes: l.notes, voice: isVoiceLine(l) })), o.timedLyrics.lines, at, o.syllables);
        if (fit.entries.length) {
          // the other parts keep what the words didn't take (a part left with too little goes)
          others.forEach((l, i) => {
            if (fit.rest[i + 1].length === l.notes.length) return;
            l.notes = fit.rest[i + 1];
            if (l.notes.length < 8) lines.splice(lines.indexOf(l), 1);
          });
          let entries = fit.entries;
          const spare = fit.rest[0];
          if (isVoiceLine(singer)) {
            // a voice's notes past the words, each run of them a line of its own (no caption shows it)
            const extra = spare.map((note) => ({ note, token: "oh", lineStart: false }));
            entries = [...fit.entries, ...extra].sort((x, y) => x.note.start - y.note.start);
            entries.forEach((e, i) => e.token === "oh" && entries[i - 1]?.token !== "oh" && (e.lineStart = true));
          } else if (spare.length >= 8) lines.push({ name: singer.name, family: singer.family, notes: spare, low: false, vocal: false, track: singer.track });
          // notes from different parts can overlap where one line hands over to the next: a voice sings
          // one at a time, so each ends where the next begins (else every later note would come late)
          entries.sort((x, y) => x.note.start - y.note.start);
          entries.forEach((e, i) => {
            const next = entries[i + 1];
            if (next) e.note = { ...e.note, end: Math.max(e.note.start + 1, Math.min(e.note.end, next.note.start)) };
          });
          singer.notes = entries.map((e) => e.note);
          singer.lyrics = lyricsOf(entries);
          singer.vocal = true;
          singAlong(fit.entries.filter((e) => e.token && e.token !== "-").map((e) => ({ text: e.token!, step: e.note.start, lineStart: e.lineStart })));
          singUnsung(fit.unsung, fit.entries.map((e) => e.note));
        }
      }
      if (singer.lyrics) singer.name = "Lead vocal";
      else warnings.push(failed);
    }
  }

  // harmonies for the melody: the sung line, else the busiest tune that sounds like a voice
  const melody = lines.find((l) => l.name === "Lead vocal") ?? lines.filter((l) => l.vocal).sort((a, b) => b.notes.length - a.notes.length)[0];
  if (melody && o.harmonies) {
    const under = new Uint16Array(to - from);
    for (const [track, mask] of masks) if (track !== melody.track) mask.forEach((m, s) => (under[s] |= m));
    // on the lines the lyrics repeat (the chorus, the title), if any do; else on all of them
    const sung = melody.lyrics ? lyricLines(melody.lyrics, o.syllables) : [];
    const said = (l: { words: string }) => l.words.toLowerCase().replace(/[^a-z]/g, "");
    const hooks = sung.filter((l) => sung.filter((m) => said(m) === said(l)).length > 1);
    harmonize(melody.notes, under, scale, Math.min(o.harmonies, HARMONY.length)).forEach((notes, i) => {
      const harmony = { ...melody, name: HARMONY[i].name, notes, harmony: true };
      if (hooks.length) {
        harmony.notes = hooks.flatMap((l) => notes.slice(l.first, l.first + l.count));
        harmony.lyrics = hooks.map((l) => l.sung).join("\n");
      }
      lines.push(harmony);
    });
  }

  // up to MAX_PARTS heads: the singer, the harmonies, the other tunes, the bass, the drums, then the rest
  const score = (l: Line) => (l === melody ? 1e8 : 0) + (l.lyrics && !l.harmony ? 1e7 : 0) + (l.harmony ? 1e6 : 0) + (l.vocal ? 1e5 : 0) + (l.low ? 5e4 : 0) + l.notes.length;
  const room = MAX_PARTS - Math.min(drums.length, 1);
  const chosen = [...lines].sort((a, b) => score(b) - score(a)).slice(0, room);
  if (lines.length > chosen.length) warnings.push("The file has " + lines.length + " tracks with tunes; the " + chosen.length + " most important are sung.");
  const median = (l: Line) => [...l.notes].sort((a, b) => a.midi - b.midi)[l.notes.length >> 1].midi;
  chosen.sort((a, b) => score(b) >= 1e6 || score(a) >= 1e6 ? score(b) - score(a) : Number(a.low) - Number(b.low) || median(b) - median(a));

  const names = new Map<string, number>();
  let high = 0;
  let leadShift = 0;
  // voice tracks on one instrument (a trio of sung parts written for an organ) move as one: an octave
  // down if the highest sits above C5, as a melody written up to be heard does; apart, they'd cross
  const groupShift = new Map<string, number>();
  for (const l of chosen) {
    if (l.lyrics || l.harmony || !isVoiceLine(l)) continue;
    const key = l.family + "/" + tracks[l.track]?.instrument.number;
    groupShift.set(key, Math.min(groupShift.get(key) ?? 0, median(l) > 72 ? -12 : 0));
  }
  const parts: BandPart[] = chosen.map((l) => {
    const harmony = HARMONY.find((h) => h.name === l.name && l.harmony);
    // a sung line (other than a lead with words) from E4 up in the middle, where it's sung, goes to a
    // woman first; lower, to a man
    const group = groupShift.get(l.family + "/" + tracks[l.track]?.instrument.number);
    const sung: Body[] = !(l === melody && l.lyrics) && median(l) + (group ?? 0) >= 64 ? ["female", "male"] : ["male", "female"];
    // a lead measured from a recording is sung by the voice of its range (from C4 in the middle, a woman's)
    const bodies: Body[] = l.recorded ? (median(l) >= 60 ? ["female", "male"] : ["male", "female"]) : harmony ? harmony.bodies : l.low ? ["male"] : l.lyrics ? sung : high++ % 2 ? ["child", "female", "male"] : ["female", "child", "male"];
    // a harmony stays where it was set against the melody (the lead's octave, whichever voice sings
    // it); a bass stays down, its lowest notes alone coming up an octave; a sung line pitched above
    // C5 in the middle is a melody written up to be heard (an octave in karaoke files, two on a
    // piccolo): it's tried first as many octaves down as bring its middle to C5 or below
    const highTune = l.lyrics && !harmony && median(l) > 72;
    const down = highTune ? -12 * Math.ceil((median(l) - 72) / 12) : 0;
    // a recorded lead keeps the pitch it's sung at: the voice is the one whose range is nearest it
    const { body, shift } = voiceFor(l.notes, !l.lyrics && isVoiceLine(l) ? sung : bodies, l.recorded || harmony ? [l.recorded ? 0 : leadShift] : l.low ? [0] : group !== undefined ? [group] : highTune ? [down, down + 12, down - 12] : undefined);
    if (l === melody) leadShift = shift;
    if (shift && !harmony) warnings.push(l.name + " is sung " + Math.abs(shift / 12) + " octave" + (Math.abs(shift) > 12 ? "s " : " ") + (shift > 0 ? "up" : "down") + ", where a " + body + " voice reaches it.");
    const [lo, hi] = RANGE[body];
    const notes = l.notes.map((n) => {
      let m = n.midi + shift;
      while (!harmony && !l.recorded && m < lo) m += 12;
      while (!harmony && !l.recorded && m > hi) m -= 12;
      return { ...n, midi: m };
    });
    // sung parts are named for what they are: the lead, backing vocals, voices singing without words
    const base = roleOf(l.track) === "backing" ? "Backing vocal" : l.together && l !== melody ? "Harmony" : l.lyrics && l !== melody && !l.harmony ? "Backing vocal" : !l.lyrics && isVoiceLine(l) ? "Voice" : l.name;
    const count = (names.get(base) ?? 0) + 1;
    names.set(base, count);
    const name = count > 1 || ["Backing vocal", "Voice", "Harmony"].includes(base) ? base + " " + count : base;
    const scat = /oohs/i.test(l.name) ? "ooh" : isVoiceLine(l) ? "ah" : (SCAT[l.family] ?? "da");
    // the lead is in front when it has words; voices singing without them are all one level
    const gain = l.together ? GAIN.together : l === melody && l.lyrics ? GAIN.lead : l.harmony ? GAIN.harmony : l.lyrics ? GAIN.backing : l.vocal ? GAIN.vocal : l.low ? GAIN.bass : GAIN.other;
    // the file's track it came from (an added harmony or a measured lead has none): what the page
    // says that track is goes back to it
    const fromTrack = l.harmony || l.track < 0 ? {} : { track: l.track };
    const part: BandPart = { name, body, gain, ...fromTrack, notes: notesText(notes, barSteps) };
    return l.lyrics ? { ...part, lyrics: l.lyrics } : { ...part, scat };
  });
  for (const beat of drums.slice(0, 1)) parts.push({ name: "Drums", body: "male", gain: GAIN.drums, beat });
  return { song: { title: o.title, bpm, transpose: 0, parts, warnings }, warnings, borrowed };
}

/**
 * How good a MIDI file is to sing, for picking among several found for a song. `arrangement` rates
 * what's played: voice tracks (one singing chords counts twice) most, then tunes, drums, a whole
 * song; `score` adds lyrics that fit a tune. `lyrics` says it has them (to lend to another file).
 */
export function rateMidi(bytes: Uint8Array): { score: number; arrangement: number; lyrics: boolean; summary: string } {
  const midi = new Midi(bytes);
  const ppq = midi.header.ppq;
  const tunes = midi.tracks.filter((t) => !t.instrument.percussion && t.notes.length >= 8);
  const drums = midi.tracks.some((t) => t.instrument.percussion && t.notes.length >= 8);
  const pieces = lyricPieces(bytes, ppq);
  const fit = pieces.length ? Math.max(0, ...tunes.map((t) => lyricMatches(toLine(t.notes, ppq, false), pieces))) / pieces.length : 0;
  const lyrics = pieces.length >= 20 && fit >= 0.5;
  const layers = tunes.filter(isVoice).reduce((n, t) => {
    const starts = new Map<number, number>();
    for (const x of t.notes) starts.set(x.ticks, (starts.get(x.ticks) ?? 0) + 1);
    return n + ([...starts.values()].filter((c) => c > 1).length / starts.size >= 0.25 ? 2 : 1);
  }, 0);
  // a track named for one instrument and set to another (a file whose names slipped a track) plays
  // its parts on the wrong sounds: 5 off for each
  const NAMED: [RegExp, string][] = [[/bass/i, "bass"], [/gu?i?ta?r/i, "guitar"], [/brass|trumpet|horn/i, "brass"], [/piano/i, "piano"], [/organ/i, "organ"], [/string/i, "strings"], [/sitar/i, "ethnic"], [/drum|rhythm|kit/i, "drums"]];
  const misnamed = midi.tracks.filter((t) => {
    const named = NAMED.find(([re]) => re.test(t.name))?.[1];
    return t.notes.length > 0 && named && named !== (t.instrument.percussion ? "drums" : t.instrument.family);
  }).length;
  const seconds = midi.duration;
  const arrangement = Math.min(layers, 4) * 10 + Math.min(tunes.length, 8) * 3 + (drums ? 8 : 0) + (seconds >= 90 ? 6 : seconds < 45 ? -20 : 0) - 5 * misnamed;
  const time = Math.floor(seconds / 60) + ":" + String(Math.round(seconds % 60)).padStart(2, "0");
  return {
    score: arrangement + (lyrics ? 40 : 0),
    arrangement,
    lyrics,
    summary: [lyrics ? "lyrics" : "no lyrics", layers + " vocal layer" + (layers === 1 ? "" : "s"), tunes.length + " tunes", drums ? "drums" : "no drums", time].join(", "),
  };
}
