/**
 * The hosted sign-in (CONTRACT.md section 2): the Worker is the OAuth authorization server for AI
 * apps (Claude, ChatGPT, Cursor, VS Code), and the owner approves on drive.untrace.network/connect
 * (kind `mcp`). Only on when HOSTED_OAUTH is "1" and TOKEN_KEY and OAUTH_KV are set; otherwise
 * every route here answers 404 and /mcp is the keyless server, as before.
 *
 * Nothing here can read the owner's data: the connection's key has a throwaway box key (see
 * agent-key.ts) and Drive gives it the upload scope only. See CONTRACT.md section 0.
 */
import { b64u, fromB64, randomToken, sameString, sha256B64u, sha256Hex } from "./b64"
import { makeAgentKey, sign } from "./agent-key"
import { RegistrationError, loadClient, redirectMatches, registerClient, trustedName } from "./clients"
import { DriveError, challengeOf, confirmLink, confirmMessage, connectMessage, connectUrl, driveToken, newCode, type ConnectFields } from "./drive"
import {
  getJson,
  putJson,
  seal,
  tokenKey,
  unseal,
  type AccessClaims,
  type ClientRecord,
  type CodeRecord,
  type GrantRecord,
  type KV,
  type PendingRecord,
  type RefreshRecord,
} from "./store"

export const SCOPE = "artifacts:write"
export const DEFAULT_PUBLIC_ORIGIN = "https://mcp.untrace.network"
export const DEFAULT_DRIVE = "https://drive.untrace.network"
export const COOKIE = "__Host-untrace_connect"
export const PENDING_TTL = 15 * 60
export const CODE_TTL = 60
export const ACCESS_TTL = 3600
export const REFRESH_TTL = 30 * 24 * 3600
export const REGISTER_PER_MINUTE = 10

export interface OAuthEnv {
  HOSTED_OAUTH?: string
  TOKEN_KEY?: string
  OAUTH_KV?: KV
  PUBLIC_ORIGIN?: string
  DRIVE_ORIGIN?: string
  /** Workers Rate Limiting binding for POST /register (10 a minute per IP). Missing: no limit. */
  REGISTER_LIMITER?: { limit(o: { key: string }): Promise<{ success: boolean }> }
}

/** Tests inject these; production uses the globals. */
export interface Deps {
  fetch: typeof fetch
  now: () => number
}

/** The only outbound calls: Drive (connect confirm, token, share key, upload) and client metadata documents. */
export const DEFAULT_DEPS: Deps = { fetch: (input, init) => globalThis.fetch(input, init), now: () => Date.now() }

export interface OAuthConfig {
  kv: KV
  key: Uint8Array
  origin: string
  resource: string
  drive: string
  callback: string
}

/** The sign-in config, or null when the hosted sign-in is off or not fully set up. */
export function oauthConfig(env: OAuthEnv): OAuthConfig | null {
  if (env.HOSTED_OAUTH !== "1" || !env.OAUTH_KV) return null
  const key = tokenKey(env.TOKEN_KEY)
  if (!key) return null
  const origin = (env.PUBLIC_ORIGIN || DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/, "")
  const drive = (env.DRIVE_ORIGIN || DEFAULT_DRIVE).replace(/\/+$/, "")
  return { kv: env.OAUTH_KV, key, origin, resource: `${origin}/mcp`, drive, callback: `${origin}/oauth/callback` }
}

/**
 * Is `value` (an RFC 8707 `resource` from the app) this server? Apps send the URL the owner typed in
 * canonical form, so `https://mcp.untrace.network`, `https://mcp.untrace.network/` and
 * `https://MCP.untrace.network:443/mcp/` all name it. Compared as URLs (scheme and host lowercase,
 * default port dropped, no query or fragment), not byte for byte: Claude's connector sends the root
 * with a trailing slash when the owner pastes the bare host, and a strict compare bounced it straight
 * back to the app (blank sign-in sheet, "connect_incomplete"). Only this origin's root and /mcp match.
 */
export function resourceMatches(cfg: Pick<OAuthConfig, "origin" | "resource">, value: string): boolean {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return false
  }
  if (u.search || u.hash || u.username || u.password) return false
  if (u.origin !== new URL(cfg.origin).origin) return false
  const path = u.pathname.replace(/\/$/, "")
  return path === "" || path === new URL(cfg.resource).pathname
}

// -- responses ----------------------------------------------------------------------------------

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" }
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Protocol-Version", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" }

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...NO_STORE, ...CORS, ...extra } })

const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status)

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
function page(title: string, text: string, status = 400, extra: Record<string, string> = {}): Response {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#111}h1{font-size:1.25rem}</style></head><body><h1>${esc(title)}</h1><p>${esc(text)}</p></body></html>`
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", ...NO_STORE, ...extra } })
}

function redirect(to: string, extra: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { Location: to, "Referrer-Policy": "no-referrer", ...NO_STORE, ...extra } })
}

/** `redirect_uri` with the params added (state and iss always, RFC 9207). */
function backToApp(cfg: OAuthConfig, redirectUri: string, params: Record<string, string>, state: string | null, extra: Record<string, string> = {}): Response {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  if (state != null) u.searchParams.set("state", state)
  u.searchParams.set("iss", cfg.origin)
  return redirect(u.toString(), extra)
}

const clearCookie = { "Set-Cookie": `${COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax` }

// -- discovery ----------------------------------------------------------------------------------

export function protectedResourceMetadata(cfg: OAuthConfig) {
  return { resource: cfg.resource, authorization_servers: [cfg.origin], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Untrace" }
}

export function authorizationServerMetadata(cfg: OAuthConfig) {
  return {
    issuer: cfg.origin,
    authorization_endpoint: `${cfg.origin}/authorize`,
    token_endpoint: `${cfg.origin}/token`,
    registration_endpoint: `${cfg.origin}/register`,
    revocation_endpoint: `${cfg.origin}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  }
}

/** The 401 an app gets on /mcp without a valid token: where to sign in (MCP spec, RFC 9728). */
export function unauthorized(cfg: OAuthConfig, error?: "invalid_token"): Response {
  const parts = [`resource_metadata="${cfg.origin}/.well-known/oauth-protected-resource/mcp"`, `scope="${SCOPE}"`]
  if (error) parts.unshift(`error="${error}"`)
  return json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Sign in to Untrace: your app opens the Untrace sign-in page, then you approve the connection in Untrace Drive." } },
    401,
    { "WWW-Authenticate": `Bearer ${parts.join(", ")}`, "Access-Control-Expose-Headers": "WWW-Authenticate" }
  )
}

// -- /authorize ---------------------------------------------------------------------------------

async function authorize(cfg: OAuthConfig, request: Request, deps: Deps): Promise<Response> {
  const q = new URL(request.url).searchParams
  const clientId = q.get("client_id") ?? ""
  const redirectUri = q.get("redirect_uri") ?? ""
  const client = clientId ? await loadClient(cfg.kv, clientId, deps.fetch) : null
  if (!client) return page("Unknown app", "This app is not registered with Untrace. Remove the Untrace connector in your app and add it again.")
  if (!redirectUri || !redirectMatches(client.redirect_uris, redirectUri)) return page("Wrong return address", "This app asked to come back to an address it did not register. Nothing was shared.")
  const state = q.get("state")
  const fail = (error: string, description: string) => backToApp(cfg, redirectUri, { error, error_description: description }, state)

  if (q.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code")
  const challenge = q.get("code_challenge") ?? ""
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "PKCE with S256 is required")
  const asked = q.get("resource")
  if (asked != null && !resourceMatches(cfg, asked)) return fail("invalid_target", `resource must be ${cfg.resource}`)
  // Stored canonical: the token's audience is always cfg.resource, whatever spelling the app sent.
  const resource = asked == null ? null : cfg.resource
  const scope = q.get("scope")
  if (scope != null && scope.split(" ").some((s) => s && s !== SCOPE)) return fail("invalid_scope", `the only scope is ${SCOPE}`)

  const name = trustedName(redirectUri, client)
  const agent = await makeAgentKey()
  try {
    const verifier = randomToken()
    const connectState = randomToken()
    const fields: ConnectFields = {
      v: "1",
      kind: "mcp",
      cid: agent.cid,
      sp: agent.sp,
      bp: agent.bp,
      ks: agent.ks,
      oh: agent.oh,
      code: newCode(),
      name,
      cb: cfg.callback,
      state: connectState,
      ch: await challengeOf(verifier),
      iat: String(deps.now()),
    }
    const sig = await sign(agent.signSeed, connectMessage(fields))
    const binding = randomToken()
    const pending: PendingRecord = {
      clientId: client.client_id,
      redirectUri,
      appState: state,
      challenge,
      resource,
      name,
      cid: agent.cid,
      bp: agent.bp,
      keySealed: await seal(cfg.key, { signSeed: b64u(agent.signSeed), oauth: agent.oauth }),
      verifier,
      binding: await sha256Hex(binding),
    }
    await putJson(cfg.kv, `pending:${await sha256Hex(connectState)}`, pending, PENDING_TTL)
    return redirect(connectUrl(cfg.drive, fields, sig), { "Set-Cookie": `${COOKIE}=${binding}; Max-Age=${PENDING_TTL}; Path=/; Secure; HttpOnly; SameSite=Lax` })
  } finally {
    agent.signSeed.fill(0)
  }
}

// -- /oauth/callback ----------------------------------------------------------------------------

function cookieOf(request: Request): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=")
    if (k === COOKIE) return v.join("=")
  }
  return null
}

async function callback(cfg: OAuthConfig, request: Request, deps: Deps): Promise<Response> {
  const q = new URL(request.url).searchParams
  const state = q.get("state") ?? ""
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return page("This sign-in expired", "Start again in your app.")
  const pendingKey = `pending:${await sha256Hex(state)}`
  const pending = await getJson<PendingRecord>(cfg.kv, pendingKey)
  if (!pending) return page("This sign-in expired", "Start again in your app.", 400, clearCookie)

  const cookie = cookieOf(request)
  if (!cookie || !sameString(await sha256Hex(cookie), pending.binding)) {
    // Not the browser that started it: confirm nothing, and leave the pending sign-in alone so
    // a stray link cannot cancel the real one.
    return page("Finish signing in in the browser you started in", "Open your app again from the same browser, or start again in your app.", 403)
  }
  await cfg.kv.delete(pendingKey)

  if (q.get("error")) return backToApp(cfg, pending.redirectUri, { error: "access_denied", error_description: "The owner did not allow the connection" }, pending.appState, clearCookie)

  const link = q.get("link") ?? ""
  const n = q.get("n") ?? ""
  if (!/^[A-Za-z0-9-]{1,64}$/.test(link) || !/^[A-Za-z0-9_-]{16,128}$/.test(n)) return backToApp(cfg, pending.redirectUri, { error: "access_denied", error_description: "Drive sent an incomplete answer" }, pending.appState, clearCookie)

  const key = await unseal<{ signSeed: string; oauth: string }>(cfg.key, pending.keySealed)
  if (!key) return backToApp(cfg, pending.redirectUri, { error: "server_error", error_description: "The sign-in could not be finished. Start again." }, pending.appState, clearCookie)
  const seed = fromB64(key.signSeed)
  try {
    try {
      await confirmLink(deps.fetch, cfg.drive, link, { n, verifier: pending.verifier, sig: await sign(seed, confirmMessage(link, n, pending.verifier)) })
    } catch {
      return backToApp(cfg, pending.redirectUri, { error: "access_denied", error_description: "Untrace Drive did not confirm the connection" }, pending.appState, clearCookie)
    }
  } finally {
    seed.fill(0)
  }

  // Prove the key signs in, and that Drive gave it no read scope (CONTRACT.md 4.5).
  try {
    const t = await driveToken(deps.fetch, cfg.drive, pending.cid, key.oauth, deps.now())
    if (t.scopes.some((s) => s !== "upload")) {
      await revokeDriveKey(cfg, deps, t.token)
      return backToApp(cfg, pending.redirectUri, { error: "access_denied", error_description: "Untrace Drive gave this connection more than upload access; it was refused" }, pending.appState, clearCookie)
    }
  } catch {
    return backToApp(cfg, pending.redirectUri, { error: "server_error", error_description: "The new connection could not sign in to Untrace Drive. Start again." }, pending.appState, clearCookie)
  }

  const grant: GrantRecord = { cid: pending.cid, oauthSealed: await seal(cfg.key, { oauth: key.oauth }), bp: pending.bp, clientId: pending.clientId, name: pending.name, createdAt: deps.now() }
  await putJson(cfg.kv, `grant:${link}`, grant)
  const code = randomToken()
  const rec: CodeRecord = { linkId: link, clientId: pending.clientId, redirectUri: pending.redirectUri, challenge: pending.challenge, resource: pending.resource }
  await putJson(cfg.kv, `code:${await sha256Hex(code)}`, rec, CODE_TTL)
  return backToApp(cfg, pending.redirectUri, { code }, pending.appState, clearCookie)
}

/** Best effort: Drive's "revoke this key" for the key's own token. */
async function revokeDriveKey(cfg: OAuthConfig, deps: Deps, token: string): Promise<void> {
  try {
    await deps.fetch(`${cfg.drive}/api/v1/keys/self/revoke`, { method: "POST", headers: { authorization: `Bearer ${token}` } })
  } catch {
    // the grant is not stored either way, so the key is unusable from here
  }
}

// -- /token -------------------------------------------------------------------------------------

async function readForm(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? ""
  const text = await request.text()
  if (text.length > 8192) return {}
  if (type.includes("application/json")) {
    try {
      const o = JSON.parse(text) as Record<string, unknown>
      return Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "string")) as Record<string, string>
    } catch {
      return {}
    }
  }
  return Object.fromEntries(new URLSearchParams(text))
}

async function issueTokens(cfg: OAuthConfig, deps: Deps, lid: string, clientId: string, family: string) {
  const grant = await getJson<GrantRecord>(cfg.kv, `grant:${lid}`)
  if (!grant) return null
  const claims: AccessClaims = { v: 1, lid, cid: grant.cid, azp: clientId, aud: cfg.resource, scope: SCOPE, exp: deps.now() + ACCESS_TTL * 1000 }
  const access = `uta_${await seal(cfg.key, claims)}`
  const refresh = `utr_${randomToken()}`
  const r: RefreshRecord = { lid, clientId, family, exp: deps.now() + REFRESH_TTL * 1000 }
  await putJson(cfg.kv, `refresh:${await sha256Hex(refresh)}`, r, REFRESH_TTL)
  await putJson(cfg.kv, `family:${family}`, { lid, live: await sha256Hex(refresh) }, REFRESH_TTL)
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE }
}

async function token(cfg: OAuthConfig, request: Request, deps: Deps): Promise<Response> {
  const p = await readForm(request)
  if (p.grant_type === "authorization_code") {
    const code = p.code ?? ""
    const codeKey = `code:${await sha256Hex(code)}`
    const rec = code ? await getJson<CodeRecord>(cfg.kv, codeKey) : null
    if (!rec) return oauthError("invalid_grant", "The code is unknown, used or expired.")
    await cfg.kv.delete(codeKey) // single use
    if (p.client_id !== rec.clientId) return oauthError("invalid_grant", "The code was issued to another client.")
    if (p.redirect_uri !== rec.redirectUri) return oauthError("invalid_grant", "redirect_uri does not match the one used to sign in.")
    if (p.resource != null && !resourceMatches(cfg, p.resource)) return oauthError("invalid_target", `resource must be ${cfg.resource}`)
    if (!p.code_verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier) || !sameString(await sha256B64u(p.code_verifier), rec.challenge)) return oauthError("invalid_grant", "The PKCE code_verifier does not match.")
    const out = await issueTokens(cfg, deps, rec.linkId, rec.clientId, randomToken())
    return out ? json(out) : oauthError("invalid_grant", "This connection was removed. Sign in again.")
  }
  if (p.grant_type === "refresh_token") {
    const raw = p.refresh_token ?? ""
    const h = await sha256Hex(raw)
    const rec = raw.startsWith("utr_") ? await getJson<RefreshRecord>(cfg.kv, `refresh:${h}`) : null
    if (!rec || rec.exp < deps.now()) return oauthError("invalid_grant", "The refresh token is unknown or expired. Sign in again.")
    if (p.client_id && p.client_id !== rec.clientId) return oauthError("invalid_grant", "The refresh token was issued to another client.")
    const fam = await getJson<{ lid: string; live: string }>(cfg.kv, `family:${rec.family}`)
    if (!fam || fam.live !== h) {
      // A rotated-out token came back: someone else may hold the family. End all of it.
      await cfg.kv.delete(`family:${rec.family}`)
      await cfg.kv.delete(`refresh:${h}`)
      return oauthError("invalid_grant", "This refresh token was already used. Sign in again.")
    }
    // Keep the old record until it expires: if it ever comes back, the check above ends the family.
    const out = await issueTokens(cfg, deps, rec.lid, rec.clientId, rec.family)
    return out ? json(out) : oauthError("invalid_grant", "This connection was removed. Sign in again.")
  }
  return oauthError("unsupported_grant_type", "grant_type is authorization_code or refresh_token.")
}

async function revoke(cfg: OAuthConfig, request: Request): Promise<Response> {
  const p = await readForm(request)
  const raw = p.token ?? ""
  if (raw.startsWith("utr_")) {
    const h = await sha256Hex(raw)
    const rec = await getJson<RefreshRecord>(cfg.kv, `refresh:${h}`)
    if (rec) {
      await cfg.kv.delete(`family:${rec.family}`)
      await cfg.kv.delete(`refresh:${h}`)
    }
  }
  return new Response(null, { status: 200, headers: { ...NO_STORE, ...CORS } }) // RFC 7009: 200 either way
}

async function register(cfg: OAuthConfig, env: OAuthEnv, request: Request, deps: Deps): Promise<Response> {
  if (env.REGISTER_LIMITER) {
    try {
      const { success } = await env.REGISTER_LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" })
      if (!success) return json({ error: "slow_down", error_description: `At most ${REGISTER_PER_MINUTE} registrations a minute.` }, 429, { "Retry-After": "60" })
    } catch {
      // a limiter outage must not block sign-in
    }
  }
  let body: unknown
  try {
    const text = await request.text()
    if (text.length > 16384) return oauthError("invalid_client_metadata", "The registration is too large.")
    body = JSON.parse(text)
  } catch {
    return oauthError("invalid_client_metadata", "The body must be JSON.")
  }
  try {
    const rec: ClientRecord = await registerClient(cfg.kv, body, deps.now())
    return json({ ...rec, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }, 201)
  } catch (err) {
    if (err instanceof RegistrationError) return oauthError(err.code, err.message)
    throw err
  }
}

// -- the bearer check on /mcp ----------------------------------------------------------------------

export interface Session {
  lid: string
  cid: string
  name: string
  bp: string
  /** A Drive token for this connection (cached per isolate for its own lifetime). */
  driveToken(): Promise<string>
  /** Drive said the key is gone: forget the connection. */
  forget(): Promise<void>
}

const driveTokens = new Map<string, { token: string; expiresAt: number }>()

/** The session for a Bearer token, or a 401 Response. */
export async function authenticate(cfg: OAuthConfig, request: Request, deps: Deps): Promise<Session | Response> {
  const header = request.headers.get("authorization")
  if (!header) return unauthorized(cfg)
  const m = /^Bearer (uta_[A-Za-z0-9_-]{20,8192})$/.exec(header)
  if (!m) return unauthorized(cfg, "invalid_token") // a token was sent but is not one of ours (RFC 6750)
  const claims = await unseal<AccessClaims>(cfg.key, m[1]!.slice(4))
  if (!claims || claims.v !== 1 || claims.aud !== cfg.resource || claims.scope !== SCOPE || !(claims.exp > deps.now())) return unauthorized(cfg, "invalid_token")
  const grant = await getJson<GrantRecord>(cfg.kv, `grant:${claims.lid}`)
  if (!grant || grant.cid !== claims.cid) return unauthorized(cfg, "invalid_token")
  return {
    lid: claims.lid,
    cid: grant.cid,
    name: grant.name,
    bp: grant.bp,
    async driveToken() {
      const hit = driveTokens.get(claims.lid)
      if (hit && hit.expiresAt - 30_000 > deps.now()) return hit.token
      const sealed = await unseal<{ oauth: string }>(cfg.key, grant.oauthSealed)
      if (!sealed) throw new DriveError(401, "invalid_client", "This connection can no longer sign in.")
      const t = await driveToken(deps.fetch, cfg.drive, grant.cid, sealed.oauth, deps.now())
      if (t.scopes.some((s) => s !== "upload")) throw new DriveError(403, "scope_too_wide", "Untrace Drive gave this connection more than upload access; refused.")
      driveTokens.set(claims.lid, { token: t.token, expiresAt: t.expiresAt })
      return t.token
    },
    async forget() {
      driveTokens.delete(claims.lid)
      await cfg.kv.delete(`grant:${claims.lid}`)
    },
  }
}

/** Test hook: forget cached Drive tokens. */
export function resetDriveTokenCache(): void {
  driveTokens.clear()
}

/** The OAuth routes. null: not an OAuth route (the caller goes on). */
export async function handleOAuth(request: Request, env: OAuthEnv, deps: Deps): Promise<Response | null> {
  const { pathname } = new URL(request.url)
  const known =
    pathname.startsWith("/.well-known/oauth-protected-resource") ||
    pathname.startsWith("/.well-known/oauth-authorization-server") ||
    pathname === "/.well-known/openid-configuration" ||
    ["/authorize", "/token", "/register", "/revoke", "/oauth/callback"].includes(pathname)
  if (!known) return null
  const cfg = oauthConfig(env)
  if (!cfg) return null // off: the Worker answers 404 as before
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })

  if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") return json(protectedResourceMetadata(cfg), 200, { "Cache-Control": "public, max-age=300" })
  if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/oauth-authorization-server/mcp" || pathname === "/.well-known/openid-configuration") {
    return json(authorizationServerMetadata(cfg), 200, { "Cache-Control": "public, max-age=300" })
  }
  if (pathname === "/authorize" && request.method === "GET") return authorize(cfg, request, deps)
  if (pathname === "/oauth/callback" && request.method === "GET") return callback(cfg, request, deps)
  if (pathname === "/token" && request.method === "POST") return token(cfg, request, deps)
  if (pathname === "/register" && request.method === "POST") return register(cfg, env, request, deps)
  if (pathname === "/revoke" && request.method === "POST") return revoke(cfg, request)
  return json({ error: "method_not_allowed" }, 405)
}
