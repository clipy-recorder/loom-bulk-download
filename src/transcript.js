// Turns whatever Loom sends for a transcript into timed lines, then into .vtt and .txt.
import { componentOf } from './loom.js';

const LISTS = ['segments', 'phrases', 'sentences', 'paragraphs', 'cues', 'entries', 'lines', 'items', 'rows', 'data', 'value', 'content', 'transcript'];
const TEXT = ['text', 'value', 'content', 'phrase', 'sentence', 'transcript'];

/** pages: every answer Loom gave for one recording. Returns { lines: [{ start?, end?, speaker?, text }] }. */
export function transcriptLines(pages, seconds) {
  const lines = pages.flatMap((p) => collect(componentOf(p, 'transcript')));
  const largest = Math.max(0, ...lines.map((l) => l.start ?? 0));
  if (seconds && largest > seconds * 2 + 5 && lines.some((l) => l.unlabelled)) {
    for (const l of lines) for (const k of ['start', 'end']) if (l[k] !== undefined) l[k] /= 1000; // they were milliseconds
  }
  return lines.map(({ unlabelled, ...l }) => l);
}

function collect(node) {
  if (node == null) return [];
  if (typeof node === 'string') return fromText(node);
  if (Array.isArray(node)) {
    if (node.every((n) => typeof n === 'string')) return node.flatMap(fromText);
    return node.flatMap((n) => {
      const text = TEXT.map((k) => n?.[k]).find((v) => typeof v === 'string');
      return text === undefined ? collect(n) : [line(n, text)];
    });
  }
  if (typeof node !== 'object') return [];
  for (const k of LISTS) {
    if (Array.isArray(node[k]) || (node[k] && typeof node[k] === 'object')) return collect(node[k]);
  }
  for (const k of TEXT) if (typeof node[k] === 'string') return fromText(node[k]);
  return [];
}

function line(n, text) {
  const [start, unlabelled] = time(n, ['startMs', 'startTimeMs', 'offsetMs', 'timestampMs'], ['start', 'startTime', 'startSeconds', 'ts', 'timestamp', 'time', 'offset']);
  const [end] = time(n, ['endMs', 'endTimeMs'], ['end', 'endTime', 'endSeconds']);
  const speaker = n.speaker?.name ?? n.speakerName ?? (typeof n.speaker === 'string' ? n.speaker : undefined);
  return { start, end, speaker, text: text.replace(/\s+/g, ' ').trim(), unlabelled };
}

function time(n, inMs, plain) {
  for (const k of inMs) if (Number.isFinite(n[k])) return [n[k] / 1000, false];
  for (const k of plain) {
    if (Number.isFinite(n[k])) return [n[k], !/seconds/i.test(k)];
    const clock = typeof n[k] === 'string' && clockSeconds(n[k]);
    if (Number.isFinite(clock)) return [clock, false];
  }
  return [undefined, false];
}

function clockSeconds(s) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(s.trim());
  return m ? (m[1] ?? 0) * 3600 + m[2] * 60 + +m[3] + (m[4] ? +`0.${m[4]}` : 0) : undefined;
}

/** Plain text, with or without "[1:02]", "1:02 " or "Name 1:02" at the start of a line. */
function fromText(text) {
  return text
    .replace(/^WEBVTT.*\n/, '')
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row) => {
      const m = /^\[?((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\]?\s*[-–:]?\s*(.*)$/.exec(row);
      return m && m[2] ? { start: clockSeconds(m[1]), text: m[2] } : { text: row };
    });
}

export function clock(s, ms = false) {
  const total = Math.max(0, s);
  const h = Math.floor(total / 3600);
  const mm = String(Math.floor(total / 60) % 60).padStart(2, '0');
  if (ms) return `${String(h).padStart(2, '0')}:${mm}:${(Math.floor((total % 60) * 1000) / 1000).toFixed(3).padStart(6, '0')}`;
  return `${h ? `${h}:` : ''}${mm}:${String(Math.floor(total % 60)).padStart(2, '0')}`;
}

export const toText = (lines) =>
  lines.map((l) => `${l.start === undefined ? '' : `[${clock(l.start)}] `}${l.speaker ? `${l.speaker}: ` : ''}${l.text}`).join('\n') + '\n';

/** Captions, or null when Loom gave no times. */
export function toVtt(lines, seconds) {
  const timed = lines.filter((l) => l.start !== undefined && l.text).sort((a, b) => a.start - b.start);
  if (!timed.length) return null;
  const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cues = timed.map((l, i) => {
    const next = timed[i + 1]?.start ?? Math.max(l.start + 4, Math.min(seconds ?? Infinity, l.start + 8));
    const end = l.end > l.start ? l.end : Math.max(next, l.start + 0.5);
    return `${clock(l.start, true)} --> ${clock(end, true)}\n${l.speaker ? `<v ${escape(l.speaker)}>` : ''}${escape(l.text)}`;
  });
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
