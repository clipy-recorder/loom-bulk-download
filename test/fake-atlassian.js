// A stand-in for Atlassian: OAuth sign-in, the Loom tools and the file host, with the real server's habits.
// Shapes follow Atlassian's published tool descriptions. No recorded data from Loom is used.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export const SITE = '11111111-1111-4111-8111-111111111111';
const EVERY_SCOPE = ['read:me', 'read:account', 'offline_access', 'email', 'write:jira:agent-interface', 'delete:jira:agent-interface', 'read:loom:agent-interface', 'write:loom:agent-interface'];

export function library(n, { sameTime = 0 } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const id = createHash('md5').update(`video ${i}`).digest('hex');
    const at = i < sameTime ? 0 : i;
    return {
      ari: `ari:cloud:loom:${SITE}:video/activation/22222222-2222-4222-8222-222222222222/${id}`,
      url: `https://www.loom.com/share/${id}`,
      title: `Recording ${i}`,
      createdAt: new Date(Date.UTC(2026, 10, 30) - at * 3_600_000).toISOString(),
      durationSeconds: 60,
    };
  });
}

export async function fakeAtlassian({ videos = library(3), pageSize = 15, onDownload, onTool, sites = 1 } = {}) {
  const seen = { tools: [], scopes: [], registered: [], authorized: [], refreshed: 0 };
  const waits = new Map();
  const tokens = new Set(['good-api-token']);
  let base;

  const tool = (name, args) => {
    seen.tools.push({ name, args });
    const special = onTool?.(name, args, seen);
    if (special) return special;
    if (name === 'getAccessibleAtlassianResources') return Array.from({ length: sites }, (_, i) => ({ id: i ? `${SITE}-${i}` : SITE, name: `site${i}`, url: `https://site${i}.atlassian.net`, scopes: [] }));
    if (name === 'listLoomObjects') {
      const { from, to } = args.createdAtRange ?? {};
      const inRange = videos.filter((v) => (!from || v.createdAt >= from) && (!to || v.createdAt <= to));
      const offset = args.offset ?? 0;
      const items = inRange.slice(offset, offset + Math.min(args.limit, pageSize));
      // the habit that loses recordings: short pages, but an offset that moves by the full limit
      return { items, hasNextPage: offset + items.length < inRange.length, nextOffset: offset + args.limit };
    }
    if (name === 'getLoomObjectsContent') {
      if (args.identifiers.length > 5) return { error: 'At most five identifiers with transcript' };
      const page = args.resume ? 2 : 1;
      return {
        results: args.identifiers.map((identifier) => ({
          identifier,
          status: 'OK',
          transcript: {
            status: 'PRESENT',
            segments: page === 1 ? [{ startMs: 1000, endMs: 2500, speaker: 'Asha', text: 'Hello <there> & welcome' }] : [{ startMs: 61_000, text: 'Second page' }],
            ...(page === 1 ? { nextCursor: `cursor-${identifier}` } : {}),
          },
          comments: { status: 'ABSENT' },
        })),
      };
    }
    if (name === 'getLoomVideoDownloadUrl') {
      const id = args.videoAri.split('/').at(-1);
      const n = (waits.get(id) ?? 0) + 1;
      waits.set(id, n);
      return n === 1 ? { status: 'PROCESSING', retryAfterSeconds: 7 } : { status: 'READY', url: `${base}/file/${id}?try=${n}`, expiresAt: '2030-01-01T00:00:00Z' };
    }
    return { error: `unknown tool ${name}` };
  };

  const http = createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const json = (body, status = 200, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    let body = '';
    for await (const chunk of req) body += chunk;

    if (url.pathname === '/.well-known/oauth-protected-resource/v2/mcp') return json({ resource: `${base}/v2/mcp`, authorization_servers: [`${base}/tenant`], scopes_supported: EVERY_SCOPE });
    if (url.pathname === '/.well-known/oauth-authorization-server/tenant')
      return json({
        issuer: `${base}/tenant`,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/tenant/dcr/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (url.pathname === '/tenant/dcr/register') {
      const client = JSON.parse(body);
      seen.registered.push(client);
      return json({ ...client, client_id: 'client-1' }, 201);
    }
    if (url.pathname === '/authorize') {
      const q = Object.fromEntries(url.searchParams);
      seen.authorized.push(q);
      const back = new URL(q.redirect_uri);
      back.searchParams.set('code', `code.${q.code_challenge}`);
      back.searchParams.set('state', q.state);
      return res.writeHead(302, { location: String(back) }).end();
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'refresh_token') seen.refreshed++;
      else {
        const challenge = createHash('sha256').update(form.get('code_verifier')).digest('base64url');
        if (form.get('code') !== `code.${challenge}`) return json({ error: 'invalid_grant' }, 400);
      }
      const access_token = `access-${tokens.size}`;
      tokens.add(access_token);
      return json({ access_token, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' });
    }
    if (url.pathname.startsWith('/file/')) {
      if (req.headers.authorization) return res.writeHead(400).end('the sign-in must not travel to the file host');
      if (onDownload?.(url, res)) return;
      const data = Buffer.from(`video bytes of ${url.pathname}`);
      return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': data.length }).end(data);
    }
    if (url.pathname === '/v2/mcp') {
      const [kind, value] = (req.headers.authorization ?? '').split(' ');
      const token = kind === 'Basic' ? Buffer.from(value, 'base64').toString().split(':')[1] : value;
      if (!tokens.has(token)) return json({ error: 'unauthorized' }, 401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/v2/mcp"` });
      if (req.method !== 'POST') return res.writeHead(405).end();
      const server = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
        params?.cursor
          ? { tools: [{ name: 'listLoomObjects', inputSchema: { type: 'object', properties: { createdAtRange: { type: 'object', properties: { from: {}, to: {} } } } } }] }
          : { tools: [{ name: 'getJiraIssue', inputSchema: { type: 'object' } }], nextCursor: 'more' },
      );
      server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
        const answer = tool(params.name, params.arguments ?? {});
        return { content: [{ type: 'text', text: JSON.stringify(answer) }], isError: Boolean(answer.error) };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      return transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    }
    res.writeHead(404).end();
  });
  await new Promise((ok) => http.listen(0, 'localhost', ok));
  base = `http://localhost:${http.address().port}`;
  return {
    seen,
    videos,
    base,
    server: `${base}/v2/mcp?tools=all`,
    expireTokens: () => tokens.clear(),
    close: () => (http.closeAllConnections(), new Promise((ok) => http.close(ok))),
  };
}
