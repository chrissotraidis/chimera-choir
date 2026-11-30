/**
 * A recording's measurements (tools/band-stems.py) → an a cappella band song (tools/band.ts), every
 * part taken from the record and none from a MIDI file:
 *
 * - the lead, sung as it is on the record (words, timing, bends: midi-to-band's leadFromRecording);
 * - up to three harmonies from the backing voices' notes: each note goes to the free voice nearest its
 *   pitch (a voice is free once its last note has ended); notes that are the lead itself (the lead's
 *   measured pitch class over the note, within a semitone) and notes heard twice (the same pitch while
 *   a voice's last note still sounds) are left out. A harmony sings the lead's words where it moves
 *   with them (fitWordsAt), else "ooh", in the lead's kind of voice when it reaches the notes;
 * - the bass, a voice singing "dum": its notes where the bass's pitch holds within 0.6 of a semitone,
 *   cut at each measured onset and at each change of pitch, 80 ms or longer;
 * - the drums, a beatbox part on a 62.5 ms grid.
 *
 * The song runs at 240 BPM so that its beats are quarter seconds: every part keeps the record's
 * timing to the grid's 1/32 beat (31 ms), whatever the record's own tempo does. \`tempo\` (the record's)
 * nods the heads.
 */
import { fitWordsAt, leadFromRecording, notesText, STEPS, type Note, type TimedWord } from "./midi-to-band.ts";
import type { BandPart, BandSong } from "./band.ts";

export interface Stems {
  duration: number;
  tempo: number;
  words: { text: string; line: number; start: number; end: number; heard?: boolean }[];
  f0: { hop: number; midi: (number | null)[] };
  backing: [number, number, number, number][];
  bass: { hop: number; midi: (number | null)[]; onsets: number[] };
  drums: [number, "kick" | "snare" | "hat" | "crash"][];
}

const BPM = 240;
/** a recording's seconds as the song's steps */
const step = (t: number) => Math.round(t * (BPM / 60) * STEPS);
const RANGE = { male: [36, 69], female: [55, 81], child: [57, 84] } as const;
const BEAT = { kick: "B", snare: "Pf", hat: "t", crash: "kch" } as const;

/** the voice whose range holds the most of the notes, the order given breaking ties */
function voiceFor(notes: Note[], bodies: (keyof typeof RANGE)[]): keyof typeof RANGE {
  const reach = (b: keyof typeof RANGE) => notes.filter((n) => n.midi >= RANGE[b][0] && n.midi <= RANGE[b][1]).length;
  return bodies.reduce((best, b) => (reach(b) > reach(best) ? b : best));
}

const middle = (notes: Note[]) => [...notes].sort((a, b) => a.midi - b.midi)[notes.length >> 1].midi;

/** the lead's measured pitch over a stretch of the record (the median of its voiced frames) */
function leadPitch(f0: Stems["f0"], from: number, to: number): number | null {
  const heard = f0.midi.slice(Math.floor(from / f0.hop), Math.ceil(to / f0.hop) + 1).filter((m): m is number => m !== null);
  return heard.length ? heard.sort((a, b) => a - b)[heard.length >> 1] : null;
}

/** the backing voices' notes dealt to up to three voices, highest first, the lead's own notes left out */
function harmonies(backing: Stems["backing"], f0: Stems["f0"]): Note[][] {
  const voices: Note[][] = [];
  for (const [s, e, midi] of backing) {
    const n = { start: step(s), end: Math.max(step(s) + 1, step(e)), midi };
    const lead = leadPitch(f0, s, e);
    const fromLead = lead === null ? 12 : Math.abs(midi - lead) % 12;
    if (Math.min(fromLead, 12 - fromLead) < 1) continue;
    if (voices.some((v) => v[v.length - 1].midi === midi && v[v.length - 1].end > n.start)) continue;
    const free = voices.filter((v) => v[v.length - 1].end <= n.start);
    if (free.length) free.reduce((a, b) => (Math.abs(b[b.length - 1].midi - midi) < Math.abs(a[a.length - 1].midi - midi) ? b : a)).push(n);
    else if (voices.length < 3) voices.push([n]);
  }
  return voices.filter((v) => v.length >= 8).sort((a, b) => middle(b) - middle(a));
}

/** the bass line's notes: runs of steady pitch, cut at onsets and changes, 80 ms or longer */
function bassNotes(bass: Stems["bass"]): Note[] {
  const notes: Note[] = [];
  const onsets = new Set(bass.onsets.map((t) => Math.round(t / bass.hop)));
  let run: { from: number; pitches: number[] } | null = null;
  const close = (to: number) => {
    if (run && (to - run.from) * bass.hop >= 0.08) {
      const p = [...run.pitches].sort((a, b) => a - b)[run.pitches.length >> 1];
      notes.push({ start: step(run.from * bass.hop), end: step(to * bass.hop), midi: Math.round(p) });
    }
    run = null;
  };
  bass.midi.forEach((m, i) => {
    if (m === null) return close(i);
    const mean = run ? run.pitches.reduce((a, b) => a + b, 0) / run.pitches.length : m;
    if (run && (onsets.has(i) || Math.abs(m - mean) > 0.6)) close(i);
    if (!run) run = { from: i, pitches: [] };
    run.pitches.push(m);
  });
  close(bass.midi.length);
  // one at a time
  notes.forEach((n, i) => i + 1 < notes.length && (n.end = Math.max(n.start + 1, Math.min(n.end, notes[i + 1].start))));
  return notes.filter((n, i) => i === 0 || n.start > notes[i - 1].start);
}

/** the drum hits as a beat: sixteenth steps at 240 BPM (62.5 ms), the loudest kind winning a step */
function beatOf(drums: Stems["drums"], duration: number): string {
  const rank = ["kick", "snare", "crash", "hat"];
  const steps: string[] = Array(Math.ceil(duration / 0.0625) + 1).fill(".");
  const kinds: (string | null)[] = steps.map(() => null);
  for (const [t, kind] of drums) {
    const k = Math.round(t / 0.0625);
    if (k >= steps.length) continue;
    if (kinds[k] === null || rank.indexOf(kind) < rank.indexOf(kinds[k]!)) {
      kinds[k] = kind;
      steps[k] = BEAT[kind];
    }
  }
  const bars: string[] = [];
  for (let b = 0; b < steps.length; b += 16) bars.push(steps.slice(b, b + 16).join(" "));
  return bars.map((b, i) => b + (i % 4 === 3 ? " |\n" : " | ")).join("").replace(/[ |\n]+$/, "");
}

export function recordingToSong(stems: Stems, o: { title: string; syllables: (t: string) => number }): { song: BandSong; warnings: string[] } {
  const warnings: string[] = [];
  const barSteps = 4 * STEPS;
  const lead = leadFromRecording(stems, step, o.syllables);
  if (lead.notes.length < 8) throw new Error("the recording's lead vocal couldn't be measured");
  const parts: BandPart[] = [];
  const leadBody = middle(lead.notes) >= 60 ? "female" : "male";
  parts.push({ name: "Lead vocal", body: voiceFor(lead.notes, leadBody === "female" ? ["female", "male"] : ["male", "female"]), gain: 1, notes: notesText(lead.notes, barSteps), lyrics: lead.lyrics });
  const names = ["Harmony (high)", "Harmony", "Harmony (low)"];
  const voices = harmonies(stems.backing, stems.f0);
  voices.forEach((notes, i) => {
    const name = voices.length === 1 ? "Harmony" : voices.length === 2 ? ["Harmony (high)", "Harmony (low)"][i] : names[i];
    const words = fitWordsAt(notes, lead.words as TimedWord[], "ooh", o.syllables);
    const others = (["male", "female", "child"] as const).filter((b) => b !== parts[0].body);
    const part: BandPart = { name, body: voiceFor(notes, [parts[0].body as keyof typeof RANGE, ...others]), gain: 0.6, notes: notesText(notes, barSteps) };
    parts.push(words ? { ...part, lyrics: words } : { ...part, scat: "ooh" });
  });
  if (!voices.length) warnings.push("No backing voices were heard on the record, so the lead sings alone.");
  const bass = bassNotes(stems.bass);
  if (bass.length >= 8) {
    // a man's voice reaches down to C2: a bass below it comes up an octave as a whole
    const shift = middle(bass) < 40 ? 12 : 0;
    const sung = bass.map((n) => ({ ...n, midi: n.midi + shift }));
    parts.push({ name: "Bass", body: "male", gain: 0.8, notes: notesText(sung, barSteps), scat: "dum" });
    if (shift) warnings.push("The bass is sung an octave up, where a man's voice reaches it.");
  }
  if (stems.drums.length >= 8) parts.push({ name: "Beatbox", body: "male", gain: 3, beat: beatOf(stems.drums, stems.duration) });
  return { song: { title: o.title, bpm: BPM, tempo: stems.tempo, transpose: 0, parts, warnings }, warnings };
}
