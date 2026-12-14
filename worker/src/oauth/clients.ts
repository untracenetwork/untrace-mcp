/**
 * Clients of the hosted sign-in (CONTRACT.md 2.2 and 2.3): dynamic client registration, Client
 * ID Metadata Documents, redirect URI matching, and the app name Drive shows.
 */
import { randomBytes } from "./b64"
import type { ClientRecord, KV } from "./store"
import { getJson, putJson } from "./store"

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
export const CLIENT_TTL_SECONDS = 90 * 24 * 3600
const MAX_REDIRECTS = 10
const CIMD_MAX_BYTES = 16 * 1024
const CIMD_TIMEOUT_MS = 5000

export class RegistrationError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])

/** https (any host, no fragment, no user) or loopback http. Everything else is refused. */
export function redirectUriAllowed(uri: string): boolean {
  if (typeof uri !== "string" || uri.length > 2048) return false
  let u: URL
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  if (u.hash || uri.includes("#") || u.username || u.password) return false
  if (u.protocol === "https:") return u.hostname.length > 0
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname)
  return false
}

function isLoopback(uri: string): boolean {
  try {
    const u = new URL(uri)
    return u.protocol === "http:" && LOOPBACK.has(u.hostname)
  } catch {
    return false
  }
}

/** Exact match, except a loopback redirect matches on any port (RFC 8252 section 7.3). */
export function redirectMatches(registered: readonly string[], uri: string): boolean {
  if (registered.includes(uri)) return true
  if (!isLoopback(uri)) return false
  const u = new URL(uri)
  return registered.some((r) => {
    if (!isLoopback(r)) return false
    const g = new URL(r)
    return g.hostname === u.hostname && g.pathname === u.pathname && g.search === u.search
  })
}

export function newRegisteredClientId(): string {
  let out = "umc_"
  while (out.length < 26) for (const b of randomBytes(32)) if (b < 232 && out.length < 26) out += B58[b % 58]
  return out
}

/** POST /register (RFC 7591), public clients only. */
export async function registerClient(kv: KV, body: unknown, now: number): Promise<ClientRecord> {
  if (!body || typeof body !== "object") throw new RegistrationError("invalid_client_metadata", "The body must be a JSON object.")
  const b = body as Record<string, unknown>
  const method = b.token_endpoint_auth_method ?? "none"
  if (method !== "none") throw new RegistrationError("invalid_client_metadata", 'Only public clients: token_endpoint_auth_method must be "none" (PKCE is the proof).')
  const uris = b.redirect_uris
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > MAX_REDIRECTS) throw new RegistrationError("invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECTS} addresses.`)
  for (const u of uris) if (!redirectUriAllowed(u as string)) throw new RegistrationError("invalid_redirect_uri", "Each redirect URI must be https, or http on 127.0.0.1, localhost or [::1], with no fragment.")
  const grants = b.grant_types ?? ["authorization_code"]
  if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) throw new RegistrationError("invalid_client_metadata", "grant_types: authorization_code and refresh_token only.")
  const types = b.response_types ?? ["code"]
  if (!Array.isArray(types) || types.some((t) => t !== "code")) throw new RegistrationError("invalid_client_metadata", 'response_types: "code" only.')
  const name = typeof b.client_name === "string" ? b.client_name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "").trim().slice(0, 100) : undefined
  const rec: ClientRecord = { client_id: newRegisteredClientId(), redirect_uris: uris as string[], client_id_issued_at: Math.floor(now / 1000), ...(name ? { client_name: name } : {}) }
  await putJson(kv, `client:${rec.client_id}`, rec, CLIENT_TTL_SECONDS)
  return rec
}

export function isMetadataUrl(clientId: string): boolean {
  try {
    const u = new URL(clientId)
    return u.protocol === "https:" && u.pathname.length > 1 && !u.hash && !u.username
  } catch {
    return false
  }
}

/**
 * A Client ID Metadata Document: fetched without redirects, at most 5 s and 16 KB, JSON, cached
 * an hour. Its client_id must be the URL itself.
 */
export async function metadataClient(kv: KV, clientId: string, f: typeof fetch): Promise<ClientRecord | null> {
  const cached = await getJson<ClientRecord>(kv, `cimd:${clientId}`)
  if (cached) return cached
  let text: string
  try {
    const res = await f(clientId, { redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(CIMD_TIMEOUT_MS) })
    if (res.status !== 200) return null
    const declared = Number(res.headers.get("content-length"))
    if (Number.isFinite(declared) && declared > CIMD_MAX_BYTES) return null
    text = await res.text()
  } catch {
    return null
  }
  if (text.length > CIMD_MAX_BYTES) return null
  let doc: Record<string, unknown>
  try {
    doc = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
  if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return null
  const uris = (doc.redirect_uris as unknown[]).filter((u): u is string => typeof u === "string" && redirectUriAllowed(u)).slice(0, MAX_REDIRECTS)
  if (!uris.length) return null
  const rec: ClientRecord = { client_id: clientId, redirect_uris: uris, client_id_issued_at: 0, ...(typeof doc.client_name === "string" ? { client_name: doc.client_name.slice(0, 100) } : {}) }
  await putJson(kv, `cimd:${clientId}`, rec, 3600)
  return rec
}

export async function loadClient(kv: KV, clientId: string, f: typeof fetch): Promise<ClientRecord | null> {
  if (isMetadataUrl(clientId)) return metadataClient(kv, clientId, f)
  if (!/^umc_[1-9A-HJ-NP-Za-km-z]{22}$/.test(clientId)) return null
  return getJson<ClientRecord>(kv, `client:${clientId}`)
}

const CHATGPT_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/

/**
 * The name Drive shows on the approve screen. It comes from the redirect URI (and the VS Code
 * metadata URL), never from client_name alone: anyone can register any name.
 */
export function trustedName(redirectUri: string, client: ClientRecord): string {
  if (redirectUri === "https://claude.ai/api/mcp/auth_callback" || redirectUri === "https://claude.com/api/mcp/auth_callback") return "Claude"
  if (redirectUri === "https://chatgpt.com/connector_platform_oauth_redirect" || CHATGPT_CALLBACK.test(redirectUri)) return "ChatGPT"
  if (redirectUri === "https://vscode.dev/redirect" || client.client_id === "https://vscode.dev/oauth/client-metadata.json") return "VS Code"
  if (redirectUri === "https://www.cursor.com/agents/mcp/oauth/callback") return "Cursor"
  if (isLoopback(redirectUri)) {
    const base = "App on this computer"
    const extra = client.client_name ? `${base} (${client.client_name})` : base
    return extra.length <= 64 ? extra : base
  }
  const host = new URL(redirectUri).host
  const name = `Unverified app at ${host}`
  return name.length <= 64 ? name : `${name.slice(0, 63)}…`
}
