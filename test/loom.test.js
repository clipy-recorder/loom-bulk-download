import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrowserSignIn, SCOPES } from '../src/auth.js';
import { download, fileName, run } from '../src/export.js';
import { ALLOWED_TOOLS, Loom, connect } from '../src/loom.js';
import { day, pickSite } from '../src/options.js';
import { page } from '../src/site.js';
import { toText, toVtt, transcriptLines } from '../src/transcript.js';
import { SITE, fakeAtlassian, library } from './fake-atlassian.js';

const temp = () => mkdtemp(join(tmpdir(), 'lbd-'));
const env = { ATLASSIAN_EMAIL: 'a@example.com', ATLASSIAN_API_TOKEN: 'good-api-token' };
const quiet = () => {};

async function setup(t, options) {
  const fake = await fakeAtlassian(options);
  const client = await connect({ server: fake.server, env });
  const waits = [];
  const loom = new Loom(client, { pause: 0, wait: async (ms) => void waits.push(ms) });
  t.after(async () => (await client.close(), await fake.close()));
  return { fake, loom, waits, dir: await temp() };
}
const all = async (iterable) => {
  const out = [];
  for await (const x of iterable) out.push(x);
  return out;
};

test('browser sign-in asks for read access only, keeps the sign-in private, and is reused', async (t) => {
  const fake = await fakeAtlassian();
  t.after(() => fake.close());
  const file = join(await temp(), 'nested', 'auth.json');
  const signIn = () => BrowserSignIn.create({ file, log: quiet, open: (url) => void fetch(url), timeoutMs: 5000 });
  await (await connect({ server: fake.server, env: {}, signIn: await signIn() })).close();
  assert.deepEqual(fake.seen.authorized[0].scope.split(' ').sort(), [...SCOPES].sort());
  assert.deepEqual(fake.seen.registered[0].scope.split(' ').sort(), [...SCOPES].sort());
  assert.match(fake.seen.registered[0].redirect_uris[0], /^http:\/\/localhost:\d+\/callback$/);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  await (await connect({ server: fake.server, env: {}, signIn: await signIn() })).close();
  assert.equal(fake.seen.authorized.length, 1, 'the second run did not ask again');
  fake.expireTokens();
  await (await connect({ server: fake.server, env: {}, signIn: await signIn() })).close();
  assert.equal(fake.seen.refreshed, 1);
  assert.equal(fake.seen.authorized.length, 1, 'an expired token was refreshed quietly');
});

test('a callback with the wrong state is refused, and waiting ends', async (t) => {
  const fake = await fakeAtlassian();
  t.after(() => fake.close());
  let status;
  const signIn = await BrowserSignIn.create({
    file: join(await temp(), 'a.json'),
    log: quiet,
    timeoutMs: 400,
    open: async (url) => {
      const back = new URL(url).searchParams.get('redirect_uri');
      status = (await fetch(`${back}?code=stolen&state=wrong`)).status;
    },
  });
  await assert.rejects(connect({ server: fake.server, env: {}, signIn }), /Nobody finished the sign-in/);
  assert.equal(status, 400);
});

test('only the four read-only tools can be called', async (t) => {
  const { loom, fake } = await setup(t);
  assert.deepEqual(ALLOWED_TOOLS.filter((n) => !/^(get|list)/.test(n)), []);
  await assert.rejects(loom.call('updateLoomObjectVisibility', {}), /read-only/);
  assert.equal(fake.seen.tools.length, 0);
});

test('lists every recording once although pages are short and offsets skip', async (t) => {
  const { loom, fake } = await setup(t, { videos: library(200) });
  const got = await all(loom.mine(SITE));
  assert.deepEqual(got.map((r) => r.title), fake.videos.map((v) => v.title));
  assert.ok(fake.seen.tools.every((c) => c.args.scope === 'MINE'));
});

test('lists recordings that share one timestamp, and goes past an empty page', async (t) => {
  const { loom } = await setup(t, { videos: library(60, { sameTime: 40 }), pageSize: 25 });
  assert.equal((await all(loom.mine(SITE))).length, 60);
  let empty = 0;
  const second = await setup(t, { videos: library(5), onTool: (name) => (name === 'listLoomObjects' && empty++ < 1 ? { items: [], hasNextPage: true, nextOffset: 0 } : undefined) });
  assert.equal((await all(second.loom.mine(SITE))).length, 5);
});

test('says so when the list never ends', async (t) => {
  const { loom } = await setup(t, { onTool: (name, args) => (name === 'listLoomObjects' ? { items: [], hasNextPage: true, nextOffset: (args.offset ?? 0) + 25 } : undefined) });
  await assert.rejects(all(loom.mine(SITE)), /nothing new after 0 recordings/);
});

test('saves videos, transcripts, details and an index, then has nothing left to do', async (t) => {
  const { loom, fake, waits, dir } = await setup(t, { videos: library(7) });
  const first = await run(loom, SITE, { dir, log: quiet });
  assert.deepEqual(first, { found: 7, done: 7, already: 0, failed: 0 });
  const files = await readdir(join(dir, 'videos'));
  assert.equal(files.length, 7 * 4);
  assert.ok(!files.some((f) => f.endsWith('.part')));
  assert.ok(waits.includes(7000), 'waited as long as Loom asked while it prepared a file');
  const name = fileName({ title: 'Recording 0', createdAt: fake.videos[0].createdAt, id: fake.videos[0].url.split('/').at(-1) });
  assert.match(await readFile(join(dir, 'videos', `${name}.vtt`), 'utf8'), /00:00:01\.000 --> 00:00:02\.500\n<v Asha>Hello &lt;there&gt; &amp; welcome[\s\S]*00:01:01\.000 --> [\s\S]*Second page/);
  assert.match(await readFile(join(dir, 'videos', `${name}.txt`), 'utf8'), /^\[00:01\] Asha: Hello <there> & welcome\n\[01:01\] Second page\n$/);
  assert.equal((await readFile(join(dir, 'share-links.csv'), 'utf8')).trim().split('\n').length, 7);
  assert.equal((await readFile(join(dir, 'index.csv'), 'utf8')).trim().split('\r\n').length, 8);
  const before = fake.seen.tools.length;
  assert.deepEqual(await run(loom, SITE, { dir, log: quiet }), { found: 7, done: 0, already: 7, failed: 0 });
  assert.ok(fake.seen.tools.slice(before).every((c) => c.name === 'listLoomObjects'), 'the second run only listed');
});

test('one refused video is reported and the rest are saved; a rerun retries only that one', async (t) => {
  let refuse = true;
  const videos = library(4);
  const bad = videos[1].ari;
  const { loom, fake, dir } = await setup(t, { videos, onTool: (name, args) => (refuse && name === 'getLoomVideoDownloadUrl' && args.videoAri === bad ? { error: { message: 'Downloads are off for this workspace' } } : undefined) });
  assert.deepEqual(await run(loom, SITE, { dir, log: quiet }), { found: 4, done: 3, already: 0, failed: 1 });
  assert.match(await readFile(join(dir, 'index.csv'), 'utf8'), /Recording 1,.*incomplete,Downloads are off for this workspace/);
  refuse = false;
  const before = fake.seen.tools.length;
  assert.deepEqual(await run(loom, SITE, { dir, log: quiet }), { found: 4, done: 1, already: 3, failed: 0 });
  assert.ok(fake.seen.tools.slice(before).filter((c) => c.name === 'getLoomVideoDownloadUrl').every((c) => c.args.videoAri === bad));
});

test('a cut-off download and an expired link are both tried again with a new link', async (t) => {
  let n = 0;
  const { loom, dir } = await setup(t, {
    videos: library(1),
    onDownload: (url, res) => {
      n++;
      if (n === 1) return res.writeHead(403).end('expired');
      if (n === 2) {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 1000 });
        res.write('short');
        setTimeout(() => res.destroy(), 20);
        return true;
      }
    },
  });
  assert.equal((await run(loom, SITE, { dir, log: quiet })).done, 1);
  assert.equal(n, 3);
  assert.equal((await readdir(join(dir, 'videos'))).filter((f) => f.endsWith('.part')).length, 0);
});

test('an error page is never saved as a video', async (t) => {
  const { loom, dir } = await setup(t, { videos: library(1), onDownload: (_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Sign in</h1>') });
  assert.equal((await run(loom, SITE, { dir, log: quiet })).failed, 1);
  assert.ok(!(await readdir(join(dir, 'videos'))).some((f) => f.endsWith('.mp4')));
  await assert.rejects(download('http://example.com/x.mp4', join(dir, 'x')), /not secure/);
});

test('waits longer each time Loom says it is busy, and paces its calls', async (t) => {
  let n = 0;
  const { loom, waits } = await setup(t, { onTool: (name) => (name === 'getAccessibleAtlassianResources' && n++ < 2 ? { error: '429 Too Many Requests' } : undefined) });
  assert.equal((await loom.sites()).length, 1);
  assert.deepEqual(waits, [5000, 15000]);
  const paced = [];
  const slow = new Loom(loom.client, { pause: 2000, wait: async (ms) => void paced.push(ms) });
  await slow.sites();
  await slow.sites();
  assert.ok(paced.at(-1) > 1500 && paced.at(-1) <= 2000);
});

test('the command works end to end, also through the link npm makes', async (t) => {
  const fake = await fakeAtlassian({ videos: library(3) });
  t.after(() => fake.close());
  const dir = await temp();
  const link = join(dir, 'loom-bulk-download');
  await symlink(fileURLToPath(new URL('../src/cli.js', import.meta.url)), link);
  let extra = {};
  const cli = (...args) =>
    new Promise((ok) => execFile(process.execPath, [link, ...args], { cwd: dir, env: { ...process.env, ...env, LOOM_BULK_DOWNLOAD_SERVER: fake.server, LOOM_BULK_DOWNLOAD_PAUSE: '0', ...extra } }, (error, out, err) => ok({ code: error?.code ?? 0, out, err })));
  const listed = await cli('list');
  assert.match(listed.out, /2026-11-30\s+01:00\s+Recording 0/);
  assert.match(listed.err, /3 recordings on site0\. Nothing was downloaded/);
  assert.match((await cli('--no-video', '--limit', '1')).out, /1 saved, 0 already here, 0 incomplete/);
  assert.equal((await cli('--limit', 'x')).code, 1);
  assert.match((await cli('--since', 'yesterdayish')).err, /not a date/);
  assert.match((await cli('--nope')).err, /Unknown option/);
  assert.match((await cli('--help')).out, /Bulk download your own Loom videos/);
  extra = { LOOM_BULK_DOWNLOAD_SERVER: 'http://localhost:9/v2/mcp', ATLASSIAN_API_TOKEN: '', LOOM_BULK_DOWNLOAD_AUTH: join(dir, 'auth.json') };
  const offline = await cli('list');
  assert.match(offline.err, /Atlassian could not be reached/);
  assert.doesNotMatch(offline.err, /    at /);
});

test('chooses a site only when it is clear which one', () => {
  const sites = [{ id: '1', name: 'acme', url: 'https://acme.atlassian.net' }, { id: '2', name: 'beta', url: 'https://beta.atlassian.net' }];
  assert.equal(pickSite(sites, 'Beta').id, '2');
  assert.equal(pickSite(sites, 'acme.atlassian.net').id, '1');
  assert.throws(() => pickSite(sites), /several/);
  assert.throws(() => pickSite([]), /linked to an Atlassian site/);
  assert.ok(day('2026-01-31', true) > day('2026-01-31'));
});

test('file names are safe and spreadsheets do not run titles', async (t) => {
  const name = fileName({ title: '../../a:b*c?"<>|\n.', createdAt: '2026-01-02T00:00:00Z', id: 'ab/../c' });
  assert.equal(name, '2026-01-02 .. .. a b c [abc]');
  assert.ok(Buffer.byteLength(fileName({ title: '👩‍👩‍👧‍👦'.repeat(100), id: 'x' })) < 240);
  const videos = library(1);
  videos[0].title = '=HYPERLINK("http://x")';
  const { loom, dir } = await setup(t, { videos });
  await run(loom, SITE, { dir, log: quiet, video: false });
  assert.match(await readFile(join(dir, 'index.csv'), 'utf8'), /"'=HYPERLINK\(""http:\/\/x""\)"/);
});

test('reads the transcript shapes Loom might send', () => {
  const shape = (transcript, seconds) => transcriptLines([{ transcript }], seconds);
  assert.deepEqual(shape('[0:05] Hi\nplain'), [{ start: 5, text: 'Hi' }, { text: 'plain' }]);
  assert.equal(shape({ status: 'PRESENT', value: { phrases: [{ ts: 90_000, value: 'x' }] } }, 120)[0].start, 90);
  assert.equal(shape({ value: { phrases: [{ ts: 90, value: 'x' }] } }, 120)[0].start, 90);
  assert.equal(shape([{ startTime: '00:01:02.500', text: 'x' }])[0].start, 62.5);
  assert.deepEqual(shape({ status: 'ABSENT' }), []);
  assert.equal(toVtt([{ text: 'no times' }]), null);
  assert.equal(toText([{ text: 'no times' }]), 'no times\n');
});

test('the offline page cannot be broken by a title', () => {
  const html = page([{ title: '</script><script>alert(1)</script> $& $1', text: '' }]);
  assert.equal(html.split('</script>').length, 2);
  assert.ok(html.includes('$& $1'));
});

test('a damaged list is reported, not overwritten', async (t) => {
  const { loom, dir } = await setup(t);
  await writeFile(join(dir, '.loom-bulk-download.json'), '{"videos":');
  await assert.rejects(run(loom, SITE, { dir, log: quiet }), /damaged/);
});

test('a download that hangs is given up and tried again', async (t) => {
  let n = 0;
  const { loom, dir } = await setup(t, {
    videos: library(1),
    onDownload: (_, res) => {
      if (n++) return false;
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 1000 });
      return res.write('and then nothing') || true;
    },
  });
  assert.equal((await run(loom, SITE, { dir, log: quiet, stallMs: 100 })).done, 1);
});

test('Ctrl-C keeps what is saved, writes the index and says how to carry on', { skip: process.platform === 'win32' }, async (t) => {
  let n = 0;
  let child;
  const fake = await fakeAtlassian({
    videos: library(3),
    onDownload: (_, res) => {
      if (n++ < 1) return false;
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 1000 });
      res.write('half');
      setTimeout(() => child.kill('SIGINT'), 50);
      return true;
    },
    onTool: (name, args) => (name === 'getLoomVideoDownloadUrl' ? { status: 'READY', url: `${fake.base}/file/${args.videoAri.split('/').at(-1)}` } : undefined),
  });
  t.after(() => fake.close());
  const dir = await temp();
  child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), '-o', dir], { env: { ...process.env, ...env, LOOM_BULK_DOWNLOAD_SERVER: fake.server, LOOM_BULK_DOWNLOAD_PAUSE: '0' } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  await new Promise((ok) => child.on('close', ok));
  assert.match(out, /Stopped\. Run the same command to carry on\. 1 saved/);
  assert.match(await readFile(join(dir, 'index.csv'), 'utf8'), /Recording 0,.*saved/);
  assert.ok(!(await readdir(join(dir, 'videos'))).some((f) => f.endsWith('.part')));
});
