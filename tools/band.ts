/**
 * A band: one song file, several heads. Each part is a melody (notes and lyrics, sung by
 * `chimera render notes`) or a beat (beatbox notation, played by `chimera render beat`), and
 * renders to its own track and telemetry, so the band page (`?band=<id>`) can mix them live and
 * move every head as its voice did.
 *
 *   public/shows/<id>/song.json   what you edit (the page's Render button saves it here)
 *   public/shows/<id>/show.json   the last render: one { name, audio, tele, melody? } per part
 *
 * A song file: { "title", "bpm", "transpose"?, "parts": [part, ...] }, a part:
 *   { "name", "body": "male" | "female" | "child", "gain"?,
 *     "notes": "G3:1 B3:.5 r:2 | ...", "lyrics": "one syllable per note" | "scat": "dum" }
 *   { "name", "body", "gain"?, "beat": "B . t . | Pf . t . | ..." }
 * A note is a pitch and its length in beats (`Bb3:1.5`, `F#4:.5`), `r:2` a rest; "|" bar lines
 * are only for reading. "scat" sings one syllable on every note. Every part starts on the same
 * beat, so a part that comes in later starts with rests.
 *
 *   bun tools/band.ts render <id>                 sing public/shows/<id>/song.json again
 *   bun tools/band.ts import <id> [--title t] [--start s] [--length s] [--harmonies n] [--lyrics-search q]
 *                                                 make song.json from public/shows/<id>/source.mid
 *                                                 (tools/midi-to-band.ts), with the lyrics of
 *                                                 lyrics.mid beside it if source.mid has none;
 *                                                 failing both, lines timed on a recording, from
 *                                                 timed-lyrics.json or found on lrclib.net for q
 *                                                 (and kept in timed-lyrics.json);
 *                                                 render sings it
 *                                                 (apart: Bun crashes running the renders in the
 *                                                 process that loaded the engine's wasm)
 *   bun tools/band.ts pick <folder>               rate the MIDI files in a folder for singing, best first
 *   bun tools/band.ts acappella <id> [--title t]  make song.json from public/shows/<id>/stems.json
 *                                                 (tools/band-stems.py: a recording measured), every
 *                                                 part from the record (tools/recording-to-band.ts)
 *   bun tools/band.ts lyrics <id> --search q --seconds s
 *                                                 find the song's timed lyrics (timed-lyrics.json)
 * Each prints its result as JSON (the show, or the import's warnings); an error goes to stderr.
 * The dev server runs these for the band page (tools/band-plugin.ts).
 */
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { Midi } from "@tonejs/midi";
import { midiToSong, rateMidi, type Alignment, type Arrange } from "./midi-to-band.ts";
import { recordingToSong, type Stems } from "./recording-to-band.ts";

export interface BandPart {
  name: string;
  body: "male" | "female" | "child";
  gain?: number;
  notes?: string;
  lyrics?: string;
  scat?: string;
  beat?: string;
  /** the MIDI file's track it was made from (its index among the tracks with notes) */
  track?: number;
}

export interface BandSong {
  title: string;
  bpm: number;
  transpose?: number;
  parts: BandPart[];
  /** what an import from MIDI couldn't keep, shown on the page */
  warnings?: string[];
  /** the MIDI file the song was made from */
  source?: string;
  /** the record's own tempo, which nods the heads (a song from a recording runs at 240 BPM: beats of a quarter second) */
  tempo?: number;
  /** how it was made from its MIDI file, so it can be made again the same way */
  made?: { start: number; length: number; harmonies: number; lyricsSearch?: string };
  /** what the page says the file's tracks are (singer, backing voice, instrument, left out) and octaves to move them */
  arrange?: Arrange;
  /** who sings the parts with words; missing, the voice each part's range suits */
  singers?: "men" | "women";
}

/**
 * A song made again keeps what was chosen for its parts: a part from the same track (or of the same
 * name, for one of no track) and of the same kind (words, a sung syllable, a beat) keeps its voice,
 * level and name (a name only between two parts neither of which is the lead, so a track made the
 * singer is called that). A sung part that keeps nothing takes the song's singers.
 */
function keepEdits(parts: BandPart[], before: BandPart[], singers?: BandSong["singers"]): BandPart[] {
  const kind = (p: BandPart) => (p.beat !== undefined ? "beat" : p.lyrics !== undefined ? "words" : "syllable");
  const keyOf = (p: BandPart, list: BandPart[]) => {
    const like = list.filter((q) => (q.track ?? q.name) === (p.track ?? p.name) && kind(q) === kind(p));
    return (p.track ?? p.name) + "/" + kind(p) + "/" + like.indexOf(p);
  };
  const old = new Map(before.map((p) => [keyOf(p, before), p]));
  const sung = (p: BandPart) => p.lyrics !== undefined || /^(lead vocal|backing vocal|harmony|voice)/i.test(p.name);
  return parts.map((p) => {
    const was = old.get(keyOf(p, parts));
    if (!was) return singers && sung(p) ? { ...p, body: singers === "men" ? "male" : "female" } : p;
    // a name Make gave by number ("Voice 3") is given again by number: kept, two parts could share it
    const made = /^(lead vocal|(voice|harmony|backing vocal)( \d+)?)$/i;
    return { ...p, body: was.body, gain: was.gain, name: made.test(was.name) || made.test(p.name) ? p.name : was.name };
  });
}

/** a song's lyric lines, each at its time (s) in a recording `duration` s long, and where they're from */
interface TimedLyrics {
  source: string;
  duration: number;
  lines: { time: number; text: string }[];
}

/**
 * Timed lyrics for a song from lrclib.net (an open database of lyrics synced to recordings): of the
 * recordings found for `query` with timed lines within 15% of `seconds` long, those of the artist
 * with the most of them (an original has many reissues; a cover, one), and of those the one with the
 * most lines (shorter lines fit the sung phrases better), the nearest in length among equals. Null if
 * none is near enough.
 */
async function findLyrics(query: string, seconds: number): Promise<TimedLyrics | null> {
  const r = await fetch("https://lrclib.net/api/search?q=" + encodeURIComponent(query), { headers: { "User-Agent": "chimera-band (local)" } });
  if (!r.ok) return null;
  const found = (await r.json()) as { artistName: string; trackName: string; albumName: string; duration: number; syncedLyrics: string | null }[];
  const timed = found
    .filter((f) => f.syncedLyrics && Math.abs(f.duration - seconds) <= 0.15 * seconds)
    .map((f) => ({
      f,
      lines: f
        .syncedLyrics!.split("\n")
        .map((l) => l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/))
        .filter((m): m is RegExpMatchArray => !!m && /[A-Za-z]/.test(m[3]))
        .map((m) => ({ time: Number(m[1]) * 60 + Number(m[2]), text: m[3].trim() })),
    }))
    .sort((a, b) => b.lines.length - a.lines.length || Math.abs(a.f.duration - seconds) - Math.abs(b.f.duration - seconds));
  const byArtist = (name: string) => timed.filter((t) => t.f.artistName === name).length;
  timed.sort((a, b) => byArtist(b.f.artistName) - byArtist(a.f.artistName));
  const best = timed[0];
  return best ? { source: best.f.artistName + ", " + best.f.trackName + " (" + best.f.albumName + ") on lrclib.net", duration: best.f.duration, lines: best.lines } : null;
}

export interface BandShow {
  title: string;
  bpm: number;
  /** when beat 1 sounds (s): every render's t0 */
  downbeat: number;
  voices: { name: string; audio: string; tele: string; melody?: string }[];
}

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "target/release/chimera");
const T0 = 0.3;
const STEP: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** "G3:1 Bb3:.5 r:2 | …" → [[midi, beats], …] (a rest is midi 0) */
export function parseNotes(text: string, transpose = 0): [number, number][] {
  return text
    .split(/[\s|]+/)
    .filter(Boolean)
    .map((tok) => {
      const m = tok.match(/^(?:(r)|([A-G])(#|b)?(\d)):(\d*\.?\d+)$/);
      if (!m) throw new Error("can't read the note " + JSON.stringify(tok) + " (write it like G3:1, Bb3:.5 or r:2)");
      const beats = Number(m[5]);
      if (m[1]) return [0, beats];
      const accidental = m[3] === "#" ? 1 : m[3] === "b" ? -1 : 0;
      return [12 * (Number(m[4]) + 1) + STEP[m[2]] + accidental + transpose, beats];
    });
}

function run(args: string[]): Promise<void> {
  return new Promise((ok, fail) =>
    execFile(CLI, args, { cwd: ROOT }, (err, _out, stderr) => (err ? fail(new Error(stderr.trim() || err.message)) : ok())),
  );
}

/** Render every part of `song` into public/shows/<id>/, then point show.json at the new tracks. */
export async function renderBand(id: string, song: BandSong): Promise<BandShow> {
  const dir = join(ROOT, "public/shows", id);
  // each render gets its own folder, so the page never reads a track that is half written
  const version = "r" + Date.now();
  await mkdir(join(dir, version), { recursive: true });
  await writeFile(join(dir, "song.json"), JSON.stringify(song, null, 2) + "\n");
  const voices = await Promise.all(
    song.parts.map(async (part, i) => {
      const stem = version + "/" + i;
      const files = { name: part.name, audio: stem + ".wav", tele: stem + ".tele" };
      try {
        if (part.beat !== undefined) {
          await writeFile(join(dir, stem + ".beat.json"), JSON.stringify({ bpm: song.bpm, t0: T0, beat: part.beat }));
          await run(["render", "beat", join(dir, stem + ".beat.json"), join(dir, stem), part.body, "--tele", join(dir, files.tele)]);
          return files;
        }
        const notes = parseNotes(part.notes ?? "", song.transpose ?? 0);
        const sounding = notes.filter((n) => n[0] > 0).length;
        const lyrics = part.scat ? Array(sounding).fill(part.scat).join(" ") : (part.lyrics ?? "");
        await writeFile(join(dir, stem + ".json"), JSON.stringify({ bpm: song.bpm, t0: T0, lyrics, notes }));
        await run(["render", "notes", join(dir, stem + ".json"), join(dir, stem), part.body, "--tele", join(dir, files.tele)]);
        return { ...files, melody: stem + ".json" };
      } catch (e) {
        throw new Error(part.name + ": " + (e instanceof Error ? e.message : String(e)));
      }
    }),
  ).catch(async (e) => {
    await rm(join(dir, version), { recursive: true, force: true });
    throw e;
  });
  const show: BandShow = { title: song.title, bpm: song.tempo ?? song.bpm, downbeat: T0, voices };
  await writeFile(join(dir, "show.json"), JSON.stringify(show, null, 2) + "\n");
  for (const old of await readdir(dir)) if (/^r\d+$/.test(old) && old !== version) await rm(join(dir, old), { recursive: true, force: true });
  return show;
}

/** the syllables `render notes` will read in a text: the engine's own front end and dictionary */
async function syllableCounter(): Promise<(text: string) => number> {
  const { initChimera } = await import("../src/wasm/chimera.ts");
  await initChimera(await readFile(join(ROOT, "src/wasm/chimera.wasm")));
  // engine.ts calls the wasm when it loads, so it is imported only after initChimera
  const { EnglishG2P, lyricsToSyllables } = await import("../src/wasm/engine.ts");
  new EnglishG2P().setDictionaryText(gunzipSync(await readFile(join(ROOT, "public/data/cmudict.txt.gz"))).toString());
  return (text) => lyricsToSyllables(text).length;
}

if (import.meta.main) {
  const [command, id, ...rest] = process.argv.slice(2);
  const option = (name: string) => {
    const i = rest.indexOf(name);
    return i < 0 ? undefined : rest[i + 1];
  };
  try {
    if (command === "pick") {
      const files = (await readdir(id)).filter((f) => /\.(mid|midi|kar)$/i.test(f));
      const rated = [];
      for (const file of files) {
        // a file the parser can't read is passed over
        try {
          rated.push({ file, ...rateMidi(new Uint8Array(await readFile(join(id, file)))) });
        } catch {}
      }
      console.log(JSON.stringify(rated.sort((a, b) => b.score - a.score)));
      process.exit(0);
    }
    if (!id || !/^[\w-]+$/.test(id)) throw new Error("usage: bun tools/band.ts render|import|acappella|lyrics <id> [--title t] [--start s] [--length s]");
    if (command === "lyrics") {
      // timed lyrics for a song, by name, near --seconds long: kept in public/shows/<id>/timed-lyrics.json
      const found = await findLyrics(option("--search") ?? id, Number(option("--seconds") ?? 0));
      if (!found) throw new Error("no timed lyrics found on lrclib.net for " + JSON.stringify(option("--search") ?? id));
      await writeFile(join(ROOT, "public/shows", id, "timed-lyrics.json"), JSON.stringify(found, null, 2) + "\n");
      console.log(JSON.stringify({ source: found.source, lines: found.lines.length }));
      process.exit(0);
    }
    const dir = join(ROOT, "public/shows", id);
    if (command === "render") {
      const song = JSON.parse(await readFile(join(dir, "song.json"), "utf8")) as BandSong;
      console.log(JSON.stringify(await renderBand(id, song)));
    } else if (command === "acappella") {
      const stems = JSON.parse(await readFile(join(dir, "stems.json"), "utf8")) as Stems;
      const lyrics = await readFile(join(dir, "timed-lyrics.json"), "utf8").then((t) => (JSON.parse(t) as TimedLyrics).source, () => "");
      const { song, warnings } = recordingToSong(stems, { title: option("--title") ?? id, syllables: await syllableCounter() });
      await writeFile(join(dir, "song.json"), JSON.stringify({ ...song, source: "your recording, every part measured from it" + (lyrics ? "; words from " + lyrics : "") }, null, 2) + "\n");
      console.log(JSON.stringify({ id, warnings }));
    } else if (command === "import") {
      const bytes = new Uint8Array(await readFile(join(dir, "source.mid")));
      const lyricsFrom = await readFile(join(dir, "lyrics.mid")).then((b) => new Uint8Array(b), () => undefined);
      // a recording measured by tools/band-align.py: the lead sings as it does there
      const sung = await readFile(join(dir, "recording.json"), "utf8").then((t) => JSON.parse(t) as Alignment, () => undefined);
      // the song made before from this file: how it was made, what its tracks were said to be, and what
      // its parts were given (--fresh: made from a new file, so only how it was made carries over)
      const before = await readFile(join(dir, "song.json"), "utf8").then((t) => JSON.parse(t) as BandSong, () => undefined);
      const fresh = rest.includes("--fresh");
      const made = {
        start: Number(option("--start") ?? before?.made?.start ?? 0),
        length: Number(option("--length") ?? before?.made?.length ?? 0),
        harmonies: Number(option("--harmonies") ?? before?.made?.harmonies ?? 0),
        lyricsSearch: option("--lyrics-search") ?? before?.made?.lyricsSearch,
      };
      const asked = option("--singers") ?? before?.singers;
      const singers = asked === "men" || asked === "women" ? asked : undefined;
      // the singer stays the singer while other tracks change (a track made a voice could fit the words
      // better), unless the page named another track the lead
      const lead = before?.parts.find((p) => /^lead vocal/i.test(p.name) && p.track !== undefined);
      const kept = fresh ? undefined : before?.arrange;
      const named = kept && Object.values(kept).some((a) => a.role === "lead");
      const arrange = kept && lead && !named ? { ...kept, [lead.track!]: { role: "lead" as const, ...kept[lead.track!] } } : kept;
      // lines timed on a recording: found before (kept beside the song), else looked up
      let timedLyrics = await readFile(join(dir, "timed-lyrics.json"), "utf8").then((t) => JSON.parse(t) as TimedLyrics, () => undefined);
      const search = made.lyricsSearch;
      if (!timedLyrics && search) {
        timedLyrics = (await findLyrics(search, new Midi(bytes).duration).catch(() => null)) ?? undefined;
        if (timedLyrics) await writeFile(join(dir, "timed-lyrics.json"), JSON.stringify(timedLyrics, null, 2) + "\n");
      }
      const { song, warnings, borrowed } = midiToSong(bytes, {
        title: option("--title") ?? before?.title ?? id,
        start: made.start,
        length: made.length,
        harmonies: made.harmonies,
        lyricsFrom,
        timedLyrics,
        sung,
        roles: arrange,
        syllables: await syllableCounter(),
      });
      const parts = keepEdits(song.parts, fresh ? [] : (before?.parts ?? []), singers);
      // the file it's from, as said when it was first made
      const source = option("--source") ?? (before?.source ?? "").replace(/; words from .*$/, "");
      // where the words came from, if they came from the lyrics site (a file with its own sings those)
      const words = timedLyrics && song.parts.some((p) => p.lyrics) && !lyricsFrom && !rateMidi(bytes).lyrics ? "; words from " + timedLyrics.source : "";
      await writeFile(join(dir, "song.json"), JSON.stringify({ ...song, parts, source: source + words, made, singers, arrange }, null, 2) + "\n");
      console.log(JSON.stringify({ id, warnings, borrowed }));
    } else throw new Error("unknown command " + JSON.stringify(command) + ": render or import");
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
