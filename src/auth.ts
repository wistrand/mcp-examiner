/**
 * Credentials for a target: none, a bearer token from the environment, or an OAuth login.
 *
 * OAuth follows the MCP authorization flow: the protected resource metadata (RFC 9728) named by the
 * endpoint's 401 gives the authorization server; its metadata (RFC 8414 or OpenID Connect discovery)
 * gives the endpoints; a public client is registered once (RFC 7591), or the policy names one the
 * server already knows (auth.client_id); login is the authorization
 * code grant with PKCE (RFC 7636) on a loopback redirect, or the device authorization grant
 * (RFC 8628). The resource parameter (RFC 8707) is sent when the metadata names a resource.
 *
 * State is outside the repository, mode 0600: ~/.config/mcp-examiner/<target>.oauth.json.
 * Nothing here prints a token, an authorization code or a token response body. Only this module
 * refreshes, under a lock, in case the server rotates refresh tokens.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Json, Target } from "./target.ts";
import { sleep } from "./records.ts";

const CONFIG_DIR = path.join(os.homedir(), ".config", "mcp-examiner");
const USER_AGENT = "mcp-examiner/auth";
export const DEFAULT_PORT = 8765;
const CALLBACK_PATH = "/callback";
const LOGIN_TIMEOUT_MS = 300_000;
const SKEW_S = 60; // refresh this many seconds before the expiry
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export class AuthError extends Error {}

type State = Record<string, Json>;

/** One file per login. The policy's default login keeps the plain name; an endpoint with its own login adds its name. */
export function stateFile(target: Target, login: string = target.policy.authEndpoint): string {
  return path.join(CONFIG_DIR, login === target.policy.authEndpoint ? `${target.id}.oauth.json` : `${target.id}.${login}.oauth.json`);
}

function loopback(url: string): boolean {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** GET, or POST when form (urlencoded) or body (JSON) is given. */
async function request(url: string, opts: { form?: Record<string, string>; body?: Json } = {}): Promise<{ status: number; headers: Headers; doc: State }> {
  if (!(url.startsWith("https://") || (url.startsWith("http://") && loopback(url)))) throw new AuthError(`refusing a non-https endpoint: ${url.slice(0, 80)}`);
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  let data: string | undefined;
  if (opts.form) {
    data = new URLSearchParams(opts.form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (opts.body !== undefined) {
    data = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  let res: Response;
  try {
    res = await fetch(url, { method: data === undefined ? "GET" : "POST", headers, body: data, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new AuthError(`cannot reach ${new URL(url).host}: ${(e as Error).message}`);
  }
  let doc: Json = {};
  try {
    doc = JSON.parse(await res.text());
  } catch { /* not JSON: treated as empty */ }
  return { status: res.status, headers: res.headers, doc: doc !== null && typeof doc === "object" && !Array.isArray(doc) ? doc : {} };
}

/** The OAuth error fields only. The rest of an error body is not printed. */
function describe(status: number | string, doc: State): string {
  const err = String(doc.error ?? "no error code").slice(0, 80);
  const desc = String(doc.error_description ?? "").slice(0, 200);
  return `HTTP ${status} ${err}${desc ? `: ${desc}` : ""}`;
}

// ---------------------------------------------------------------- discovery and registration

/** What the endpoint and its authorization server publish. Read-only; used by login and by conformance. */
export async function discover(mcpUrl: string): Promise<State> {
  const first = await request(mcpUrl, { body: {} });
  const m = /resource_metadata="([^"]+)"/.exec(first.headers.get("www-authenticate") ?? "");
  const u = new URL(mcpUrl);
  const metaUrl = m ? m[1]! : `${u.origin}/.well-known/oauth-protected-resource${u.pathname}`;
  const out: State = { mcp_url: mcpUrl, unauthenticated_status: first.status, challenge_names_metadata: Boolean(m), resource_metadata_url: metaUrl };
  const meta = await request(metaUrl);
  const servers: string[] = meta.status === 200 ? (meta.doc.authorization_servers ?? []) : [];
  // Without protected resource metadata (RFC 9728) the MCP server's origin is taken as the authorization
  // server, as the 2025-03-26 revision of the MCP authorization specification had it.
  out.protected_resource_metadata = servers.length > 0;
  const issuer = servers[0] ?? u.origin;
  let conf: State | null = null;
  for (const suffix of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    const r = await request(issuer.replace(/\/+$/, "") + suffix);
    if (r.status === 200 && r.doc.token_endpoint) {
      conf = r.doc;
      out.authorization_server_metadata = suffix;
      break;
    }
  }
  if (!conf) throw new AuthError(servers.length ? `no authorization server metadata at ${issuer}` : `no protected resource metadata (HTTP ${meta.status}) and no authorization server metadata at ${issuer}`);
  if (!(conf.code_challenge_methods_supported ?? ["S256"]).includes("S256")) throw new AuthError("the authorization server does not offer PKCE with S256");
  Object.assign(out, {
    issuer, resource: meta.doc.resource ?? null, scopes: meta.doc.scopes_supported ?? [],
    pkce_methods: conf.code_challenge_methods_supported ?? null, grant_types: conf.grant_types_supported ?? null,
    client_id_metadata_documents: conf.client_id_metadata_document_supported ?? null,
  });
  for (const k of ["authorization_endpoint", "token_endpoint", "registration_endpoint", "device_authorization_endpoint"]) {
    const v = conf[k];
    if (v && !(String(v).startsWith("https://") || loopback(String(v)))) throw new AuthError(`${k} is not https`);
    out[k] = v ?? null;
  }
  return out;
}

async function register(conf: State, redirectUri: string, clientName: string): Promise<State> {
  if (!conf.registration_endpoint) throw new AuthError("the authorization server has no registration endpoint; name a client it already knows as auth.client_id in the policy");
  const r = await request(conf.registration_endpoint, {
    body: {
      client_name: clientName, redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT],
      response_types: ["code"], token_endpoint_auth_method: "none", application_type: "native",
    },
  });
  if (![200, 201].includes(r.status) || !r.doc.client_id) throw new AuthError(`client registration failed: ${describe(r.status, r.doc)}`);
  return { client_id: r.doc.client_id, client_secret: r.doc.client_secret ?? null, redirect_uri: redirectUri, client_name: clientName };
}

// ---------------------------------------------------------------- local state

function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function load(target: Target, login: string): State | null {
  const file = stateFile(target, login);
  if (!fs.existsSync(file)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    return doc?.access_token ? doc : null;
  } catch {
    throw new AuthError(`cannot read ${file}`);
  }
}

function save(target: Target, login: string, state: State): void {
  writePrivate(stateFile(target, login), JSON.stringify(state, null, 1) + "\n");
}

/** One refresher at a time across processes. A lock directory older than two minutes is taken over. */
async function locked<T>(target: Target, login: string, fn: () => Promise<T>): Promise<T> {
  const lock = stateFile(target, login) + ".lock";
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 120_000 || i > 600) fs.rmSync(lock, { recursive: true, force: true });
      else await sleep(200);
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function jwtExp(token: string): number | null {
  try {
    const exp = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).exp;
    return exp ? Number(exp) : null;
  } catch {
    return null;
  }
}

/** Fold a token response into the state. A response without a refresh token keeps the old one. */
function apply(state: State, tok: State): State {
  if (!tok.access_token) throw new AuthError("the token response held no access token");
  state.access_token = tok.access_token;
  if (tok.refresh_token) state.refresh_token = tok.refresh_token;
  const ttl = Number(tok.expires_in);
  state.expires_at = Number.isFinite(ttl) ? Math.floor(Date.now() / 1000 + ttl) : jwtExp(tok.access_token); // null: unknown, used until rejected
  state.obtained_at = Math.floor(Date.now() / 1000);
  return state;
}

function fresh(state: State): boolean {
  return state.expires_at == null || state.expires_at - SKEW_S > Date.now() / 1000;
}

async function tokenCall(state: State, form: Record<string, string>): Promise<{ status: number; doc: State }> {
  const full: Record<string, string> = { ...form, client_id: state.client_id };
  if (state.client_secret) full.client_secret = state.client_secret;
  if (state.resource) full.resource = state.resource;
  return request(state.token_endpoint, { form: full });
}

function hint(target: Target, login: string): string {
  return `run: ./mcp-examiner auth ${target.id} login${login === target.policy.authEndpoint ? "" : ` --endpoint ${login}`}`;
}

async function doRefresh(target: Target, login: string, state: State): Promise<State> {
  if (!state.refresh_token) throw new AuthError(`the access token has expired and there is no refresh token; ${hint(target, login)}`);
  const r = await tokenCall(state, { grant_type: "refresh_token", refresh_token: state.refresh_token });
  if (r.status !== 200) throw new AuthError(`refresh failed: ${describe(r.status, r.doc)}; ${hint(target, login)}`);
  save(target, login, apply(state, r.doc));
  return state;
}

/**
 * The access token to send, or null when the target needs none.
 * rejected: a token the server just answered 401 for. A different stored token is returned as it is
 * (another process refreshed); the same one is refreshed. Throws AuthError when there is no usable token.
 */
export async function getToken(target: Target, opts: { rejected?: string; force?: boolean; endpoint?: string } = {}): Promise<string | null> {
  const policy = target.policy;
  const login = policy.loginOf(opts.endpoint);
  if (policy.authMethod === "none") return null;
  if (policy.authMethod === "bearer") {
    const value = (process.env[policy.tokenEnv!] ?? "").trim();
    if (!value) throw new AuthError(`the environment variable ${policy.tokenEnv} is not set; it holds the bearer token for ${target.id}`);
    return value;
  }
  const state = load(target, login);
  if (!state) throw new AuthError(`not logged in to ${target.id}${login === policy.authEndpoint ? "" : ` (${login})`}; ${hint(target, login)}`);
  if (!opts.force && opts.rejected === undefined && fresh(state)) return state.access_token;
  return locked(target, login, async () => {
    const current = load(target, login) ?? state;
    if (!opts.force && fresh(current) && current.access_token !== opts.rejected) return current.access_token;
    return (await doRefresh(target, login, current)).access_token;
  });
}

// ---------------------------------------------------------------- the two grants

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch { /* the URL is printed as well */ }
}

/** busy: what to do when the port cannot be listened on; it depends on where the port came from. */
async function loginBrowser(conf: State, state: State, scope: string, port: number, browser: boolean, busy: string): Promise<State> {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const nonce = crypto.randomBytes(18).toString("base64url");
  const got = await new Promise<Record<string, string>>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname !== new URL(state.redirect_uri).pathname) {
        res.writeHead(404).end();
        return;
      }
      const result = Object.fromEntries(url.searchParams);
      const page = `<!doctype html><meta charset=utf-8><title>mcp-examiner login</title><p style='font:16px sans-serif;margin:3em'>${"code" in result ? "Login received. You can close this tab." : "Login failed. See the terminal."}</p>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(page);
      clearTimeout(timer);
      server.close();
      resolve(result);
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new AuthError("no redirect arrived before the timeout"));
    }, LOGIN_TIMEOUT_MS);
    server.on("error", (e) => {
      clearTimeout(timer);
      reject(new AuthError(`cannot listen on 127.0.0.1:${port} (${e.message}); ${busy}`));
    });
    server.listen(port, "127.0.0.1", () => {
      const params = new URLSearchParams({ response_type: "code", client_id: state.client_id, redirect_uri: state.redirect_uri, state: nonce, code_challenge: challenge, code_challenge_method: "S256" });
      if (scope) params.set("scope", scope);
      if (state.resource) params.set("resource", state.resource);
      const url = conf.authorization_endpoint + (conf.authorization_endpoint.includes("?") ? "&" : "?") + params.toString();
      console.log(`Open this URL to sign in:\n\n  ${url}\n`);
      if (browser) openBrowser(url);
      console.log(`Waiting for the redirect on 127.0.0.1:${port} ...`);
    });
  });
  const a = Buffer.from(got.state ?? ""), b = Buffer.from(nonce);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new AuthError("the redirect carried the wrong state; not using it");
  if (!got.code) throw new AuthError(`authorization failed: ${describe("-", got)}`);
  const r = await tokenCall(state, { grant_type: "authorization_code", code: got.code, redirect_uri: state.redirect_uri, code_verifier: verifier });
  if (r.status !== 200) throw new AuthError(`code exchange failed: ${describe(r.status, r.doc)}`);
  return r.doc;
}

async function loginDevice(conf: State, state: State, scope: string, browser: boolean): Promise<State> {
  if (!conf.device_authorization_endpoint) throw new AuthError("the authorization server has no device authorization endpoint");
  const form: Record<string, string> = { client_id: state.client_id };
  if (scope) form.scope = scope;
  if (state.resource) form.resource = state.resource;
  const d = await request(conf.device_authorization_endpoint, { form });
  const dev = d.doc;
  if (d.status !== 200 || !dev.device_code) throw new AuthError(`device authorization failed: ${describe(d.status, dev)}`);
  const where = dev.verification_uri_complete ?? dev.verification_uri ?? dev.verification_url;
  console.log(`Sign in at:\n\n  ${where}\n\nCode: ${dev.user_code}\n`);
  if (browser && where) openBrowser(where);
  let interval = Math.max(1, Number(dev.interval ?? 5));
  const deadline = Date.now() + Math.min(Number(dev.expires_in ?? 600), 1800) * 1000;
  console.log("Waiting for the sign-in ...");
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    const r = await tokenCall(state, { grant_type: DEVICE_GRANT, device_code: dev.device_code });
    if (r.status === 200 && r.doc.access_token) return r.doc;
    if (r.doc.error === "authorization_pending") continue;
    if (r.doc.error === "slow_down") {
      interval += 5;
      continue;
    }
    throw new AuthError(`device login failed: ${describe(r.status, r.doc)}`);
  }
  throw new AuthError("the device code expired before the sign-in finished");
}

// ---------------------------------------------------------------- commands

function left(state: State): string {
  if (state.expires_at == null) return "expiry unknown";
  const mins = (state.expires_at - Date.now() / 1000) / 60;
  return mins > 0 ? `expires in ${mins.toFixed(0)} min` : `expired ${(-mins).toFixed(0)} min ago`;
}

export async function login(target: Target, opts: { device?: boolean; port?: number; browser?: boolean; newClient?: boolean; endpoint?: string } = {}): Promise<void> {
  const policy = target.policy;
  const login = policy.loginOf(opts.endpoint);
  if (policy.authMethod !== "oauth") throw new AuthError(`${target.id} uses auth.method ${policy.authMethod}; there is nothing to log in to`);
  const fixed = policy.redirectUri ? new URL(policy.redirectUri) : null;
  const port = fixed ? Number(fixed.port) : (opts.port ?? policy.callbackPort ?? DEFAULT_PORT);
  if (fixed && opts.port !== undefined && opts.port !== port) throw new AuthError(`auth.redirect_uri in the policy sets port ${port}; --port cannot change it`);
  if (policy.clientId && opts.newClient) throw new AuthError("the policy names the client (auth.client_id); --new-client registers one and does not apply");
  const busy = fixed ? "the port is the one in auth.redirect_uri, so free it or change the policy and the client's registered address"
    : policy.clientId ? "the port must be the one in the client's registered redirect address; free it, or set auth.callback_port to match another registered address"
    : "pass --port, which registers a new client";
  const conf = await discover(policy.endpoint(login).url!);
  const redirectUri = policy.redirectUri ?? `http://127.0.0.1:${port}${CALLBACK_PATH}`;
  const old = load(target, login) ?? {};
  let state: State = { mcp_url: conf.mcp_url, issuer: conf.issuer, token_endpoint: conf.token_endpoint, resource: conf.resource };
  // A client taken from the policy is not kept once the policy stops naming it.
  const sameClient = old.client_id && !old.client_from_policy && old.issuer === conf.issuer && old.redirect_uri === redirectUri && old.client_name === policy.clientName;
  if (policy.clientId) {
    // A client the server's owner registered: a public client with PKCE, its redirect address fixed at registration.
    Object.assign(state, { client_id: policy.clientId, client_secret: null, redirect_uri: redirectUri, client_name: policy.clientName, client_from_policy: true });
    console.log(`Using the client the policy names (auth.client_id); its registered redirect address must be ${redirectUri}.`);
  } else if (sameClient && !opts.newClient) {
    for (const k of ["client_id", "client_secret", "redirect_uri", "client_name"]) state[k] = old[k];
  } else {
    state = { ...state, ...(await register(conf, redirectUri, policy.clientName)) };
    console.log(`Registered a client named '${policy.clientName}' with the authorization server.`);
  }
  const scope = (policy.endpoint(login).scopes ?? (policy.scopes.length ? policy.scopes : conf.scopes)).join(" ");
  state.scope = scope;
  await locked(target, login, async () => {
    const doc = opts.device ? await loginDevice(conf, state, scope, opts.browser !== false) : await loginBrowser(conf, state, scope, port, opts.browser !== false, busy);
    save(target, login, apply(state, doc));
  });
  console.log(`Logged in. Access token ${left(state)}; refresh token: ${state.refresh_token ? "yes" : "no"}.`);
  console.log(`Wrote ${stateFile(target, login)}.`);
}

export function status(target: Target, endpoint?: string): number {
  const policy = target.policy;
  const login = policy.loginOf(endpoint);
  if (policy.authMethod === "none") {
    console.log(`${target.id} needs no credentials.`);
    return 0;
  }
  if (policy.authMethod === "bearer") {
    const present = Boolean((process.env[policy.tokenEnv!] ?? "").trim());
    console.log(`${target.id} takes a bearer token from ${policy.tokenEnv}: ${present ? "set" : "not set"}.`);
    return present ? 0 : 1;
  }
  const state = load(target, login);
  if (!state) {
    console.log(`Not logged in to ${target.id}.`);
    return 1;
  }
  console.log(`Logged in at ${state.issuer} for ${state.mcp_url}.`);
  console.log(`Access token ${left(state)}; refresh token: ${state.refresh_token ? "yes" : "no"}; scope: ${state.scope || "(none)"}.`);
  console.log(`${state.client_from_policy ? "Client named by the policy (auth.client_id)" : `Registered as '${state.client_name}'`}, redirect ${state.redirect_uri}.`);
  console.log(`File: ${stateFile(target, login)}`);
  return 0;
}

export async function refresh(target: Target, endpoint?: string): Promise<void> {
  const login = target.policy.loginOf(endpoint);
  if (target.policy.authMethod !== "oauth") throw new AuthError("only an OAuth login can be refreshed");
  await getToken(target, { force: true, endpoint });
  console.log(`Refreshed. Access token ${left(load(target, login)!)}.`);
}

export function logout(target: Target, endpoint?: string): void {
  const login = target.policy.loginOf(endpoint);
  const file = stateFile(target, login);
  const had = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  fs.rmSync(file + ".lock", { recursive: true, force: true });
  console.log(had ? `Removed ${file}.` : "Nothing to remove.");
  console.log("The tokens stay valid at the server until they expire or are revoked there.");
}
