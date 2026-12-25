#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { signOut } from './auth.js';
import { run } from './export.js';
import { Loom, LoomError, connect } from './loom.js';
import { day, pickSite } from './options.js';
import { clock } from './transcript.js';

const HELP = `Bulk download your own Loom videos and transcripts.

  loom-bulk-download                    download everything you own into ./loom-library
  loom-bulk-download --limit 3          try it on your three newest recordings first
  loom-bulk-download list               show what would be downloaded, and download nothing
  loom-bulk-download sign-out           forget the sign-in on this computer

  -o, --out <folder>      where to save (default: ./loom-library)
      --since <date>      only recordings made on or after this day, for example 2026-01-31
      --until <date>      only recordings made on or before this day
      --limit <number>    stop after this many recordings
      --no-video          transcripts and details only
      --no-transcript     videos only
      --site <name>       which Atlassian site, if you belong to several
  -h, --help              show this text

Stop any time with Ctrl-C. Running it again carries on where it stopped.`;

async function main(argv) {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o', default: 'loom-library' },
      since: { type: 'string' },
      until: { type: 'string' },
      limit: { type: 'string' },
      site: { type: 'string' },
      'no-video': { type: 'boolean' },
      'no-transcript': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command = 'download', ...extra] = positionals;
  if (o.help || command === 'help') return console.log(HELP);
  if (!['download', 'list', 'sign-out'].includes(command) || extra.length) throw new LoomError(`I don't know "${positionals.join(' ')}". Try --help.`);
  if (command === 'sign-out') {
    await signOut();
    return console.log('Signed out on this computer. To withdraw the permission too, remove loom-bulk-download under Connected apps in your Atlassian account.');
  }
  const limit = o.limit === undefined ? Infinity : Number(o.limit);
  if (!(limit > 0) || (limit !== Infinity && !Number.isInteger(limit))) throw new LoomError('--limit needs a whole number above 0.');
  if (o['no-video'] && o['no-transcript']) throw new LoomError('--no-video and --no-transcript together leave nothing to save.');
  const [since, until] = [day(o.since), day(o.until, true)];

  const client = await connect({ server: process.env.LOOM_BULK_DOWNLOAD_SERVER || undefined });
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort()); // finishes the index first; a second Ctrl-C ends it at once
  const loom = new Loom(client, { log: console.error, signal: stop.signal, ...(process.env.LOOM_BULK_DOWNLOAD_PAUSE ? { pause: Number(process.env.LOOM_BULK_DOWNLOAD_PAUSE) } : {}) });
  try {
    const site = pickSite(await loom.sites(), o.site);
    if (command === 'list') {
      let n = 0;
      for await (const r of loom.mine(site.id, { since, until })) {
        console.log(`${(r.createdAt ?? '').slice(0, 10).padEnd(10)}  ${(r.seconds === undefined ? '' : clock(r.seconds)).padStart(7)}  ${r.title}`);
        if (++n >= limit) break;
      }
      return console.error(`\n${n} recording${n === 1 ? '' : 's'} on ${site.name}. Nothing was downloaded.`);
    }
    const dir = resolve(o.out);
    console.log(`Saving from ${site.name} to ${dir}`);
    const tty = process.stdout.isTTY;
    let shown = 0;
    const count = await run(loom, site.id, {
      dir,
      since,
      until,
      limit,
      video: !o['no-video'],
      transcript: !o['no-transcript'],
      signal: stop.signal,
      log: (text) => console.log(tty ? `\r\x1b[2K${text}` : text),
      progress: (r, got, all) => {
        if (!tty || Date.now() - shown < 200) return;
        shown = Date.now();
        process.stdout.write(`\r\x1b[2K  ${all ? `${Math.floor((got / all) * 100)}%` : `${(got / 1e6).toFixed(0)} MB`}  ${r.title.slice(0, 50)}`);
      },
    });
    console.log(`\n${count.stopped ? 'Stopped. Run the same command to carry on. ' : ''}${count.done} saved, ${count.already} already here, ${count.failed} incomplete.`);
    if (count.failed) console.log('index.csv says why for each one. Run the same command again to retry them.');
    console.log(`Open ${resolve(dir, 'index.html')} to browse and search your library.`);
    if (count.failed) process.exitCode = 2;
  } finally {
    await client.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  if (error.name === 'AbortError') return;
  if (error instanceof TypeError && error.message === 'fetch failed') error = new LoomError(`Atlassian could not be reached (${error.cause?.code ?? 'no connection'}). Check the internet connection, and whether your network allows mcp.atlassian.com.`);
  const expected = error instanceof LoomError || String(error.code).startsWith('ERR_PARSE_ARGS');
  console.error(`\n${expected ? error.message : (error.stack ?? error)}`);
  process.exitCode = 1;
});
