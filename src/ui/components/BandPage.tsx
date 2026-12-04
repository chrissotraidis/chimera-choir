/**
 * The band page (`?band=<id>`): a song's parts on a grid of 3D heads, from
 * `public/shows/<id>/song.json` (tools/band.ts). Each head is its own track, so a part can be muted,
 * soloed or turned up while the song plays; editing the notes, lyrics, beats or voices and pressing
 * Render sings the song again (the dev server runs the CLI) and reloads every head.
 *
 * Make a song: type a song's name, and the dev server finds its MIDI files on bitmidi.com, takes the
 * best to sing, gives each track a head (tools/midi-to-band.ts) and adds harmony voices that sing the
 * words. Record video plays it from the top into a clip for Reels (9:16), the feed (4:5) or a square,
 * the heads in boxes that light while they sing and the words as captions; the server then remakes
 * the clip as Instagram takes it.
 */
import { useEffect, useRef, useState } from "react";
import { Head, type ShowFile } from "./DuetPage.tsx";
import { headDriver } from "./AnatomyView3D.tsx";
import { Chip } from "./Screen.tsx";
import { Menu } from "./Controls.tsx";
import { TeleTrack } from "../../show/tele.ts";
import { Transport } from "../../show/transport.ts";
import { g2p } from "../speech.ts";
import { lyricsToSyllables } from "../../wasm/engine.ts";
import { sungWords, type Melody, type SungWords } from "../../show/words.ts";
import { Clip, canRecord } from "../../song/record.ts";
import { label, labelWidth } from "../render/vector.ts";
import { V } from "../colors.ts";
import type { BandPart, BandShow, BandSong } from "../../../tools/band.ts";
import type { Role } from "../../../tools/midi-to-band.ts";

/** a lyric line of the lead's, each word with the time it's sung */
interface Caption {
  start: number;
  end: number;
  words: { text: string; start: number }[];
}

interface Loaded {
  show: BandShow;
  /** bumped by every load, so the heads start again on the new tracks */
  version: number;
  /** each voice with its loudest level (its box's light is measured against it) and when it sounds (s) */
  voices: { name: string; track: TeleTrack; words: SungWords | null; peak: number; active: [number, number][] }[];
  /** the lead's lyric lines over time: the clip's captions */
  captions: Caption[];
}

const BODIES = [
  { value: "male", label: "Male" },
  { value: "female", label: "Female" },
  { value: "child", label: "Child" },
] as const;

const FORMATS = {
  reels: { label: "Reels 9:16", width: 1080, height: 1920 },
  feed: { label: "Feed 4:5", width: 1080, height: 1350 },
  square: { label: "Square 1:1", width: 1080, height: 1080 },
};
type Format = keyof typeof FORMATS;

/** the parts together can be far louder than one: the mix starts this far down */
const MASTER = 0.45;
/** a clip's bands, as fractions of its width: the title, the captions (two lines), the credit at the foot */
const TITLE = 0.14, CAPTION = 0.2, FOOT = 0.08;
/** sizes of a clip's text, as fractions of its width */
const TEXT = { title: 0.052, name: 0.026, lyric: 0.056, credit: 0.026 };

async function fetchOk(url: string): Promise<Response> {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(url + ": " + r.status + " " + r.statusText);
  return r;
}

const clock = (t: number) => Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0");

/**
 * POST to a band route that takes a while: it answers a line of JSON for each step it takes, shown as
 * they come, then its result (or the error it stopped at).
 */
async function postSteps<T>(url: string, body: BodyInit | undefined, onStep: (step: string) => void): Promise<T> {
  const r = await fetch(url, { method: "POST", body });
  if (!r.ok || !r.body) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText);
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  let result: (T & { error?: string }) | null = null;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    const lines = (rest + read.value).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines.filter((l) => l.trim())) {
      const data = JSON.parse(line) as { step?: string } & T & { error?: string };
      if (data.step) onStep(data.step);
      else result = data;
    }
  }
  if (!result || result.error) throw new Error(result?.error ?? "the server stopped answering");
  return result;
}

/** a long job's steps as they come: the ones done ticked, the one going with how long it's taken */
function Steps(props: { steps: string[]; seconds: number }) {
  return (
    <ol className="band-steps" aria-live="polite">
      {props.steps.map((step, i) => (
        <li key={i} className={i < props.steps.length - 1 ? "done" : "now"}>
          {step}
          {i === props.steps.length - 1 && <span className="band-steps-time">{clock(props.seconds)}</span>}
        </li>
      ))}
    </ol>
  );
}

/** seconds since the job began, counting while it goes on */
function useSeconds(going: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!going) return;
    setSeconds(0);
    const id = setInterval(() => setSeconds((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [going]);
  return seconds;
}

const ROLES: { value: Role; label: string }[] = [
  { value: "lead", label: "Lead vocal" },
  { value: "backing", label: "Backing vocal" },
  { value: "instrument", label: "Instrument" },
  { value: "off", label: "Left out" },
];

/** a part that sings like a voice (as keepEdits in tools/band.ts counts them): the song's singers sing these */
const sungPart = (p: BandPart) => p.lyrics !== undefined || /^(lead vocal|backing vocal|harmony|voice)/i.test(p.name);

/** what a part's track is: as the page set it, else as it was made (the lead, a voice, an instrument) */
function roleOf(song: BandSong, p: BandPart): Role {
  const set = p.track === undefined ? undefined : song.arrange?.[p.track]?.role;
  return set ?? (/^lead vocal/i.test(p.name) ? "lead" : sungPart(p) ? "backing" : "instrument");
}

/** the MIDI files found for a song when it was made (found.json), best first */
type Found = { name: string; url: string; site: string; summary?: string };

const sizeOf = (bytes: number) => (bytes / 1e6).toFixed(1) + " MB";

/** a song made before, as the home page lists it */
type Made = { id: string; title: string; parts: number; poster?: string };

/** songs to try, each with MIDI files to be found (a karaoke file among them for most) */
const EXAMPLES = ["Hotel California by the Eagles", "Dancing Queen by ABBA", "Don't Stop Believin' by Journey", "Good Vibrations by the Beach Boys", "Bohemian Rhapsody by Queen"];

/** the song as Render last sent it, less the volumes (they change the mix at once) */
const renderKey = (song: BandSong) => JSON.stringify(song, (k, v) => (k === "gain" ? undefined : v));
/** what the song's tracks are said to be: when it changes, the song is made again from its file */
const arrangeKey = (song: BandSong) => JSON.stringify(song.arrange ?? {});

/** heads across the page */
const pageColumns = (n: number) => (n <= 4 ? 2 : n <= 9 ? 3 : 4);

/** a clip made frame by frame has this many frames a second (Reels, TikTok and Shorts take 60) */
const FPS = 60;

/** whether this browser can make a clip frame by frame (WebCodecs' H.264 encoder) */
async function canEncode(width: number, height: number): Promise<boolean> {
  if (typeof VideoEncoder === "undefined") return false;
  const support = await VideoEncoder.isConfigSupported({ codec: "avc1.64002A", width, height, framerate: FPS, bitrate: 16e6 }).catch(() => null);
  return !!support?.supported;
}

/** the boxes a clip has at most (3 × 3 fits a phone): with more voices, they take turns */
const BOXES = 9;

/** a turn in a clip's box: the voice shown there, and when (s) */
type Turn = { voice: number; start: number; end: number };

/**
 * When a voice sounds: the stretches its level is over 8% of its loudest, pauses under 1.5 s joined,
 * blips under 0.3 s left out, each shown from 0.6 s before it starts to 0.4 s after it ends.
 */
function activeTimes(track: TeleTrack, peak: number): [number, number][] {
  const out: [number, number][] = [];
  const dt = track.hop / track.sampleRate;
  for (let f = 0; f < track.frames; f++) {
    if (track.levelAt(f * dt) < 0.08 * peak) continue;
    const t = f * dt;
    const last = out[out.length - 1];
    if (last && t - last[1] < 1.5) last[1] = t;
    else out.push([t, t]);
  }
  return out.filter(([s, e]) => e - s >= 0.3).map(([s, e]) => [s - 0.6, e + 0.4]);
}

/**
 * Which voice each of a clip's boxes shows when. With as many boxes as voices, each keeps its own.
 * With more, each voice in the song's order (the most important first) takes a box for each stretch
 * it sounds, its last box again if that's free, else the first free one, and leaves it when it rests:
 * parts that sound at different times share a box. A stretch with no box free goes unseen.
 */
function boxTurns(voices: { active: [number, number][] }[], boxes: number): Turn[][] {
  if (voices.length <= boxes) return voices.map((_, voice) => [{ voice, start: -Infinity, end: Infinity }]);
  const turns: Turn[][] = Array.from({ length: boxes }, () => []);
  const free = (box: number, start: number, end: number) => turns[box].every((t) => t.end + 0.5 <= start || t.start >= end + 0.5);
  voices.forEach((v, voice) => {
    let last = -1;
    for (const [start, end] of v.active) {
      const box = last >= 0 && free(last, start, end) ? last : turns.findIndex((_, b) => free(b, start, end));
      if (box < 0) continue;
      turns[box].push({ voice, start, end });
      last = box;
    }
  });
  for (const t of turns) t.sort((a, b) => a.start - b.start);
  return turns;
}

/**
 * Which turn each box shows at time t: the one it's in; between turns, the last voice it showed
 * (resting) unless that voice is in another box now, else the next to come (it waits there), unless
 * that one is shown elsewhere too; then nothing. A head is never in two boxes at once.
 */
function turnsAt(boxes: Turn[][], t: number): (Turn | undefined)[] {
  const now = boxes.map((turns) => turns.find((x) => x.start <= t && t <= x.end));
  const shown = new Set(now.flatMap((x) => (x ? [x.voice] : [])));
  return boxes.map((turns, b) => {
    if (now[b]) return now[b];
    const pick = [turns.filter((x) => x.end < t).pop(), turns.find((x) => x.start > t)].find((x) => x && !shown.has(x.voice));
    if (pick) shown.add(pick.voice);
    return pick;
  });
}

/** the grid giving n heads the biggest boxes in a w × h area (a head is taller than wide: boxes a little taller than wide) */
function grid(n: number, w: number, h: number): { cols: number; rows: number } {
  let best = { cols: 1, rows: n, size: 0 };
  for (let cols = 1; cols <= Math.min(n, 4); cols++) {
    const rows = Math.ceil(n / cols);
    const size = Math.min(w / cols, (h / rows) * 0.85);
    if (size > best.size) best = { cols, rows, size };
  }
  return best;
}

/** where things go in a clip of `format` with n heads (px; `height` is above the foot) */
function clipLayout(format: Format, n: number, captions: boolean) {
  const { width, height: full } = FORMATS[format];
  const foot = Math.round(width * FOOT);
  const height = full - foot;
  const top = Math.round(width * TITLE);
  const captionH = captions ? Math.round(width * CAPTION) : 0;
  const gridH = height - top - captionH;
  return { width, height, foot, top, captionH, gridH, ...grid(n, width, gridH) };
}
type ClipLayout = ReturnType<typeof clipLayout>;

/** the lead's lyrics, a line at a time, each word at the time its first note sounds ("-" holds a note) */
function captionsOf(m: Melody, sung: SungWords): Caption[] {
  const out: Caption[] = [];
  let note = 0;
  for (const line of m.lyrics.split("\n")) {
    const words: Caption["words"] = [];
    let end = 0;
    for (const token of line.trim().split(/\s+/).filter(Boolean)) {
      const at = sung.times[note];
      if (!at) break;
      if (token !== "-") words.push({ text: token, start: at[0] });
      note += token === "-" ? 1 : Math.max(1, lyricsToSyllables(token).length);
      end = sung.times[Math.min(note, sung.times.length) - 1][1];
    }
    // a line of only sung vowels ("oh", "ah": notes the words don't reach) isn't captioned
    if (words.some((w) => !/^(oh|ah|ooh|la|da)$/i.test(w.text))) out.push({ start: words[0].start - 0.25, end: end + 0.6, words });
  }
  return out;
}

/**
 * A lyric line to sing along to, centred on (cx, cy) in as many lines as it needs within maxW: the
 * words sung so far green, the one being sung white and bigger, the ones to come dim.
 */
function drawCaption(ctx: CanvasRenderingContext2D, caption: Caption, t: number, cx: number, cy: number, maxW: number, size: number) {
  const o = { size, weight: "m" as const, ls: 0.02 };
  const space = size * 0.45;
  const rows: { text: string; start: number; width: number }[][] = [[]];
  let rowWidth = 0;
  for (const w of caption.words) {
    const width = labelWidth(ctx, w.text, o);
    if (rowWidth > 0 && rowWidth + space + width > maxW) {
      rows.push([]);
      rowWidth = 0;
    }
    rows[rows.length - 1].push({ ...w, width });
    rowWidth += (rowWidth > 0 ? space : 0) + width;
  }
  const lineH = size * 1.35;
  rows.forEach((row, r) => {
    const total = row.reduce((sum, w) => sum + w.width, 0) + space * (row.length - 1);
    let x = cx - total / 2;
    const y = cy + (r - (rows.length - 1) / 2) * lineH + size * 0.35;
    for (const w of row) {
      const next = caption.words[caption.words.findIndex((c) => c.start === w.start && c.text === w.text) + 1];
      const now = w.start <= t && (!next || t < next.start);
      const done = w.start <= t && !now;
      label(ctx, w.text, x + (now ? -w.width * 0.05 : 0), y, { ...o, size: now ? size * 1.1 : size, color: now ? V.white : V.green, alpha: done || now ? 1 : 0.45 });
      x += w.width + space;
    }
  });
}

async function loadShow(base: string, transport: Transport, song: BandSong): Promise<Loaded> {
  const show = (await (await fetchOk(base + "show.json")).json()) as BandShow;
  const bytes = (file: string) => fetchOk(base + file).then((r) => r.arrayBuffer());
  const [audio, teles, melodies] = await Promise.all([
    Promise.all(show.voices.map((v) => bytes(v.audio))),
    Promise.all(show.voices.map((v) => bytes(v.tele))),
    Promise.all(show.voices.map((v) => (v.melody ? fetchOk(base + v.melody).then((r) => r.json() as Promise<Melody>) : null))),
  ]);
  // the words at the mouths: syllables as the CLI split them, the pronouncing dictionary first
  await g2p.load().catch(() => {});
  const voices = show.voices.map((v, i) => {
    const m = melodies[i];
    const track = new TeleTrack(teles[i]);
    let peak = 1e-6;
    for (let f = 0; f < track.frames; f++) peak = Math.max(peak, track.levelAt((f * track.hop) / track.sampleRate));
    return { name: v.name, track, words: m ? sungWords(m, lyricsToSyllables(m.lyrics)) : null, peak, active: activeTimes(track, peak) };
  });
  await transport.loadTracks(audio);
  // the captions: the words of the first part and of every part called a lead ("Lead vocal (chorus)":
  // a song whose lead passes between singers), in time order, each cut off where the next begins
  const captions = song.parts
    .flatMap((p, i) => {
      const m = melodies[i], words = voices[i]?.words;
      return (i === 0 || /^lead vocal/i.test(p.name)) && p.lyrics !== undefined && m && words ? captionsOf(m, words) : [];
    })
    .sort((a, b) => a.start - b.start);
  captions.forEach((c, i) => i + 1 < captions.length && (c.end = Math.min(c.end, captions[i + 1].start)));
  return { show, voices, captions, version: Date.now() };
}

/**
 * Draw a clip's frame: the title, a head in each box (the one whose turn it is, fading in as it
 * takes the box; lit while it sings), the words.
 */
function drawFrame(frame: HTMLCanvasElement, canvases: HTMLCanvasElement[], turns: Turn[][], L: ClipLayout, title: string, names: string[], silent: boolean[], levels: number[], caption: Caption | undefined, t: number) {
  const ctx = frame.getContext("2d")!;
  const W = L.width;
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, L.height);
  // the title as big as fits
  const titleOpts = { size: W * TEXT.title, weight: "m" as const, ls: 0.12 };
  titleOpts.size *= Math.min(1, (W * 0.92) / labelWidth(ctx, title.toUpperCase(), titleOpts));
  label(ctx, title.toUpperCase(), W / 2, L.top * 0.62, { ...titleOpts, color: V.blue, align: "center" });
  const cw = W / L.cols, ch = L.gridH / L.rows, pad = W * 0.008;
  const showing = turnsAt(turns, t);
  turns.forEach((boxTurns, box) => {
    const turn = showing[box];
    if (!turn) return;
    const i = turn.voice;
    const c = canvases[i];
    const row = Math.floor(box / L.cols);
    // a short last row sits in the middle
    const inRow = Math.min(L.cols, turns.length - row * L.cols);
    const x = (W - inRow * cw) / 2 + (box % L.cols) * cw + pad, y = L.top + row * ch + pad;
    const w = cw - 2 * pad, h = ch - 2 * pad;
    if (c && c.width > 0 && c.height > 0) {
      // the whole canvas (the words at the mouth reach its edges), fitted to the box
      const k = Math.min(w / c.width, h / c.height);
      // a head fades in as it takes the box from another (one yet to come, or resting, just shows)
      const before = boxTurns[boxTurns.indexOf(turn) - 1];
      const fadeIn = before && before.voice !== i && t >= turn.start ? Math.min(1, (t - turn.start) / 0.3) : 1;
      ctx.globalAlpha = (silent[i] ? 0.3 : 1) * fadeIn;
      ctx.drawImage(c, x + (w - c.width * k) / 2, y + (h - c.height * k) / 2, c.width * k, c.height * k);
    }
    const lit = silent[i] ? 0 : levels[i];
    ctx.globalAlpha = 0.3 + 0.7 * lit;
    ctx.strokeStyle = lit > 0.05 ? V.blue : V.blueDim;
    ctx.lineWidth = 1.5 + 2 * lit;
    ctx.strokeRect(x, y, w, h);
    ctx.globalAlpha = 1;
    // the part's name, as big as fits the box
    const nameOpts = { size: W * TEXT.name, weight: "m" as const, ls: 0.08 };
    nameOpts.size *= Math.min(1, (w - W * 0.03) / labelWidth(ctx, names[i].toUpperCase(), nameOpts));
    label(ctx, names[i].toUpperCase(), x + W * 0.015, y + W * 0.015 + nameOpts.size, { ...nameOpts, color: lit > 0.05 ? V.white : V.blue, alpha: silent[i] ? 0.35 : 0.7 + 0.3 * lit });
  });
  if (caption) drawCaption(ctx, caption, t, W / 2, L.top + L.gridH + L.captionH / 2, W * 0.9, W * TEXT.lyric);
}

function download(href: string, name: string) {
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  a.click();
}

/**
 * The home page: name a song (and who sings it) and it's made, each step shown as it's taken; or
 * choose its MIDI file yourself; or open a song made before.
 */
function MakeSong() {
  const [songs, setSongs] = useState<Made[]>([]);
  const [name, setName] = useState("");
  const [singers, setSingers] = useState<"auto" | "men" | "women">("auto");
  /** record a Reels video as soon as the song is made */
  const [thenRecord, setThenRecord] = useState(true);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ name: string; url: string }[]>([]);
  const [harmonies, setHarmonies] = useState<"0" | "1" | "2" | "3">("0");
  const [start, setStart] = useState(0);
  const [length, setLength] = useState(0);
  const [steps, setSteps] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seconds = useSeconds(busy);

  useEffect(() => {
    fetch("/band/songs")
      .then((r) => r.json())
      .then(setSongs)
      .catch(() => {});
  }, []);

  /** make a song (by name, or from a MIDI file found or opened); done, the page opens it */
  async function make(route: "make" | "import", params: Record<string, string>, body?: File) {
    setBusy(true);
    setError(null);
    setSteps([]);
    const q = new URLSearchParams({ ...params, singers, harmonies, start: String(start), length: String(length) });
    try {
      const made = await postSteps<{ id: string }>("/band/" + route + "?" + q, body, (step) => setSteps((s) => [...s, step]));
      window.location.search = "?band=" + made.id + (thenRecord ? "&record=reels" : "");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  async function search(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const r = await fetch("/band/search?q=" + encodeURIComponent(query));
      const found = (await r.json()) as { name: string; url: string }[] & { error?: string };
      if (!r.ok) throw new Error(found.error);
      setResults(found);
      if (!found.length) setError("No MIDI files found for that.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <section className="band-picker home">
      <h1 className="band-ask">What song should the heads sing?</h1>
      <form
        className="band-search band-make"
        onSubmit={(e) => {
          e.preventDefault();
          make("make", { q: name });
        }}
      >
        <input type="text" aria-label="Song to make" placeholder="A song, or a song by its artist: What a Fool Believes by the Doobie Brothers" value={name} onChange={(e) => setName(e.target.value)} disabled={busy} autoFocus />
        <button className="primary" disabled={busy || !name.trim()}>
          Make
        </button>
      </form>
      <div className="band-choice" role="group" aria-label="Songs to try">
        <span>Try</span>
        {EXAMPLES.map((example) => (
          <Chip key={example} toggle={false} disabled={busy} onClick={() => setName(example)}>
            {example}
          </Chip>
        ))}
      </div>
      <div className="band-choice" role="group" aria-label="Singers">
        <span>Singers</span>
        {(["auto", "men", "women"] as const).map((s) => (
          <Chip key={s} on={singers === s} disabled={busy} onClick={() => setSingers(s)}>
            {s === "auto" ? "By range" : s === "men" ? "Men" : "Women"}
          </Chip>
        ))}
      </div>
      <div className="band-choice" role="group" aria-label="Video">
        <span>Video</span>
        <Chip on={thenRecord} disabled={busy} onClick={() => setThenRecord(!thenRecord)}>
          Then record a Reels video
        </Chip>
      </div>
      {busy && <Steps steps={steps.length ? steps : ["Starting"]} seconds={seconds} />}
      {error && <p className="band-error">{error}</p>}
      <details className="band-options">
        <summary>More options</summary>
        <div className="band-song">
          <label>
            Start (s)
            <input type="number" min={0} value={start} onChange={(e) => setStart(Number(e.target.value))} disabled={busy} />
          </label>
          <label>
            Length (s)
            <input type="number" min={0} value={length} title="0 is the whole song" onChange={(e) => setLength(Number(e.target.value))} disabled={busy} />
          </label>
          <label>
            Added harmonies
            <Menu label="Added harmony voices" value={harmonies} options={(["0", "1", "2", "3"] as const).map((n) => ({ value: n, label: n }))} onChange={setHarmonies} />
          </label>
        </div>
        <p className="band-hint">Added harmonies are made up against the melody, on the lines the song repeats. With none, only the voices in the MIDI file sing.</p>
        <form className="band-search" onSubmit={search}>
          <input type="text" aria-label="Search for a song's MIDI file" placeholder="Choose the MIDI file yourself: search bitmidi.com" value={query} onChange={(e) => setQuery(e.target.value)} disabled={busy} />
          <button className="primary" disabled={busy || !query.trim()}>
            Search
          </button>
        </form>
        {results.length > 0 && (
          <ul className="band-results">
            {results.map((m) => (
              <li key={m.url}>
                <button disabled={busy} onClick={() => make("import", { title: m.name, url: m.url })}>
                  {m.name}
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className="band-file">
          Or open a MIDI file
          <input type="file" accept=".mid,.midi,.kar" disabled={busy} onChange={(e) => e.target.files?.[0] && make("import", { title: e.target.files[0].name }, e.target.files[0])} />
        </label>
      </details>
      {songs.length > 0 && (
        <>
          <h2 className="band-heading">Made before</h2>
          <ul className="band-saved">
            {songs.map((x) => (
              <li key={x.id}>
                <a href={"?band=" + x.id}>
                  {x.poster ? <img src={x.poster} alt="" loading="lazy" /> : <span className="band-poster-empty">No video yet</span>}
                  <span className="band-card-title">{x.title}</span>
                  <span className="band-card-sub">{x.parts} parts</span>
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** a song's top bar: home, the song's title, and the other songs made */
function SongMenu(props: { current: string; title: string; disabled: boolean }) {
  const [songs, setSongs] = useState<{ id: string; title: string }[]>([]);
  useEffect(() => {
    fetch("/band/songs")
      .then((r) => r.json())
      .then(setSongs)
      .catch(() => {});
  }, []);
  return (
    <header className="duet-top band-top">
      <a className="wordmark" href="?band=">
        Chimera
      </a>
      <span className="duet-title">{props.title}</span>
      {songs.length > 0 && (
        <Menu
          label="Songs made"
          value={props.current}
          options={songs.some((x) => x.id === props.current) ? songs.map((x) => ({ value: x.id, label: x.title })) : [{ value: props.current, label: props.current }, ...songs.map((x) => ({ value: x.id, label: x.title }))]}
          onChange={(id) => !props.disabled && (window.location.search = "?band=" + id)}
        />
      )}
      <a className={"band-new" + (props.disabled ? " off" : "")} href="?band=">
        New song
      </a>
    </header>
  );
}

export function BandPage(props: { id: string }) {
  if (!props.id)
    return (
      <div className="band band-home">
        <header className="duet-top">
          <span className="wordmark">Chimera</span>
        </header>
        <MakeSong />
      </div>
    );
  return <BandSongPage id={props.id} />;
}


/** a song's page: its heads, its parts to edit, and the clip recorder */
function BandSongPage(props: { id: string }) {
  const base = import.meta.env.BASE_URL + "shows/" + props.id + "/";
  const [transport, setTransport] = useState<Transport | null>(null);
  const [song, setSong] = useState<BandSong | null>(null);
  const [rendered, setRendered] = useState("");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [mute, setMute] = useState<boolean[]>([]);
  const [solo, setSolo] = useState<boolean[]>([]);
  const [busy, setBusy] = useState(false);
  // opened to record at once (?record=reels, as the home page does after making the song): in that format
  const recordNow = new URLSearchParams(window.location.search).get("record");
  const [format, setFormat] = useState<Format>(recordNow && recordNow in FORMATS ? (recordNow as Format) : "reels");
  const recordStarted = useRef(false);
  const [recording, setRecording] = useState<ClipLayout | null>(null);
  const [video, setVideo] = useState<string | null>(null);
  /** how far a clip made frame by frame has got (0–1), while it's being made */
  const [progress, setProgress] = useState<number | null>(null);
  /** what a long job is doing, while it does it */
  const [notice, setNotice] = useState<string | null>(null);
  /** the A/B of the record and the heads, once made */
  const [comparison, setComparison] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** the MIDI files found for the song when it was made, to make it from another */
  const [found, setFound] = useState<Found[]>([]);
  /** what the song's tracks were said to be when it was last made */
  const [arranged, setArranged] = useState("");
  /** the steps of a job making the song again, while it runs */
  const [steps, setSteps] = useState<string[] | null>(null);
  const seconds = useSeconds(steps !== null);
  const [videoList, setVideoList] = useState<{ name: string; url: string; bytes: number }[]>([]);
  /** the video just made, shown to watch until closed */
  const [made, setMade] = useState<{ name: string; url: string; bytes: number } | null>(null);
  /** the part picked (by its head or its card): both are outlined, and its card scrolled to */
  const [selected, setSelected] = useState<number | null>(null);
  const cardRefs = useRef<(HTMLElement | null)[]>([]);
  /** when the frames of the video being made began, for the time left */
  const madeFrom = useRef(0);
  const [, setTick] = useState(0);
  const headsRef = useRef<HTMLElement>(null);
  /** the mix after a limiter (many voices peaking together would clip): the speakers and clips hear this */
  const mixRef = useRef<AudioNode | null>(null);

  useEffect(() => {
    const t = new Transport();
    t.output.gain.value = MASTER;
    const limiter = t.ctx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 4;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.2;
    t.output.disconnect();
    t.output.connect(limiter);
    limiter.connect(t.ctx.destination);
    mixRef.current = limiter;
    setTransport(t);
    return () => t.dispose();
  }, []);

  useEffect(() => {
    if (!transport) return;
    let live = true;
    (async () => {
      const s = (await (await fetchOk(base + "song.json")).json()) as BandSong;
      if (!live) return;
      setSong(s);
      setRendered(renderKey(s));
      setArranged(arrangeKey(s));
      fetch(base + "found.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : []))
        .then((f: Found[]) => live && setFound(f))
        .catch(() => {});
      listVideos();
      const l = await loadShow(base, transport, s);
      if (live) setLoaded(l);
    })().catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [base, transport]);

  useEffect(() => {
    if (!transport) return;
    const off = transport.subscribe(() => setTick((n) => n + 1));
    const id = setInterval(() => transport.isPlaying && setTick((n) => n + 1), 250);
    return () => {
      off();
      clearInterval(id);
    };
  }, [transport]);

  // what each track is heard at: its volume, unless it's muted or another part is soloed
  const parts = song?.parts ?? [];
  const anySolo = solo.some(Boolean);
  const silent = parts.map((_, i) => (anySolo ? !solo[i] : !!mute[i]));
  const gains = parts.map((p, i) => (silent[i] ? 0 : (p.gain ?? 1)));
  useEffect(() => {
    gains.forEach((g, i) => transport?.setGain(i, g));
  }, [transport, loaded, gains.join(",")]);

  // opened to record at once: the video is made once the heads have drawn, and the address forgets
  // it (a reload doesn't make another)
  useEffect(() => {
    if (!recordNow || !loaded || recordStarted.current) return;
    recordStarted.current = true;
    window.history.replaceState(null, "", "?band=" + props.id);
    setTimeout(record, 1500);
  }, [loaded]);

  // Space plays and pauses, unless the focus is in a field or on another control; Escape closes the video
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMade(null);
      const target = e.target as HTMLElement;
      if (e.key !== " " || target.closest("input, textarea, select, button, a, video") || !transport || !loaded || busy || recording) return;
      e.preventDefault();
      if (transport.isPlaying) transport.pause();
      else transport.play();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [transport, loaded, busy, recording]);

  /** a part picked by its head: its card comes into view */
  function pick(i: number) {
    setSelected(i);
    cardRefs.current[i]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  const editPart = (i: number, change: Partial<BandPart>) => song && setSong({ ...song, parts: song.parts.map((p, k) => (k === i ? { ...p, ...change } : p)) });
  const flip = (list: boolean[], set: (l: boolean[]) => void, i: number) => set(parts.map((_, k) => (k === i ? !list[k] : !!list[k])));

  /**
   * Time the lead from a recording of the song the user has: the server separates its vocal, finds
   * when each word is sung and at what pitch, fits the arrangement to it and sings the song again.
   */
  async function matchRecording(file: File) {
    if (!transport) return;
    setBusy(true);
    setError(null);
    setNotice("Measuring the recording: separating its vocal, finding each word and its pitch. A few minutes for a whole song.");
    try {
      const r = await fetch("/band/align?id=" + encodeURIComponent(props.id) + "&name=" + encodeURIComponent(file.name), { method: "POST", body: file });
      const answer = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(answer.error ?? r.statusText);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setNotice(null);
      setBusy(false);
    }
  }

  /** Ten seconds of the record, then the same ten seconds sung by the heads, to judge before a video. */
  async function compareWithRecord() {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/band/compare?id=" + encodeURIComponent(props.id), { method: "POST" });
      const answer = (await r.json()) as { url?: string; error?: string };
      if (!r.ok || !answer.url) throw new Error(answer.error ?? r.statusText);
      setComparison(answer.url + "?" + Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  /** the song as the page has it now, read again, and its heads loaded on the tracks just sung */
  async function reload() {
    if (!transport) return;
    const s = (await (await fetchOk(base + "song.json")).json()) as BandSong;
    setSong(s);
    setRendered(renderKey(s));
    setArranged(arrangeKey(s));
    setLoaded(await loadShow(base, transport, s));
  }

  /** a job that makes the song again (another file, or its tracks set anew), each step shown as it goes */
  async function remake(url: string, body?: BodyInit) {
    setBusy(true);
    setError(null);
    setSteps([]);
    try {
      await postSteps(url, body, (step) => setSteps((s) => [...(s ?? []), step]));
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSteps(null);
      setBusy(false);
    }
  }

  /** what a part's track is, or how many octaves it moves, as the page says (kept in song.arrange) */
  function setTrack(p: BandPart, change: { role?: Role; octave?: number }) {
    if (!song || p.track === undefined) return;
    const was = song.arrange?.[p.track] ?? {};
    setSong({ ...song, arrange: { ...song.arrange, [p.track]: { ...was, ...change, name: p.name } } });
  }
  const octaveOf = (p: BandPart) => (p.track === undefined ? 0 : (song?.arrange?.[p.track]?.octave ?? 0));

  /** men or women sing every part that sings like a voice */
  function setSingers(who: "men" | "women") {
    if (!song) return;
    setSong({ ...song, singers: who, parts: song.parts.map((p) => (sungPart(p) ? { ...p, body: who === "men" ? "male" : "female" } : p)) });
  }

  /** tracks changed: the song made again from its file; else only what's sung: sung again */
  function update() {
    if (arrangeChanged) remake("/band/rearrange?id=" + encodeURIComponent(props.id), JSON.stringify(song));
    else render();
  }

  async function listVideos() {
    const r = await fetch("/band/videos?id=" + encodeURIComponent(props.id)).catch(() => null);
    if (!r?.ok) return [];
    const list = (await r.json()) as { name: string; url: string; bytes: number }[];
    setVideoList(list);
    return list;
  }

  /** a video just made: listed, saved to Downloads, and shown to watch */
  async function finished(url: string, name: string) {
    setVideo(url);
    download(url, name + ".mp4");
    const list = await listVideos();
    setMade(list.find((v) => v.url === url) ?? { name: name + ".mp4", url, bytes: 0 });
  }


  async function render() {
    if (!song || !transport) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/band/render?id=" + encodeURIComponent(props.id), { method: "POST", body: JSON.stringify(song) });
      if (r.status === 404) throw new Error("rendering needs the dev server: bun run dev");
      const answer = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(answer.error ?? r.statusText);
      setLoaded(await loadShow(base, transport, song));
      setRendered(renderKey(song));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function record() {
    if (!transport || !loaded || !headsRef.current || !mixRef.current) return;
    const mix = mixRef.current;
    const L = clipLayout(format, Math.min(BOXES, loaded.voices.length), loaded.captions.length > 0);
    const turns = boxTurns(loaded.voices, BOXES);
    setRecording(L);
    setError(null);
    setVideo(null);
    // the heads take the clip's grid first, so each box gets a canvas of its shape
    await new Promise((r) => setTimeout(r, 400));
    const canvases = [...headsRef.current.querySelectorAll<HTMLCanvasElement>(".band-cell canvas")];
    const names = loaded.voices.map((v) => v.name);
    const frame = document.createElement("canvas");
    frame.width = L.width;
    frame.height = L.height;
    let raf = 0;
    const paint = () => {
      const t = transport.time();
      const levels = loaded.voices.map((v) => Math.min(1, Math.max(0, (v.track.levelAt(t) / v.peak - 0.1) / 0.5)));
      const caption = loaded.captions.filter((c) => c.start <= t && t <= c.end).pop();
      drawFrame(frame, canvases, turns, L, loaded.show.title, names, silent, levels, caption, t);
    };
    const draw = () => {
      paint();
      raf = requestAnimationFrame(draw);
    };
    const name = props.id + "-" + format;
    const { width, height } = FORMATS[format];
    if (await canEncode(width, height)) return recordFrames(paint, frame, L, name);
    const audio = transport.ctx.createMediaStreamDestination();
    mix.connect(audio);
    try {
      transport.pause();
      transport.seek(0);
      draw();
      const clip = new Clip(() => frame, audio.stream, { width: FORMATS[format].width, height: FORMATS[format].height, foot: L.foot, mark: "MADE BY CHIMERA", markSize: FORMATS[format].width * TEXT.credit });
      transport.play();
      // the clip ends with the song, or when Pause is pressed
      await new Promise<void>((done) => {
        const off = transport.subscribe(() => {
          if (transport.isPlaying) return;
          off();
          done();
        });
      });
      const file = await clip.stop(name);
      cancelAnimationFrame(raf);
      setRecording(null);
      setBusy(true);
      // remade by the server as Instagram takes it; the browser's own file if that fails
      const r = await fetch("/band/video?id=" + encodeURIComponent(props.id) + "&name=" + name, { method: "POST", body: file });
      const answer = (await r.json().catch(() => ({ error: r.statusText }))) as { url?: string; error?: string };
      if (!r.ok || !answer.url) {
        download(URL.createObjectURL(file), file.name);
        throw new Error("the clip couldn't be remade for Instagram, so it's saved as the browser recorded it: " + (answer.error ?? ""));
      }
      await finished(answer.url, name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      cancelAnimationFrame(raf);
      mix.disconnect(audio);
      setRecording(null);
      setBusy(false);
    }
  }

  /**
   * Make a clip frame by frame: the song's clock stepped a frame at a time, every head drawn at that
   * moment, the frame (with the credit at its foot) encoded as H.264 here; then the server lays the
   * parts' own tracks under it, at the volumes they're heard at now, and remakes it for posting. So
   * the motion is smooth at any number of heads, and the sound is the tracks themselves.
   */
  async function recordFrames(paint: () => void, frame: HTMLCanvasElement, L: ClipLayout, name: string) {
    if (!transport) return;
    const { width, height } = FORMATS[format];
    const full = document.createElement("canvas");
    full.width = width;
    full.height = height;
    const ctx = full.getContext("2d")!;
    const chunks: Uint8Array[] = [];
    let failure: unknown = null;
    const encoder = new VideoEncoder({
      output: (chunk) => {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        chunks.push(bytes);
      },
      error: (e) => (failure = e),
    });
    encoder.configure({ codec: "avc1.64002A", width, height, framerate: FPS, bitrate: 16e6, avc: { format: "annexb" } });
    const frames = Math.ceil(transport.duration * FPS);
    const start = performance.now();
    transport.pause();
    headDriver.manual = true;
    setProgress(0);
    madeFrom.current = performance.now();
    try {
      for (let k = 0; k < frames && !failure; k++) {
        transport.renderTime = k / FPS;
        for (const step of headDriver.steps) step(start + (k * 1000) / FPS);
        paint();
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(frame, 0, 0);
        label(ctx, "MADE BY CHIMERA", width / 2, height - L.foot / 2, { size: width * TEXT.credit, color: V.blue, weight: "m", ls: 0.34, align: "center" });
        const vf = new VideoFrame(full, { timestamp: Math.round((k * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
        encoder.encode(vf, { keyFrame: k % (2 * FPS) === 0 });
        vf.close();
        // let the encoder catch up, and the page show how far it's got
        if (encoder.encodeQueueSize > 8 || k % 15 === 0) {
          await new Promise((r) => setTimeout(r, 0));
          setProgress(k / frames);
        }
      }
      await encoder.flush();
      if (failure) throw failure;
      // the frames are done: the server mixes the sound under them and finishes the file
      setProgress(1);
      setRecording(null);
      setBusy(true);
      const q = new URLSearchParams({ id: props.id, name, fps: String(FPS), frames: String(frames), gains: gains.join(",") });
      const r = await fetch("/band/video?" + q, { method: "POST", body: new Blob(chunks as BlobPart[]) });
      const answer = (await r.json().catch(() => ({ error: r.statusText }))) as { url?: string; error?: string };
      if (!r.ok || !answer.url) throw new Error("the video couldn't be made: " + (answer.error ?? ""));
      await finished(answer.url, name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      encoder.close();
      headDriver.manual = false;
      transport.renderTime = null;
      setProgress(null);
      setRecording(null);
      setBusy(false);
    }
  }

  const st = transport?.state ?? { playing: false, time: 0, duration: 0, epoch: 0 };
  const dirty = !!song && renderKey(song) !== rendered;
  const arrangeChanged = !!song && arrangeKey(song) !== arranged;
  // the file it's made from, among those found (-1: one opened or chosen by hand)
  const foundIndex = found.findIndex((f) => !!song?.source?.startsWith(f.name));
  const leftOut = Object.entries(song?.arrange ?? {}).filter(([, a]) => a.role === "off");
  const showFile: ShowFile | null = loaded && { title: loaded.show.title, audio: "", bpm: loaded.show.bpm, downbeat: loaded.show.downbeat, voices: [] };
  const heads = loaded?.voices.length ?? parts.length;
  // the heads singing now (lit while playing), as a clip's boxes light
  const sounding = (loaded?.voices ?? []).map((v) => st.playing && v.active.some(([a, b]) => st.time >= a && st.time <= b));
  // the video being made: how far, and about how long is left (once a few percent are done)
  const elapsed = (performance.now() - madeFrom.current) / 1000;
  const left = progress !== null && progress > 0.03 && progress < 1 ? " · " + clock((elapsed * (1 - progress)) / progress) + " left" : "";
  // recording, every head is drawn at the size of a clip's box (at the heads' pixel ratio), however
  // many there are and whether or not they fit the window: squeezed to fit, they'd come out blurred
  const ratio = Math.min(1.5, window.devicePixelRatio || 1);
  const headsStyle = recording
    ? {
        gridTemplateColumns: "repeat(" + recording.cols + ", " + Math.round(recording.width / recording.cols / ratio) + "px)",
        gridAutoRows: Math.round(recording.gridH / recording.rows / ratio) + "px",
        width: "max-content",
      }
    : { gridTemplateColumns: "repeat(" + pageColumns(heads) + ", minmax(0, 1fr))" };
  return (
    <div className={"band" + (recording ? " recording" : "")}>
      <SongMenu current={props.id} title={song?.title ?? "Loading…"} disabled={busy || !!recording} />
      <div className="band-main">
        <main ref={headsRef} className="band-heads" style={headsStyle}>
          {loaded && transport && showFile ? (
            loaded.voices.map((v, i) => (
              <div
                key={loaded.version + "-" + i}
                className={"band-cell" + (silent[i] ? " silent" : "") + (sounding[i] && !recording ? " sounding" : "") + (selected === i && !recording ? " selected" : "")}
                onClick={() => pick(i)}
                title={"Edit " + v.name}
              >
                <Head name={v.name} track={v.track} words={v.words} show={showFile} transport={transport} facing={i % 2 ? -1 : 1} />
              </div>
            ))
          ) : (
            <p className="duet-msg">{error ? "This band could not load: " + error : "Loading the song…"}</p>
          )}
        </main>
        <aside className="band-edit" aria-label="Arrangement and parts">
          {song && (
            <>
              {steps && <Steps steps={steps.length ? steps : ["Starting"]} seconds={seconds} />}
              {error && loaded && <p className="band-error">{error}</p>}
              <section className="band-box">
                <h2 className="band-heading">Arrangement</h2>
                {song.source && <p className="band-hint">Made from {song.source}</p>}
                {found.length > 1 && (
                  <label className="band-field">
                    MIDI file
                    <Menu
                      label="MIDI file"
                      value={String(foundIndex)}
                      options={[
                        ...(foundIndex < 0 ? [{ value: "-1", label: "Another file found for it…" }] : []),
                        ...found.map((f, i) => ({ value: String(i), label: f.name + (f.summary ? " · " + f.summary : "") })),
                      ]}
                      onChange={(i) => Number(i) >= 0 && Number(i) !== foundIndex && remake("/band/use-file?id=" + encodeURIComponent(props.id) + "&index=" + i)}
                    />
                  </label>
                )}
                <div className="band-choice" role="group" aria-label="Singers">
                  <span>Singers</span>
                  <Chip on={song.singers === "men"} disabled={busy || !!recording} onClick={() => setSingers("men")}>
                    Men
                  </Chip>
                  <Chip on={song.singers === "women"} disabled={busy || !!recording} onClick={() => setSingers("women")}>
                    Women
                  </Chip>
                </div>
                {song.warnings?.map((w, i) => (
                  <p key={i} className="band-error">
                    {w}
                  </p>
                ))}
              </section>
              <div className="band-update">
                <span className="band-hint">{arrangeChanged ? "Parts changed: the song is made again from its MIDI file." : dirty ? "Changes not sung yet." : "Set what each track is, its voice and level."}</span>
                <button className="primary" disabled={busy || !!recording} onClick={update}>
                  {busy ? "Working…" : arrangeChanged ? "Remake and sing" : dirty ? "Sing changes" : "Sing again"}
                </button>
              </div>
              {song.parts.map((p, i) => (
                <section
                  key={i}
                  ref={(el) => {
                    cardRefs.current[i] = el;
                  }}
                  className={"band-part" + (silent[i] ? " silent" : "") + (selected === i ? " selected" : "")}
                  onFocusCapture={() => setSelected(i)}
                >
                  <div className="band-part-top">
                    <input type="text" aria-label="Part name" value={p.name} onChange={(e) => editPart(i, { name: e.target.value })} />
                    <Menu label={p.name + " voice"} value={p.body} options={[...BODIES]} onChange={(body) => editPart(i, { body })} />
                    <Chip on={!!mute[i]} title="Mute" onClick={() => flip(mute, setMute, i)}>
                      M
                    </Chip>
                    <Chip on={!!solo[i]} title="Solo" onClick={() => flip(solo, setSolo, i)}>
                      S
                    </Chip>
                  </div>
                  <div className="band-part-row">
                    {p.track !== undefined && (
                      <>
                        <Menu label={p.name + " is"} value={roleOf(song, p)} options={ROLES} onChange={(role) => setTrack(p, { role })} />
                        <span className="band-octave" role="group" aria-label={p.name + " octave"}>
                          <Chip toggle={false} title="An octave down" onClick={() => setTrack(p, { octave: octaveOf(p) - 1 })}>
                            −
                          </Chip>
                          <span>{octaveOf(p) ? (octaveOf(p) > 0 ? "+" : "−") + Math.abs(octaveOf(p)) + " oct" : "Octave"}</span>
                          <Chip toggle={false} title="An octave up" onClick={() => setTrack(p, { octave: octaveOf(p) + 1 })}>
                            +
                          </Chip>
                        </span>
                      </>
                    )}
                    <input
                      type="range"
                      aria-label={p.name + " volume"}
                      min={0}
                      max={4}
                      step={0.05}
                      value={p.gain ?? 1}
                      onChange={(e) => editPart(i, { gain: Number(e.target.value) })}
                      style={{ "--pos": ((p.gain ?? 1) / 4) * 100 + "%" } as React.CSSProperties}
                    />
                  </div>
                  <details className="band-notes">
                    <summary>{p.beat !== undefined ? "Beat" : "Notes and words"}</summary>
                    {p.beat !== undefined ? (
                      <textarea aria-label={p.name + " beat"} rows={6} spellCheck={false} value={p.beat} onChange={(e) => editPart(i, { beat: e.target.value })} />
                    ) : (
                      <>
                        <textarea aria-label={p.name + " notes"} rows={5} spellCheck={false} value={p.notes ?? ""} onChange={(e) => editPart(i, { notes: e.target.value })} />
                        {p.scat !== undefined ? (
                          <label className="band-scat">
                            Every note sings
                            <input type="text" value={p.scat} onChange={(e) => editPart(i, { scat: e.target.value })} />
                          </label>
                        ) : (
                          <textarea aria-label={p.name + " lyrics"} rows={4} value={p.lyrics ?? ""} onChange={(e) => editPart(i, { lyrics: e.target.value })} />
                        )}
                    </>
                    )}
                  </details>
                </section>
              ))}
              {leftOut.length > 0 && (
                <section className="band-box">
                  <h2 className="band-heading">Left out</h2>
                  {leftOut.map(([track, a]) => (
                    <div key={track} className="band-part-row">
                      <span className="band-hint">{a.name ?? "Track " + track}</span>
                      <Chip toggle={false} disabled={busy || !!recording} onClick={() => song && setSong({ ...song, arrange: { ...song.arrange, [track]: { ...a, role: undefined } } })}>
                        Bring back
                      </Chip>
                    </div>
                  ))}
                </section>
              )}
              <details className="band-box band-more-settings">
                <summary>Song settings</summary>
                <div className="band-song">
                  <label>
                    Tempo
                    <input type="number" min={40} max={240} value={song.bpm} onChange={(e) => setSong({ ...song, bpm: Number(e.target.value) })} />
                  </label>
                  <label>
                    Transpose
                    <input type="number" min={-12} max={12} value={song.transpose ?? 0} onChange={(e) => setSong({ ...song, transpose: Number(e.target.value) })} />
                  </label>
                </div>
                <p className="band-hint">
                  Notes are pitch:beats (G3:1, Bb3:.5) and r:beats rests, one lyric syllable per note. Beats are four steps a beat: B kick, Pf snare, t hat, tss open hat, K rim, kch crash, . rest.
                </p>
                <label className="band-file">
                  Time the lead to a recording of the song you have (its words and pitch measured from it)
                  <input type="file" accept="audio/*,.mp3,.m4a,.wav,.aif,.aiff,.flac" disabled={busy || !!recording} onChange={(e) => e.target.files?.[0] && matchRecording(e.target.files[0])} />
                </label>
                {notice && <p className="band-hint">{notice}</p>}
                {song.source?.includes("recording") && (
                  <div className="band-song">
                    <button className="primary" disabled={busy || !!recording} onClick={compareWithRecord}>
                      Compare with the record
                    </button>
                    {comparison && <audio controls autoPlay src={comparison} aria-label="The record, then the heads" />}
                  </div>
                )}
              </details>
              {videoList.length > 0 && (
                <section className="band-box">
                  <h2 className="band-heading">Videos</h2>
                  {videoList.map((v) => (
                    <div key={v.name} className="band-part-row">
                      <button className="band-video" title="Watch it" onClick={() => setMade(v)}>
                        {v.name}
                      </button>
                      <span className="band-hint">{sizeOf(v.bytes)}</span>
                      <Chip toggle={false} onClick={() => fetch("/band/reveal?id=" + encodeURIComponent(props.id) + "&name=" + encodeURIComponent(v.name), { method: "POST" })}>Show in Finder</Chip>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </aside>
      </div>
      <footer className="duet-bar">
        <button className="primary large" disabled={!loaded || busy} onClick={() => (st.playing ? transport?.pause() : transport?.play())}>
          {st.playing ? "Pause" : st.duration > 0 && st.time >= st.duration - 0.05 ? "Again" : "Play"}
        </button>
        <span className="duet-time">
          {clock(st.time)} / {clock(st.duration)}
        </span>
        <input
          type="range"
          aria-label="Position in the song"
          min={0}
          max={st.duration || 1}
          step={0.1}
          value={st.time}
          disabled={!loaded || !!recording}
          onChange={(e) => transport?.seek(Number(e.target.value))}
          style={{ "--pos": (st.duration ? (100 * st.time) / st.duration : 0) + "%" } as React.CSSProperties}
        />
        {progress !== null ? (
          <div className="band-progress" role="progressbar" aria-label="Making the video" aria-valuenow={Math.floor(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span className="band-progress-text">{progress < 1 ? "Drawing the video " + Math.floor(progress * 100) + "%" + left : "Mixing the sound and saving the video…"}</span>
            <span className="band-progress-bar">
              <span style={{ width: progress * 100 + "%" }} />
            </span>
          </div>
        ) : (
          <>
            {video && (
              <button className="band-video" onClick={() => setMade(videoList.find((v) => v.url === video) ?? { name: video.split("/").pop() ?? "", url: video, bytes: 0 })}>
                Last video
              </button>
            )}
            <Menu label="Video format" value={format} options={(Object.keys(FORMATS) as Format[]).map((f) => ({ value: f, label: FORMATS[f].label }))} onChange={setFormat} />
            <button className="primary" disabled={!loaded || busy || !!recording || !canRecord()} onClick={record}>
              {recording ? "Recording…" : "Record video"}
            </button>
          </>
        )}
      </footer>
      {made && (
        <div className="band-result" role="dialog" aria-modal="true" aria-label="Your video" onClick={(e) => e.target === e.currentTarget && setMade(null)}>
          <div className="band-result-box">
            <video src={made.url + "?" + made.bytes} controls autoPlay playsInline />
            <div className="band-result-side">
              <h2 className="band-heading">Video ready</h2>
              <p className="band-hint">
                {made.name}
                {made.bytes ? " · " + sizeOf(made.bytes) : ""}
              </p>
              <p className="band-hint">H.264 at 60 fps with AAC sound, as Instagram, TikTok and Shorts take it. A copy went to your Downloads folder.</p>
              <a className="band-new" href={made.url} download={made.name}>
                Download again
              </a>
              <Chip toggle={false} onClick={() => fetch("/band/reveal?id=" + encodeURIComponent(props.id) + "&name=" + encodeURIComponent(made.name), { method: "POST" })}>Show in Finder</Chip>
              <button className="primary" onClick={() => setMade(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
