/**
 * The dev server's band routes, for the band page (`?band=<id>`). The work itself runs in
 * tools/band.ts (as Bun, outside Vite's config bundle, since it loads the engine's wasm):
 *
 *   GET  /band/songs                  the songs in public/shows: [{ id, title }]
 *   GET  /band/search?q=…             MIDI files on bitmidi.com: [{ name, url }]
 *   POST /band/render?id=…            body: the song; saves it, sings it, answers the show
 *   POST /band/import?title=…&start=…&length=…&harmonies=…&singers=…[&url=…]
 *                                     body: a MIDI file (or fetched from url); answers its steps, then
 *                                     { id, warnings } (a line of JSON each: see steps below)
 *   POST /band/make?q=…&start=…&length=…&harmonies=…&singers=…
 *                                     q: "a song" or "a song by its artist"; finds the song's MIDI
 *                                     files on bitmidi.com and midis101.com, imports the best, keeps
 *                                     the rest in found.json; answers its steps, then { id, warnings }
 *   POST /band/use-file?id=…&index=…  the song made again from found.json's file at index; steps
 *   POST /band/rearrange?id=…         body: the song, its tracks set (arrange): made again from its
 *                                     file and sung; steps
 *   GET  /band/videos?id=…            the song's videos, newest first: [{ name, url, bytes }]
 *   POST /band/reveal?id=…&name=…     shows one of them in the Finder
 *   POST /band/video?id=…&name=…&fps=…&frames=…&gains=…
 *                                     body: a clip made frame by frame (H.264, no sound): the parts'
 *                                     tracks are mixed under it at `gains`; answers { url } of it made
 *   POST /band/video?id=…&name=…      body: a clip the page recorded live; answers { url } of it remade
 *   POST /band/acappella?title=…&name=…
 *                                     body: a recording of the song (one you have): every part is
 *                                     measured from it (tools/band-stems.py), no MIDI file; answers
 *                                     { id, warnings, compare } (compare: the A/B below)
 *   POST /band/compare?id=…           ten seconds of the record from where the lead comes in, a pause,
 *                                     then the same ten seconds sung by the heads; answers { url }
 *   POST /band/align?id=…&name=…      body: a recording of the song (one you have); measured
 *                                     (tools/band-align.py) so the lead sings as it does there,
 *                                     then the song is made again and sung; answers { warnings }
 *                                     as Instagram takes it (H.264 High, yuv420p, constant 30 fps, AAC),
 *                                     about 95 MB at most however long the song
 *   GET  /shows/…                     the songs' files, served here: Vite doesn't watch public/shows
 *                                     (vite.config.ts), so it wouldn't know of a song made since it started
 */
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

const ROOT = process.cwd();
const SHOWS = join(ROOT, "public/shows");
const BUN = process.versions.bun ? process.execPath : "bun";
const TYPES: Record<string, string> = { ".json": "application/json", ".wav": "audio/wav", ".mp4": "video/mp4", ".mid": "audio/midi", ".jpg": "image/jpeg" };

function band(args: string[]): Promise<unknown> {
  return new Promise((ok, fail) =>
    execFile(BUN, ["tools/band.ts", ...args], { cwd: ROOT, maxBuffer: 1 << 26 }, (err, out, stderr) => (err ? fail(new Error(stderr.trim() || err.message)) : ok(JSON.parse(out)))),
  );
}

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((ok, fail) => execFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], (err, _out, stderr) => (err ? fail(new Error(stderr.trim() || err.message)) : ok())));
}

function body(req: IncomingMessage): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

/**
 * The songs in public/shows: each with how many parts it has and, if it has a video, a frame of its
 * newest one (made from the video the first time it's asked for, kept beside it as .jpg).
 */
async function songs(): Promise<{ id: string; title: string; parts: number; poster?: string }[]> {
  await mkdir(SHOWS, { recursive: true });
  const list = [];
  for (const id of (await readdir(SHOWS)).sort()) {
    const file = join(SHOWS, id, "song.json");
    if (!(await exists(file))) continue;
    const song = JSON.parse(await readFile(file, "utf8")) as { title?: string; parts?: unknown[] };
    const newest = (await videos(id))[0];
    const poster = newest && (await posterOf(id, newest.name));
    list.push({ id, title: song.title ?? id, parts: song.parts?.length ?? 0, ...(poster ? { poster } : {}) });
  }
  return list;
}

/** a frame from a third of the way into a song's video, small, for its card: where the page can fetch it */
async function posterOf(id: string, name: string): Promise<string | undefined> {
  const video = join(SHOWS, id, "videos", name);
  const jpg = video.replace(/\.mp4$/, ".jpg");
  if (!(await exists(jpg))) {
    const seconds = await new Promise<number>((ok) =>
      execFile("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video], (err, text) => ok(err ? 0 : Number(text) || 0)),
    );
    await ffmpeg(["-ss", (seconds / 3).toFixed(1), "-i", video, "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "4", jpg]).catch(() => {});
  }
  return (await exists(jpg)) ? "/shows/" + id + "/videos/" + name.replace(/\.mp4$/, ".jpg") : undefined;
}

const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";

/**
 * MIDI files on midis101.com (newer songs than bitmidi.com has): each found page's file, named from
 * its address ("94713-taylor-swift-shake-it-off" → "taylor swift shake it off"). Its downloads want
 * the song's page as the referrer, so `referer` comes with each.
 */
async function searchMidis101(q: string): Promise<{ name: string; url: string; referer: string }[]> {
  const r = await fetch("https://www.midis101.com/search/" + encodeURIComponent(q).replace(/%20/g, "+"), { headers: { "User-Agent": BROWSER } }).catch(() => null);
  if (!r?.ok) return [];
  const pages = [...new Set([...(await r.text()).matchAll(/href="\/free-midi\/(\d+-[\w-]+)"/g)].map((m) => m[1]))];
  return pages.map((page) => ({
    name: page.replace(/^\d+-/, "").replace(/-/g, " ") + ".mid",
    url: "https://www.midis101.com/download/" + page,
    referer: "https://www.midis101.com/free-midi/" + page,
  }));
}

async function search(q: string): Promise<{ name: string; url: string }[]> {
  const r = await fetch("https://bitmidi.com/api/midi/search?page=0&q=" + encodeURIComponent(q));
  if (!r.ok) throw new Error("bitmidi.com search failed: " + r.status);
  const found = (await r.json()) as { result: { results: { name: string; downloadUrl: string }[] } };
  return found.result.results.map((m) => ({ name: m.name, url: "https://bitmidi.com" + m.downloadUrl }));
}

/** a new folder name for a song: its title, made unique */
async function newId(title: string): Promise<string> {
  const base = title.toLowerCase().replace(/\.(mid|midi|kar)$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "song";
  let id = base;
  for (let n = 2; await exists(join(SHOWS, id)); n++) id = base + "-" + n;
  return id;
}

/** what a long job is doing now, for the page to show while it waits */
type Say = (step: string) => void;

/** A song from MIDI bytes (and another file's lyrics, if it has none): a new folder, its parts made and sung. */
async function importBytes(bytes: Buffer, title: string, q: URLSearchParams, say: Say, source?: string, lyrics?: Buffer): Promise<{ id: string; warnings: string[] }> {
  if (bytes.subarray(0, 4).toString("latin1") !== "MThd") throw new Error("that isn't a MIDI file");
  const id = await newId(title);
  await mkdir(join(SHOWS, id), { recursive: true });
  await writeFile(join(SHOWS, id, "source.mid"), bytes);
  if (lyrics) await writeFile(join(SHOWS, id, "lyrics.mid"), lyrics);
  say("Making the parts and fitting the words");
  // a song without lyrics in its files looks them up by what was asked for (or the file's title)
  const options = ["--title", title, "--start", q.get("start") || "0", "--length", q.get("length") || "0", "--harmonies", q.get("harmonies") || "0", "--lyrics-search", q.get("lyrics") || q.get("q") || title, "--singers", q.get("singers") || "auto"];
  let imported = (await band(["import", id, ...options, ...(source ? ["--source", source] : [])])) as { id: string; warnings: string[]; borrowed?: number };
  // lyrics that mostly didn't land on this file's melody (often another song of the same name): the
  // file is sung without them
  if (lyrics && (imported.borrowed ?? 0) < 0.58) {
    await rm(join(SHOWS, id, "lyrics.mid"), { force: true });
    const lender = (source ?? "").replace(/^.*, with the lyrics of /, "");
    imported = (await band(["import", id, ...options, "--source", (source ?? "").replace(/, with the lyrics of .*$/, "")])) as typeof imported;
    imported.warnings.push("The lyrics of " + (lender || "the karaoke file") + " didn't match this melody, so the voices sing without words.");
  }
  return { id, warnings: [...imported.warnings, ...(await sing(id, say))] };
}

/** A song's parts sung; a part that won't sing is reported, and the song still opens to fix it. */
async function sing(id: string, say: Say): Promise<string[]> {
  const song = JSON.parse(await readFile(join(SHOWS, id, "song.json"), "utf8")) as { parts: unknown[] };
  say("Singing " + song.parts.length + " parts");
  try {
    await band(["render", id]);
    return [];
  } catch (e) {
    return [e instanceof Error ? e.message : String(e)];
  }
}

async function importSong(req: IncomingMessage, q: URLSearchParams, say: Say): Promise<unknown> {
  const url = q.get("url");
  if (url && !/^https?:\/\//.test(url)) throw new Error("a MIDI link must start with http:// or https://");
  say(url ? "Fetching the MIDI file" : "Reading the MIDI file");
  const r = url ? await fetch(url) : null;
  if (r && !r.ok) throw new Error(url + ": " + r.status);
  const bytes = r ? Buffer.from(await r.arrayBuffer()) : await body(req);
  return importBytes(bytes, (q.get("title") || "Song").replace(/\.(mid|midi|kar)$/i, ""), q, say, url ?? undefined);
}

/** a MIDI file found for a song: where it is, and how good it is to sing (bitmidi's pick) */
type Found = { name: string; url: string; referer?: string; site: string; summary?: string; arrangement?: number };

function fetchMidi(m: Found): Promise<Response | null> {
  return fetch(m.url, { headers: { "User-Agent": BROWSER, ...(m.referer ? { Referer: m.referer } : {}) } }).catch(() => null);
}

/**
 * The song asked for by name ("Elenore", or "Elenore by the Turtles": the artist helps find the
 * words): of the MIDI files found for it, the best arrangement (its voice tracks count most) made
 * into a band, with the lyrics of the best file that has them if it has none. The files found are
 * kept in the song's found.json, best first, to try another from its page.
 */
async function makeSong(q: URLSearchParams, say: Say): Promise<unknown> {
  const [name, artist] = (q.get("q") ?? "").split(/\s+by\s+/i).map((s) => s.trim());
  if (!name) throw new Error("name a song");
  say("Looking for MIDI files of " + JSON.stringify(name) + " on bitmidi.com and midis101.com");
  // the files named for the song on both sites (the others the searches turn up are other songs), less
  // parodies: Bohemian Rhapsody's "Bohemian Curry" has karaoke lyrics too, other words to the tune
  const named = (m: { name: string }) => namesSong(m.name, name) && !/parod/i.test(m.name);
  const [bitmidi, midis101] = await Promise.all([search(name).catch(() => []), searchMidis101(name)]);
  const found: Found[] = [
    ...bitmidi.filter(named).slice(0, 10).map((m) => ({ ...m, site: "bitmidi.com" })),
    ...midis101.filter(named).slice(0, 6).map((m) => ({ ...m, site: "midis101.com" })),
  ];
  if (!found.length) throw new Error("no MIDI file named for " + JSON.stringify(name) + " on bitmidi.com or midis101.com: try another spelling, or open a MIDI file yourself");
  say("Comparing " + found.length + " MIDI file" + (found.length > 1 ? "s" : ""));
  const dir = await mkdtemp(join(tmpdir(), "band-"));
  try {
    await Promise.all(
      found.map(async (m, i) => {
        const r = await fetchMidi(m);
        if (r?.ok) await writeFile(join(dir, i + ".mid"), Buffer.from(await r.arrayBuffer()));
      }),
    );
    const rated = (await band(["pick", dir])) as { file: string; score: number; arrangement: number; lyrics: boolean; summary: string }[];
    if (!rated.length) throw new Error("none of the MIDI files found for " + JSON.stringify(name) + " could be read");
    // a file with its own lyrics times every syllable on its tune (borrowed lyrics fit another file's
    // tune, and often don't): it's taken if it plays two thirds as much as the fullest arrangement
    const fullest = rated.reduce((a, b) => (b.arrangement > a.arrangement ? b : a));
    const sung = rated.filter((r) => r.lyrics && r.arrangement >= (2 / 3) * fullest.arrangement).sort((a, b) => b.arrangement - a.arrangement)[0];
    const arrangement = sung ?? fullest;
    const words = arrangement.lyrics ? undefined : rated.find((r) => r.lyrics);
    const describe = (r: { file: string; summary: string }) => found[Number(r.file.split(".")[0])].name + " (" + r.summary + ")";
    const site = (r: { file: string }) => found[Number(r.file.split(".")[0])].site;
    const source = describe(arrangement) + " from " + site(arrangement) + (words ? ", with the lyrics of " + describe(words) : "");
    say("Using " + describe(arrangement));
    const asked = new URLSearchParams(q);
    asked.set("lyrics", [name, artist].filter(Boolean).join(" "));
    const made = await importBytes(await readFile(join(dir, arrangement.file)), name, asked, say, source, words ? await readFile(join(dir, words.file)) : undefined);
    const ranked = [...rated].sort((a, b) => b.arrangement - a.arrangement).map((r) => ({ ...found[Number(r.file.split(".")[0])], summary: r.summary, arrangement: r.arrangement }));
    await writeFile(join(SHOWS, made.id, "found.json"), JSON.stringify(ranked, null, 2) + "\n");
    return made;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The song made again from another of the MIDI files found for it (found.json's index): what was
 * chosen for the old file's tracks doesn't fit the new one's, so only how it was made carries over.
 */
async function useFile(id: string, index: number, say: Say): Promise<unknown> {
  const dir = join(SHOWS, id);
  const found = JSON.parse(await readFile(join(dir, "found.json"), "utf8")) as Found[];
  const m = found[index];
  if (!m) throw new Error("no such file found for this song");
  say("Fetching " + m.name);
  const r = await fetchMidi(m);
  if (!r?.ok) throw new Error(m.name + " couldn't be fetched from " + m.site);
  const bytes = Buffer.from(await r.arrayBuffer());
  if (bytes.subarray(0, 4).toString("latin1") !== "MThd") throw new Error(m.name + " isn't a MIDI file");
  await writeFile(join(dir, "source.mid"), bytes);
  await rm(join(dir, "lyrics.mid"), { force: true });
  await rm(join(dir, "recording.json"), { force: true });
  say("Making the parts and fitting the words");
  const made = (await band(["import", id, "--fresh", "--source", m.name + " (" + (m.summary ?? "") + ") from " + m.site])) as { warnings: string[] };
  return { id, warnings: [...made.warnings, ...(await sing(id, say))] };
}

/** The song made again from its file with what the page says its tracks are, then sung. */
async function rearrange(req: IncomingMessage, id: string, say: Say): Promise<unknown> {
  await writeFile(join(SHOWS, id, "song.json"), JSON.stringify(JSON.parse((await body(req)).toString()), null, 2) + "\n");
  say("Making the parts again");
  const made = (await band(["import", id])) as { warnings: string[] };
  return { id, warnings: [...made.warnings, ...(await sing(id, say))] };
}

/** a song's videos, newest first, with their sizes (bytes) */
async function videos(id: string): Promise<{ name: string; url: string; bytes: number }[]> {
  const dir = join(SHOWS, id, "videos");
  const names = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".mp4"));
  const list = await Promise.all(names.map(async (name) => ({ name, url: "/shows/" + id + "/videos/" + name, ...(await stat(join(dir, name)).then((s) => ({ bytes: s.size, time: s.mtimeMs }))) })));
  return list.sort((a, b) => b.time - a.time).map(({ name, url, bytes }) => ({ name, url, bytes }));
}

/** A song's video shown in the Finder (the dev server runs on the Mac the page is on). */
async function reveal(id: string, name: string): Promise<unknown> {
  const file = join(SHOWS, id, "videos", name);
  if (!(await exists(file))) throw new Error("no such video");
  await new Promise<void>((ok, fail) => execFile("open", ["-R", file], (err) => (err ? fail(err) : ok())));
  return {};
}

/** the largest a clip should be (bytes): what can be sent and posted without trouble */
const CLIP_BYTES = 95e6;

/** the mix's level before its limiter, as the page plays it (BandPage MASTER) */
const MASTER = 0.45;

/**
 * H.264 within CLIP_BYTES over `seconds`, as Instagram, TikTok and Shorts take it: video-range
 * yuv420p, constant `fps`, AAC. A live recording (`fullRange`) is full-range, so it's brought into
 * video range; a clip made frame by frame is in video range already (squeezed again, black goes grey).
 */
function postable(seconds: number, fps: number, fullRange: boolean): string[] {
  // the video's bitrate is what the size allows over the clip's length, less the sound's 192 kbit/s
  const kbps = Math.max(1500, Math.min(fps > 30 ? 14000 : 8000, Math.floor((CLIP_BYTES * 8) / seconds / 1000) - 192));
  return ["-vf", fullRange ? "scale=in_range=pc:out_range=tv,format=yuv420p" : "format=yuv420p", "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-c:v", "libx264", "-profile:v", "high", "-r", String(fps), "-fps_mode", "cfr", "-preset", "medium",
    "-b:v", kbps + "k", "-maxrate", Math.round(kbps * 1.3) + "k", "-bufsize", kbps * 2 + "k",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart"];
}

/**
 * A clip made into a video for posting; answers where the page can fetch it. One made frame by frame
 * (`fps` given) comes without sound: the parts' tracks are mixed under it at `gains` (as the page
 * mixes them, then limited and brought to -14 LUFS, the loudness the apps play at). One recorded live
 * has its sound, and a variable frame rate the remake makes constant at 30 fps.
 */
async function video(req: IncomingMessage, id: string, name: string, q: URLSearchParams): Promise<{ url: string }> {
  const dir = join(SHOWS, id, "videos");
  await mkdir(dir, { recursive: true });
  const raw = join(dir, name + ".recorded");
  const out = join(dir, name + ".mp4");
  // a video made again under the same name gets a new frame for its card
  await rm(join(dir, name + ".jpg"), { force: true });
  await writeFile(raw, await body(req));
  try {
    const fps = Number(q.get("fps"));
    if (fps > 0) {
      const seconds = Number(q.get("frames")) / fps;
      const gains = (q.get("gains") ?? "").split(",").map(Number);
      const show = JSON.parse(await readFile(join(SHOWS, id, "show.json"), "utf8")) as { voices: { audio: string }[] };
      const tracks = show.voices.flatMap((v) => ["-i", join(SHOWS, id, v.audio)]);
      const levels = show.voices.map((_, i) => "[" + (i + 1) + ":a]volume=" + (Number.isFinite(gains[i]) ? gains[i] : 1) * MASTER + "[a" + i + "]");
      const mix = show.voices.map((_, i) => "[a" + i + "]").join("") + "amix=inputs=" + show.voices.length + ":normalize=0:duration=longest,alimiter=limit=0.9,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[mix]";
      // the mix goes in the filter graph; the picture is only re-encoded
      const graph = levels.join(";") + ";" + mix;
      await ffmpeg(["-r", String(fps), "-f", "h264", "-i", raw, ...tracks, "-filter_complex", graph, "-map", "0:v", "-map", "[mix]", "-t", seconds.toFixed(3), ...postable(seconds, fps, false), out]);
    } else {
      const seconds = await new Promise<number>((ok, fail) =>
        execFile("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", raw], (err, text) => (err ? fail(err) : ok(Number(text) || 60))),
      );
      await ffmpeg(["-i", raw, ...postable(seconds, 30, true), out]);
    }
  } finally {
    await rm(raw, { force: true });
  }
  return { url: "/shows/" + id + "/videos/" + name + ".mp4" };
}

const ALIGN_PYTHON = join(process.env.HOME ?? "", ".cache/chimera-band/.venv/bin/python");

/**
 * A recording of the song measured, and the song made from it again: the recording is kept beside the
 * song (gitignored, as the song is), its stems in recording/, the measurements in recording.json.
 */
async function align(req: IncomingMessage, id: string, name: string): Promise<unknown> {
  const dir = join(SHOWS, id);
  if (!(await exists(join(dir, "timed-lyrics.json")))) throw new Error("this song has no timed lyrics to match the recording's words against");
  if (!(await exists(ALIGN_PYTHON))) throw new Error("matching a recording needs its tools: run tools/band-align-setup.sh");
  const ext = (name.match(/\.(mp3|m4a|wav|aiff?|flac|aac|ogg)$/i)?.[1] ?? "mp3").toLowerCase();
  const recording = join(dir, "recording." + ext);
  await writeFile(recording, await body(req));
  await new Promise<void>((ok, fail) =>
    execFile(ALIGN_PYTHON, ["tools/band-align.py", recording, join(dir, "source.mid"), join(dir, "timed-lyrics.json"), join(dir, "recording.json"), "--work", join(dir, "recording")], { cwd: ROOT, maxBuffer: 1 << 26 }, (err, _out, stderr) =>
      err ? fail(new Error(stderr.trim().split("\n").slice(-3).join(" ") || err.message)) : ok(),
    ),
  );
  const song = JSON.parse(await readFile(join(dir, "song.json"), "utf8")) as { title: string; source?: string };
  const imported = (await band(["import", id, "--title", song.title, "--source", (song.source ?? "").replace(/; words from .*$/, "") + "; timed from your recording"])) as { warnings: string[] };
  await band(["render", id]);
  return imported;
}

/**
 * Ten seconds of the record from where the lead first sings, 0.6 s of silence, then the same ten
 * seconds as the heads sing them (the parts mixed at their song.json volumes, as the page plays them):
 * to hear at once how near the band is before making a video. The heads' tracks start 0.3 s in (t0).
 */
async function compare(id: string): Promise<{ url: string }> {
  const dir = join(SHOWS, id);
  const recording = (await readdir(dir)).find((f) => /^recording\.\w+$/.test(f) && !f.endsWith(".json"));
  if (!recording) throw new Error("this song has no recording to compare with");
  const show = JSON.parse(await readFile(join(dir, "show.json"), "utf8")) as { voices: { audio: string }[] };
  const song = JSON.parse(await readFile(join(dir, "song.json"), "utf8")) as { bpm: number; parts: { gain?: number; notes?: string }[] };
  // where the lead first sings: its first note, in seconds
  const first = (song.parts[0].notes ?? "").split(/[\s|]+/).filter(Boolean);
  let beats = 0;
  for (const tok of first) {
    if (!tok.startsWith("r:")) break;
    beats += Number(tok.slice(2));
  }
  const from = Math.max(0, (beats * 60) / song.bpm - 0.5);
  await mkdir(join(dir, "videos"), { recursive: true });
  const out = join(dir, "videos", "compare.mp3");
  const tracks = show.voices.flatMap((v) => ["-i", join(dir, v.audio)]);
  const n = show.voices.length;
  const levels = show.voices.map((_, i) => "[" + (i + 1) + ":a]volume=" + (song.parts[i]?.gain ?? 1) * MASTER + "[v" + i + "]").join(";");
  const graph =
    "[0:a]atrim=" + from + ":" + (from + 10) + ",asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,loudnorm=I=-16[rec];" +
    levels + ";" + show.voices.map((_, i) => "[v" + i + "]").join("") + "amix=inputs=" + n + ":normalize=0,atrim=" + (from + 0.3) + ":" + (from + 10.3) +
    ",asetpts=PTS-STARTPTS,alimiter=limit=0.9,aresample=48000,aformat=channel_layouts=stereo,loudnorm=I=-16[band];" +
    "anullsrc=r=48000:cl=stereo,atrim=0:0.6[gap];[rec][gap][band]concat=n=3:v=0:a=1[out]";
  await ffmpeg(["-i", join(dir, recording), ...tracks, "-filter_complex", graph, "-map", "[out]", "-b:a", "192k", out]);
  return { url: "/shows/" + id + "/videos/compare.mp3" };
}

/**
 * An a cappella band from a recording the user has, every part measured from it: a new song folder,
 * its timed lyrics found by the song's name (the lead's words come from them), the recording measured
 * (tools/band-stems.py), the parts made (tools/recording-to-band.ts) and sung, and the A/B made.
 */
async function acappella(req: IncomingMessage, q: URLSearchParams): Promise<unknown> {
  if (!(await exists(ALIGN_PYTHON))) throw new Error("making a song from a recording needs its tools: run tools/band-align-setup.sh");
  const title = (q.get("title") || "Song").trim();
  const ext = ((q.get("name") ?? "").match(/\.(mp3|m4a|wav|aiff?|flac|aac|ogg)$/i)?.[1] ?? "mp3").toLowerCase();
  const id = await newId(title);
  const dir = join(SHOWS, id);
  await mkdir(dir, { recursive: true });
  const recording = join(dir, "recording." + ext);
  await writeFile(recording, await body(req));
  const seconds = await new Promise<number>((ok, fail) =>
    execFile("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", recording], (err, text) => (err ? fail(new Error("that isn't an audio file ffmpeg can read")) : ok(Number(text)))),
  );
  await band(["lyrics", id, "--search", title, "--seconds", String(seconds)]);
  await new Promise<void>((ok, fail) =>
    execFile(ALIGN_PYTHON, ["tools/band-stems.py", recording, join(dir, "timed-lyrics.json"), join(dir, "stems.json"), "--work", join(dir, "recording")], { cwd: ROOT, maxBuffer: 1 << 26 }, (err, _out, stderr) =>
      err ? fail(new Error(stderr.trim().split("\n").slice(-3).join(" ") || err.message)) : ok(),
    ),
  );
  const made = (await band(["acappella", id, "--title", title])) as { warnings: string[] };
  await band(["render", id]);
  return { id, warnings: made.warnings, compare: (await compare(id)).url };
}

export function bandRoutes(): Plugin {
  const busy = new Set<string>();
  return {
    name: "band-routes",
    configureServer(server) {
      server.middlewares.use("/shows", (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
        if (path.includes("..")) return next();
        const file = join(SHOWS, path);
        stat(file).then(
          (s) => {
            if (!s.isFile()) return next();
            res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
            res.setHeader("Content-Length", s.size);
            res.setHeader("Cache-Control", "no-store");
            createReadStream(file).pipe(res);
          },
          () => next(),
        );
      });
      server.middlewares.use("/band", (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? "/", "http://x");
        const q = url.searchParams;
        const answer = (status: number, data: unknown) => {
          res.statusCode = status;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(data));
        };
        const run = (work: Promise<unknown>) => work.then((data) => answer(200, data), (e: unknown) => answer(400, { error: e instanceof Error ? e.message : String(e) }));
        // a long job answers a line of JSON for each step it takes ({ step }), then its result (or { error })
        const steps = (work: (say: Say) => Promise<unknown>) => {
          res.setHeader("Content-Type", "application/x-ndjson");
          const line = (data: unknown) => res.write(JSON.stringify(data) + "\n");
          work((step) => line({ step })).then(line, (e: unknown) => line({ error: e instanceof Error ? e.message : String(e) })).finally(() => res.end());
        };
        const id = q.get("id") ?? "";
        if (req.method === "GET" && url.pathname === "/songs") return run(songs());
        if (req.method === "GET" && url.pathname === "/search") return run(search(q.get("q") ?? ""));
        if (req.method === "POST" && url.pathname === "/import") return steps((say) => importSong(req, q, say));
        if (req.method === "POST" && url.pathname === "/make") return steps((say) => makeSong(q, say));
        if (req.method === "POST" && url.pathname === "/use-file" && /^[\w-]+$/.test(id)) return steps((say) => useFile(id, Number(q.get("index")), say));
        if (req.method === "POST" && url.pathname === "/rearrange" && /^[\w-]+$/.test(id)) return steps((say) => rearrange(req, id, say));
        if (req.method === "GET" && url.pathname === "/videos" && /^[\w-]+$/.test(id)) return run(videos(id));
        if (req.method === "POST" && url.pathname === "/reveal" && /^[\w-]+$/.test(id) && /^[\w.-]+\.mp4$/.test(q.get("name") ?? "")) return run(reveal(id, q.get("name")!));
        if (req.method === "POST" && url.pathname === "/acappella") return run(acappella(req, q));
        if (req.method === "POST" && url.pathname === "/compare" && /^[\w-]+$/.test(id)) return run(compare(id));
        if (req.method === "POST" && url.pathname === "/align" && /^[\w-]+$/.test(id)) return run(align(req, id, q.get("name") ?? ""));
        if (req.method === "POST" && url.pathname === "/video" && /^[\w-]+$/.test(id) && /^[\w-]+$/.test(q.get("name") ?? "")) return run(video(req, id, q.get("name")!, q));
        if (req.method === "POST" && url.pathname === "/render" && /^[\w-]+$/.test(id)) {
          if (busy.has(id)) return answer(409, { error: "already rendering this song" });
          busy.add(id);
          return run(
            body(req)
              .then((song) => writeFile(join(SHOWS, id, "song.json"), JSON.stringify(JSON.parse(song.toString()), null, 2) + "\n"))
              .then(() => band(["render", id])),
          ).finally(() => busy.delete(id));
        }
        answer(404, { error: "no such band route" });
      });
    },
  };
}
/**
 * Whether a file found for a song is that song: its name has every word asked for, as many times
 * (so "monday monday" isn't "Manic Monday"), a word matching one it starts or is started by
 * ("dreamin", "dreaming"); "the", "a", "an", "and", "of" aside.
 */
function namesSong(file: string, asked: string): boolean {
  const words = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !["the", "a", "an", "and", "of", "by"].includes(w));
  const have = words(file.replace(/\.(mid|midi|kar)$/i, ""));
  return words(asked).every((w) => {
    const i = have.findIndex((h) => h === w || (Math.min(h.length, w.length) >= 4 && (h.startsWith(w) || w.startsWith(h))));
    return i >= 0 && have.splice(i, 1).length > 0;
  });
}

