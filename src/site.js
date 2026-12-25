// index.html: your library as one offline page. No network requests, no tracking.
const DATA = '/*data*/';

export function page(videos) {
  // "<" is escaped so that no title or transcript can close the script tag
  const json = JSON.stringify(videos).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return TEMPLATE.replace(DATA, () => json);
}

const TEMPLATE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>My recordings</title>
<style>
:root { color-scheme: light dark; --line: color-mix(in srgb, currentColor 14%, transparent); --soft: color-mix(in srgb, currentColor 62%, transparent); --hover: color-mix(in srgb, currentColor 6%, transparent); --accent: light-dark(#4b3fd6, #a9a1ff); }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: light-dark(#fff, #16161a); color: light-dark(#1b1b1f, #ececf1); display: grid; grid-template-columns: 22rem 1fr; height: 100dvh; }
aside { border-right: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
header { padding: 1rem; border-bottom: 1px solid var(--line); }
h1 { font-size: 1rem; margin: 0 0 .6rem; }
input { width: 100%; font: inherit; padding: .5rem .7rem; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; }
ol { list-style: none; margin: 0; padding: .4rem; overflow: auto; flex: 1; }
li button { all: unset; box-sizing: border-box; display: block; width: 100%; padding: .55rem .7rem; border-radius: 8px; cursor: pointer; overflow-wrap: anywhere; }
li button:hover { background: var(--hover); }
li button[aria-current=true] { background: var(--hover); box-shadow: inset 3px 0 var(--accent); }
button:focus-visible, input:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
small { color: var(--soft); display: block; }
main { overflow: auto; padding: 1.5rem 2rem; min-width: 0; }
main h2 { margin: 0 0 .2rem; font-size: 1.35rem; overflow-wrap: anywhere; }
video { width: 100%; max-height: 62vh; background: #000; border-radius: 10px; margin: 1rem 0; }
.t { all: unset; cursor: pointer; color: var(--accent); font-variant-numeric: tabular-nums; margin-right: .6rem; }
.t:hover { text-decoration: underline; }
p { margin: .25rem 0; max-width: 70ch; overflow-wrap: anywhere; }
a { color: var(--accent); }
footer { padding: .7rem 1rem; border-top: 1px solid var(--line); font-size: .82rem; color: var(--soft); }
@media (max-width: 760px) { body { display: block; height: auto; } aside { border: 0; } ol { max-height: 40vh; } main { padding: 1rem; } }
</style>
<aside>
  <header><h1 id="n"></h1><input id="q" type="search" placeholder="Search titles and transcripts" aria-label="Search titles and transcripts"></header>
  <ol id="list"></ol>
  <footer>Saved with <a href="https://github.com/clipy-recorder/loom-bulk-download">loom-bulk-download</a>, made by <a href="https://clipy.online">Clipy</a></footer>
</aside>
<main id="main"></main>
<script>
const videos = /*data*/;
const $ = (id) => document.getElementById(id);
const el = (tag, text, props) => Object.assign(document.createElement(tag), text == null ? {} : { textContent: text }, props);
const day = (iso) => iso && !isNaN(new Date(iso)) ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : 'No date';
const length = (s) => s ? ' · ' + (s < 60 ? Math.round(s) + ' sec' : Math.round(s / 60) + ' min') : '';
const local = (path) => path.split('/').map(encodeURIComponent).join('/');
const words = videos.map((v) => (v.title + ' ' + v.text).toLowerCase());
let current;
function list() {
  const terms = $('q').value.toLowerCase().split(/\\s+/).filter(Boolean);
  const hits = videos.map((v, i) => i).filter((i) => terms.every((t) => words[i].includes(t)));
  $('n').textContent = terms.length ? hits.length + ' of ' + videos.length + ' recordings' : videos.length + (videos.length === 1 ? ' recording' : ' recordings');
  $('list').replaceChildren(...hits.map((i) => {
    const li = el('li'), b = el('button', videos[i].title, { onclick: () => show(i) });
    b.append(el('small', day(videos[i].createdAt) + length(videos[i].seconds) + (videos[i].video ? '' : ' · no video file')));
    if (i === current) b.setAttribute('aria-current', 'true');
    li.append(b);
    return li;
  }));
}
function show(i) {
  current = i;
  const v = videos[i], out = [el('h2', v.title), el('small', day(v.createdAt) + length(v.seconds))];
  let player;
  if (v.video) out.push(player = el('video', null, { src: local(v.video), controls: true, preload: 'metadata' }));
  else out.push(el('p', 'No video file here.' + (v.error ? ' ' + v.error + '.' : '')));
  if (/^https:\\/\\/(www\\.)?loom\\.com\\//.test(v.url || '')) { const p = el('p'); p.append(el('a', 'Open on Loom', { href: v.url, rel: 'noreferrer' })); out.push(p); }
  for (const row of v.text.split('\\n').filter(Boolean)) {
    const m = /^\\[((?:\\d+:)?\\d+:\\d+)\\] (.*)$/.exec(row), p = el('p', m ? null : row);
    if (m) {
      const at = m[1].split(':').reduce((a, b) => a * 60 + +b, 0);
      p.append(player ? el('button', m[1], { className: 't', onclick: () => { player.currentTime = at; player.play(); } }) : el('span', m[1] + ' '), m[2]);
    }
    out.push(p);
  }
  if (!v.text) out.push(el('small', 'No transcript.'));
  $('main').replaceChildren(...out);
  $('main').scrollTop = 0;
  list();
}
$('q').oninput = list;
if (videos.length) show(0); else { list(); $('main').append(el('p', 'Nothing here yet.')); }
</script>
</html>
`;
