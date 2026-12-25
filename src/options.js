import { LoomError } from './loom.js';

export function day(text, end) {
  if (text === undefined) return undefined;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T${end ? '23:59:59.999' : '00:00:00.000'}`) : new Date(text);
  if (Number.isNaN(date.getTime())) throw new LoomError(`"${text}" is not a date. Write it like 2026-01-31.`);
  return date.toISOString();
}

export function pickSite(sites, wanted) {
  if (!sites.length) throw new LoomError('No Atlassian site is open to this sign-in. Your Loom workspace has to be linked to an Atlassian site, and that site has to be ticked while signing in.');
  if (wanted) {
    const w = wanted.toLowerCase();
    const exact = sites.filter((s) => [s.id, s.name, s.url, s.url.replace(/^https?:\/\//, ''), s.url.replace(/^https?:\/\/|\.atlassian\.net.*$/g, '')].some((x) => x.toLowerCase() === w));
    if (exact.length === 1) return exact[0];
  } else if (sites.length === 1) return sites[0];
  throw new LoomError(`${wanted ? `No single site matches "${wanted}"` : 'You belong to several Atlassian sites'}. Choose one with --site:\n${sites.map((s) => `  --site "${s.name}"  ${s.url}`).join('\n')}`);
}
