// Signs in to Atlassian the way its MCP server documents: OAuth in your own browser, or an API token.
// Only read scopes are ever requested, so the token this tool holds cannot change or delete anything.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const SCOPES = ['read:me', 'read:account', 'email', 'offline_access', 'read:loom:agent-interface'];

export function authFile(env = process.env) {
  if (env.LOOM_BULK_DOWNLOAD_AUTH) return env.LOOM_BULK_DOWNLOAD_AUTH;
  const base =
    process.platform === 'win32' ? env.APPDATA || join(homedir(), 'AppData', 'Roaming') : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'loom-bulk-download', 'auth.json');
}

/** `Authorization` header for people whose admin has turned on API tokens, or null to use the browser. */
export function apiTokenHeader(env = process.env) {
  const { ATLASSIAN_EMAIL: email, ATLASSIAN_API_TOKEN: token } = env;
  if (!token) return null;
  return email ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}`;
}

/**
 * The server advertises every scope it knows, including writes and deletes, and the MCP SDK asks for
 * all of them by default. This wrapper narrows that list before the SDK sees it.
 */
export function readOnlyFetch(fetchFn = fetch) {
  return async (url, init) => {
    const response = await fetchFn(url, init);
    if (!String(url).includes('/.well-known/oauth-protected-resource') || !response.ok) return response;
    const body = await response.json();
    if (Array.isArray(body.scopes_supported)) body.scopes_supported = body.scopes_supported.filter((s) => SCOPES.includes(s));
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

export function openBrowser(url) {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // no browser here: the printed link is enough
  child.unref();
}

const PAGE = (title, text) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:15vh auto;max-width:28rem"><h1>${title}</h1><p>${text}</p>`;

/** Keeps the sign-in on disk (readable only by you) and receives Atlassian's redirect on localhost. */
export class BrowserSignIn {
  #data;
  #port;
  #state;
  #verifier;
  #server;
  #code;

  static async create({ file = authFile(), open = openBrowser, log = console.error, timeoutMs = 5 * 60_000 } = {}) {
    const self = new BrowserSignIn();
    Object.assign(self, { file, open, log, timeoutMs });
    self.#data = await readFile(file, 'utf8').then(JSON.parse, () => ({}));
    self.#port = self.#data.port;
    return self;
  }

  /** Must run before connecting: a sign-in needs a known port for the redirect address. */
  async listen() {
    const { promise, resolve, reject } = Promise.withResolvers?.() ?? deferred();
    promise.catch(() => {});
    this.#code = promise;
    this.#server = createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/callback') return res.writeHead(404).end();
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (!this.#state || url.searchParams.get('state') !== this.#state) {
        return res.writeHead(400).end(PAGE('That link is out of date', 'Go back to the terminal and use the newest link.'));
      }
      const code = url.searchParams.get('code');
      if (code) {
        res.end(PAGE('Signed in', 'You can close this tab and go back to the terminal.'));
        resolve(code);
      } else {
        res.writeHead(400).end(PAGE('Not signed in', 'Atlassian did not approve the sign-in. The terminal has the details.'));
        reject(new Error(`Atlassian refused the sign-in: ${url.searchParams.get('error_description') || url.searchParams.get('error') || 'no reason given'}`));
      }
    });
    const bind = (port) =>
      new Promise((ok, fail) => {
        this.#server.once('error', fail);
        this.#server.listen(port, 'localhost', () => (this.#server.off('error', fail), ok()));
      });
    try {
      await bind(this.#port ?? 0);
    } catch {
      delete this.#data.client; // the saved port is taken, so the registered redirect no longer fits
      await bind(0);
    }
    this.#port = this.#server.address().port;
    this.#server.unref();
  }

  async close() {
    this.#server?.close();
    this.#server?.closeAllConnections?.();
  }

  async waitForCode() {
    let timer;
    const timeout = new Promise((_, fail) => {
      timer = setTimeout(() => fail(new Error('Nobody finished the sign-in, so nothing was downloaded. Run the command again to retry.')), this.timeoutMs);
    });
    return Promise.race([this.#code, timeout]).finally(() => clearTimeout(timer));
  }

  async #save(patch) {
    this.#data = { ...this.#data, ...patch };
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFile(this.file, JSON.stringify(this.#data, null, 2), { mode: 0o600 });
    await chmod(this.file, 0o600);
  }

  // The rest is the MCP SDK's OAuthClientProvider interface.
  get redirectUrl() {
    return `http://localhost:${this.#port}/callback`;
  }
  get clientMetadata() {
    return {
      client_name: 'loom-bulk-download',
      client_uri: 'https://github.com/clipy-recorder/loom-bulk-download',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPES.join(' '),
    };
  }
  state() {
    return (this.#state = randomBytes(24).toString('base64url'));
  }
  clientInformation() {
    return this.#data.client;
  }
  saveClientInformation(client) {
    return this.#save({ client, port: this.#port });
  }
  tokens() {
    return this.#data.tokens;
  }
  saveTokens(tokens) {
    return this.#save({ tokens });
  }
  saveCodeVerifier(verifier) {
    this.#verifier = verifier;
  }
  codeVerifier() {
    return this.#verifier;
  }
  redirectToAuthorization(url) {
    if (this.quiet) return;
    const asked = (url.searchParams.get('scope') || '').split(' ');
    url.searchParams.set('scope', SCOPES.filter((s) => asked.includes(s) || s === 'read:loom:agent-interface').join(' '));
    this.log(`\nSign in to Atlassian in your browser. If it did not open, use this link:\n${url}\n`);
    this.open(String(url));
  }
  async invalidateCredentials(what) {
    if (what === 'all' || what === 'client') delete this.#data.client;
    if (what === 'all' || what === 'tokens') delete this.#data.tokens;
    await this.#save({});
  }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => ([resolve, reject] = [ok, fail]));
  return { promise, resolve, reject };
}

export async function signOut(file = authFile()) {
  await rm(file, { force: true });
}
