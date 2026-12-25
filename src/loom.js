// A small client for the Loom tools on Atlassian's MCP server. It knows four read-only tools and nothing else.
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { BrowserSignIn, apiTokenHeader, readOnlyFetch } from './auth.js';

export const SERVER = 'https://mcp.atlassian.com/v2/mcp?tools=all';
export const ALLOWED_TOOLS = ['getAccessibleAtlassianResources', 'listLoomObjects', 'getLoomObjectsContent', 'getLoomVideoDownloadUrl'];

export class LoomError extends Error {}

export async function connect({ server = SERVER, env = process.env, signIn, log = console.error } = {}) {
  const client = () => new Client({ name: 'loom-bulk-download', version: '0.1.0' });
  const header = apiTokenHeader(env);
  if (header) {
    const c = client();
    await c.connect(new StreamableHTTPClientTransport(new URL(server), { requestInit: { headers: { Authorization: header } } })).catch((error) => {
      throw new LoomError(`Atlassian did not accept the API token. An admin has to allow API tokens for the MCP server, and the token needs the read:loom:agent-interface scope. (${error.message})`);
    });
    return c;
  }
  const provider = signIn ?? (await BrowserSignIn.create({ log }));
  await provider.listen();
  const transport = () => new StreamableHTTPClientTransport(new URL(server), { authProvider: provider, fetch: readOnlyFetch() });
  try {
    const first = transport();
    const c = client();
    try {
      await c.connect(first);
      return c;
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error;
    }
    await first.finishAuth(await provider.waitForCode());
    const again = client();
    await again.connect(transport());
    return again;
  } finally {
    provider.quiet = true; // from here on an expired sign-in is reported, not reopened
    await provider.close();
  }
}

export class Loom {
  #last = 0;
  #rangeKeys;

  /** `pause` is the shortest gap between two calls, in ms. Atlassian's rules bar tools that outpace a person. */
  constructor(client, { pause = 2000, log = () => {}, signal, wait = (ms) => sleep(ms, undefined, { signal }) } = {}) {
    Object.assign(this, { client, pause, log, signal, wait });
  }

  async call(name, args = {}) {
    if (!ALLOWED_TOOLS.includes(name)) throw new Error(`${name} is not one of the read-only tools this program may use`);
    for (let attempt = 1; ; attempt++) {
      const gap = this.#last + this.pause - Date.now();
      if (gap > 0) await this.wait(gap);
      let problem;
      try {
        const result = await this.client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { timeout: 120_000, signal: this.signal });
        this.#last = Date.now();
        const text = (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        if (!result.isError) return result.structuredContent ?? parse(text);
        problem = new LoomError(readable(text));
        problem.busy = /\b429\b|rate.?limit|too many requests|temporar|timed? ?out|\b50[234]\b/i.test(text);
      } catch (error) {
        this.#last = Date.now();
        this.signal?.throwIfAborted();
        if (error instanceof UnauthorizedError) throw new LoomError('The sign-in ran out. Run the same command again to sign in and carry on.');
        problem = error;
        problem.busy = error.code === 429 || error.code >= 500 || error.code === -32001 || error instanceof TypeError;
      }
      if (!problem.busy || attempt === 5) throw problem;
      const seconds = 5 * 3 ** (attempt - 1);
      this.log(`Loom is busy, trying again in ${seconds}s`);
      await this.wait(seconds * 1000);
    }
  }

  /** Atlassian sites this sign-in can see: [{ id, name, url }]. */
  async sites() {
    const answer = await this.call('getAccessibleAtlassianResources');
    const list = arrayIn(answer, ['resources', 'items', 'sites', 'data']) ?? [];
    const sites = list.map((s) => ({ id: s.id ?? s.cloudId, name: s.name ?? s.url ?? s.id, url: s.url ?? '' })).filter((s) => s.id);
    return [...new Map(sites.map((s) => [s.id, s])).values()];
  }

  /**
   * Every recording you own, newest first.
   *
   * Pages come back shorter than asked and `nextOffset` then skips recordings (Atlassian's own notes describe
   * this), so the walk moves by date: each request asks for everything up to the oldest recording seen so far.
   * `nextOffset` is only used when a page brings nothing new, such as many recordings with one timestamp.
   */
  async *mine(cloudId, { since, until } = {}) {
    const keys = await this.#range();
    const seen = new Set();
    let upTo = until;
    let offset;
    let stalled = 0;
    for (;;) {
      const range = {};
      if (since) range[keys.from] = since;
      if (upTo) range[keys.to] = upTo;
      const page = await this.call('listLoomObjects', {
        cloudId,
        scope: 'MINE',
        sort: 'CREATED_DESC',
        limit: 25,
        ...(Object.keys(range).length ? { createdAtRange: range } : {}),
        ...(offset ? { offset } : {}),
      });
      const items = arrayIn(page, ['items', 'objects', 'results']);
      if (!items) throw new LoomError('Loom answered the list request in a form this version does not know. Please open an issue.');
      const fresh = items.map(recording).filter((r) => r.key && !seen.has(r.key));
      for (const r of fresh) {
        seen.add(r.key);
        yield r;
      }
      const info = envelope(page, 'hasNextPage');
      if (!info.hasNextPage) return;
      const oldest = fresh.map((r) => r.createdAt).filter(Boolean).sort().at(0);
      if (oldest && oldest !== upTo) {
        [upTo, offset, stalled] = [oldest, undefined, 0];
      } else {
        // An empty page is not the end: only hasNextPage: false is.
        const next = info.nextOffset ?? (offset ?? 0) + Math.max(items.length, 1);
        stalled = fresh.length ? 0 : stalled + 1;
        if (next === offset || stalled > 40) {
          throw new LoomError(`Loom kept saying there is more but sent nothing new after ${seen.size} recordings. Run again with --until ${upTo ?? '<date>'} to carry on from there.`);
        }
        offset = next;
      }
    }
  }

  async #range() {
    if (this.#rangeKeys) return this.#rangeKeys;
    let props = {};
    let cursor;
    do {
      const page = await this.client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema);
      const tool = page.tools.find((t) => t.name === 'listLoomObjects');
      if (tool) props = tool.inputSchema?.properties?.createdAtRange?.properties ?? {};
      cursor = tool ? undefined : page.nextCursor;
    } while (cursor);
    const find = (re, fallback) => Object.keys(props).find((k) => re.test(k)) ?? fallback;
    return (this.#rangeKeys = { from: find(/from|start|after|since|gte|min/i, 'from'), to: find(/^to$|end|before|until|lte|max|to$/i, 'to') });
  }

  /** Transcript, comments and links for up to five recordings, in the order asked. */
  async details(cloudId, recordings) {
    const identifiers = recordings.map((r) => r.ari ?? r.url);
    const expand = ['transcript', 'comments', 'links'];
    const answer = await this.call('getLoomObjectsContent', { cloudId, identifiers, expand });
    const results = arrayIn(answer, ['results', 'items', 'objects']) ?? [];
    const out = [];
    for (const [i] of recordings.entries()) {
      const pages = [results[i]].filter(Boolean);
      for (const component of expand) {
        let cursor = nextCursor(componentOf(results[i], component));
        for (let n = 0; cursor && n < 200; n++) {
          const more = await this.call('getLoomObjectsContent', { cloudId, identifiers: [identifiers[i]], expand: [component], resume: [cursor] });
          const next = arrayIn(more, ['results', 'items', 'objects'])?.[0];
          if (!next) break;
          pages.push(next);
          const following = nextCursor(componentOf(next, component));
          cursor = following === cursor ? undefined : following;
        }
      }
      out.push(pages);
    }
    return out;
  }

  /** Loom prepares the MP4 on request, so this may wait. Returns a link that works for a short time. */
  async downloadUrl(cloudId, r, { maxWaitMs = 20 * 60_000 } = {}) {
    const which = r.ari?.includes(':video/') || !r.url ? { videoAri: r.ari } : { videoUrl: r.url };
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const answer = envelope(await this.call('getLoomVideoDownloadUrl', { cloudId, ...which }), 'status');
      const status = String(answer.status ?? (answer.url ? 'READY' : 'UNKNOWN')).toUpperCase();
      const link = answer.url ?? answer.downloadUrl;
      if (status === 'READY' && link) return link;
      if (/FAIL|ERROR|DENIED|FORBIDDEN|UNAVAILABLE|UNSUPPORTED|BLOCKED|NOT_/.test(status)) {
        throw new LoomError(answer.message ?? answer.reason ?? `Loom would not give a download: ${status}`);
      }
      if (Date.now() > deadline) throw new LoomError('Loom was still preparing the file after 20 minutes. Run again later.');
      await this.wait(Math.min(Math.max(Number(answer.retryAfterSeconds) || 10, 2), 120) * 1000);
    }
  }
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new LoomError(`Loom answered with something other than data: ${text.slice(0, 200)}`);
  }
}

function readable(text) {
  try {
    const e = JSON.parse(text);
    return e.message ?? e.error?.message ?? (typeof e.error === 'string' ? e.error : text);
  } catch {
    return text || 'Loom refused without giving a reason';
  }
}

/** Finds a list under one of the names, at the top or one wrapper down ({ data: { items: [] } }). */
export function arrayIn(value, names) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return undefined;
  for (const n of names) if (Array.isArray(value[n])) return value[n];
  for (const w of ['data', 'result', 'response']) {
    const inner = value[w] && !Array.isArray(value[w]) && arrayIn(value[w], names);
    if (inner) return inner;
  }
  return undefined;
}

function envelope(value, key) {
  if (value && typeof value === 'object' && !(key in value)) {
    for (const w of ['data', 'result', 'response']) if (value[w] && key in Object(value[w])) return value[w];
  }
  return value ?? {};
}

export function componentOf(result, name) {
  if (!result) return undefined;
  for (const home of [result, result.components, result.content, result.expand, result.object, result.data]) {
    if (home && typeof home === 'object' && home[name] !== undefined) return home[name];
  }
  return undefined;
}

const nextCursor = (c) => (c && typeof c === 'object' ? (c.nextCursor ?? c.pageInfo?.nextCursor) || undefined : undefined);

/** One tidy shape for a listed recording. `raw` keeps everything Loom sent. */
export function recording(raw) {
  const url = raw.url ?? raw.shareUrl ?? raw.links?.share;
  const ari = raw.ari ?? (String(raw.id ?? '').startsWith('ari:') ? raw.id : undefined);
  const id = /loom\.com\/(?:share|embed)\/([0-9a-f]{32})/i.exec(url ?? '')?.[1] ?? ari?.split('/').at(-1) ?? raw.id;
  const seconds = raw.durationSeconds ?? raw.duration ?? (raw.durationMs ?? raw.durationMillis) / 1000;
  return {
    key: ari ?? url ?? id,
    id: String(id ?? ''),
    ari,
    url: url ?? (/^[0-9a-f]{32}$/i.test(id ?? '') ? `https://www.loom.com/share/${id}` : undefined),
    title: String(raw.title ?? raw.name ?? '').trim() || 'Untitled',
    description: raw.description ?? '',
    createdAt: raw.createdAt ?? raw.created ?? undefined,
    seconds: Number.isFinite(seconds) ? seconds : undefined,
    meeting: /MEETING/i.test(raw.artifactType ?? raw.type ?? ''),
    raw,
  };
}
