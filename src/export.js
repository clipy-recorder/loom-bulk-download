// Walks your library and writes one MP4, transcript and details file per recording. Safe to stop and rerun.
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { LoomError } from './loom.js';
import { page } from './site.js';
import { toText, toVtt, transcriptLines } from './transcript.js';

const STATE = '.loom-bulk-download.json';

export function fileName(r) {
  const title = r.title
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let short = [...title].slice(0, 80);
  while (Buffer.byteLength(short.join('')) > 160) short.pop(); // file systems count bytes, and most stop at 255
  short = short.join('').replace(/[. ]+$/, '') || 'Untitled';
  const day = /^\d{4}-\d{2}-\d{2}/.exec(r.createdAt ?? '')?.[0] ?? 'undated';
  const id = r.id.replace(/[^\w-]/g, '').slice(0, 32) || 'no-id';
  return `${day} ${short} [${id}]`;
}

async function writeWhole(path, data) {
  await writeFile(`${path}.part`, data);
  await rename(`${path}.part`, path);
}

const size = (path) => stat(path).then((s) => s.size, () => undefined);

export async function download(link, path, { onBytes = () => {}, signal, stallMs = 60_000 } = {}) {
  if (new URL(link).protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(new URL(link).hostname)) throw new LoomError('Loom gave a download link that is not secure, so it was not used');
  const stall = new AbortController();
  const patience = setTimeout(() => stall.abort(Object.assign(new LoomError('The download stopped moving'), { again: true })), stallMs);
  try {
    return await fetchTo(link, path, onBytes, AbortSignal.any([stall.signal, ...(signal ? [signal] : [])]), () => patience.refresh());
  } finally {
    clearTimeout(patience);
  }
}

async function fetchTo(link, path, onBytes, signal, alive) {
  const response = await fetch(link, { signal });
  if (!response.ok) throw Object.assign(new LoomError(`The download link answered ${response.status}`), { again: true });
  const type = response.headers.get('content-type') ?? '';
  if (/^(text\/|application\/(json|xml))/i.test(type)) throw Object.assign(new LoomError(`The download link gave a ${type.split(';')[0]} page instead of a video`), { again: true });
  // fetch unpacks a compressed body, so its length can only be compared when nothing was compressed
  const expected = response.headers.get('content-encoding') ? 0 : Number(response.headers.get('content-length'));
  let got = 0;
  const count = new Transform({
    transform(chunk, _, done) {
      got += chunk.length;
      alive();
      onBytes(got, expected);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), count, createWriteStream(`${path}.part`), { signal });
  if (!got || (expected && got !== expected)) throw Object.assign(new LoomError(`The download stopped early (${got} of ${expected || '?'} bytes)`), { again: true });
  await rename(`${path}.part`, path);
  return got;
}

const csv = (rows) => rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
function cell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // a title such as "=1+1" must not run as a formula in a spreadsheet
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export class Library {
  static async open(dir) {
    await mkdir(join(dir, 'videos'), { recursive: true });
    const self = new Library();
    self.dir = dir;
    const text = await readFile(join(dir, STATE), 'utf8').catch((e) => (e.code === 'ENOENT' ? '{"videos":{}}' : Promise.reject(e)));
    try {
      self.videos = JSON.parse(text).videos;
    } catch {
      throw new Error(`${join(dir, STATE)} is damaged. Move it away to start the list again; the videos themselves are fine.`);
    }
    return self;
  }
  save() {
    return writeWhole(join(this.dir, STATE), JSON.stringify({ version: 1, videos: this.videos }, null, 1));
  }

  /** index.csv, share-links.csv and index.html, rebuilt from what is on disk. */
  async finish() {
    const all = Object.values(this.videos).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    await writeWhole(
      join(this.dir, 'index.csv'),
      csv([
        ['title', 'created', 'seconds', 'loom_link', 'video_file', 'transcript_file', 'status', 'note'],
        ...all.map((v) => [v.title, v.createdAt, v.seconds && Math.round(v.seconds), v.url, v.video, v.transcript, v.status, v.error]),
      ]),
    );
    await writeWhole(join(this.dir, 'share-links.csv'), all.filter((v) => v.url).map((v) => `${v.url}\n`).join(''));
    const shown = [];
    for (const v of all) {
      const text = v.transcript ? await readFile(join(this.dir, v.transcript.replace(/\.vtt$/, '.txt')), 'utf8').catch(() => '') : '';
      shown.push({ title: v.title, createdAt: v.createdAt, seconds: v.seconds, url: v.url, video: v.video, vtt: /\.vtt$/.test(v.transcript ?? '') ? v.transcript : undefined, text, error: v.error });
    }
    await writeWhole(join(this.dir, 'index.html'), page(shown));
    return all;
  }
}

export async function run(loom, cloudId, { dir, since, until, limit = Infinity, video = true, transcript = true, log = console.log, progress = () => {}, signal, stallMs } = {}) {
  const library = await Library.open(dir);
  const count = { found: 0, done: 0, already: 0, failed: 0 };
  let batch = [];

  const need = async (v) => ({
    video: video && !(v.video && (await size(join(dir, v.video))) === v.bytes),
    transcript: transcript && !v.checkedTranscript,
  });

  const flush = async () => {
    const work = batch;
    batch = [];
    const wantDetails = work.filter((w) => w.need.transcript);
    let details = [];
    if (wantDetails.length) {
      try {
        details = await loom.details(cloudId, wantDetails.map((w) => w.r));
      } catch (error) {
        if (!(error instanceof LoomError)) throw error;
        log(`Transcripts for ${wantDetails.length} recordings could not be read: ${error.message}`);
      }
    }
    for (const w of work) {
      const { r } = w;
      const v = (library.videos[r.key] ??= {});
      Object.assign(v, { title: r.title, createdAt: r.createdAt, seconds: r.seconds, url: r.url });
      v.base ??= join('videos', fileName(r)).replaceAll('\\', '/'); // kept from the first run, so a renamed Loom is not saved twice
      delete v.error;
      const problems = [];

      const pages = details[wantDetails.indexOf(w)];
      if (w.need.transcript) {
        if (pages?.length) {
          await writeWhole(join(dir, `${v.base}.json`), JSON.stringify({ recording: r.raw, details: pages }, null, 2));
          const lines = transcriptLines(pages, r.seconds);
          if (lines.length) {
            await writeWhole(join(dir, `${v.base}.txt`), toText(lines));
            const vtt = toVtt(lines, r.seconds);
            if (vtt) await writeWhole(join(dir, `${v.base}.vtt`), vtt);
            v.transcript = `${v.base}.${vtt ? 'vtt' : 'txt'}`;
          }
          v.checkedTranscript = true;
        } else problems.push('transcript not read');
      }

      if (w.need.video) {
        for (let attempt = 1; ; attempt++) {
          try {
            const link = await loom.downloadUrl(cloudId, r); // asked for right before use, because it expires
            v.bytes = await download(link, join(dir, `${v.base}.mp4`), { signal, stallMs, onBytes: (got, all) => progress(r, got, all) });
            v.video = `${v.base}.mp4`;
            break;
          } catch (error) {
            await rm(join(dir, `${v.base}.mp4.part`), { force: true });
            signal?.throwIfAborted();
            if (['ENOSPC', 'EACCES', 'EROFS'].includes(error.code)) throw error;
            const again = error.again || !(error instanceof LoomError);
            if (again && attempt < 3) continue;
            problems.push(error.message);
            break;
          }
        }
      }

      v.status = problems.length ? 'incomplete' : 'saved';
      if (problems.length) v.error = problems.join('; ');
      count[problems.length ? 'failed' : 'done']++;
      log(`${problems.length ? '✗' : '✓'} ${r.title}${problems.length ? `: ${v.error}` : ''}`);
      await library.save();
    }
  };

  try {
    for await (const r of loom.mine(cloudId, { since, until })) {
      count.found++;
      const needed = await need(library.videos[r.key] ?? {});
      if (needed.video || needed.transcript) batch.push({ r, need: needed });
      else count.already++;
      if (batch.length === 5) await flush();
      if (count.found >= limit) break;
    }
    await flush();
  } catch (error) {
    if (!signal?.aborted) throw error;
    count.stopped = true;
  } finally {
    await library.save();
    await library.finish(); // the index is worth having even after Ctrl-C or an error
  }
  return count;
}
