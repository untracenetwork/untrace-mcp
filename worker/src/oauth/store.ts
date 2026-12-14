/**
 * The hosted sign-in's storage (CONTRACT.md section 2): Workers KV, plus sealing under the
 * Worker's TOKEN_KEY. Sealing is the SDK's UTE1 with TOKEN_KEY as the key. This file does no
 * cryptography of its own.
 *
 * What KV holds: registered clients, a 15-minute pending sign-in, a 60-second authorization code,
 * refresh tokens (by hash), and one grant per connection holding the agent key's OAuth value
 * sealed. No document, no file key, no owner key, no box secret.
 */
import { decryptUte1, encryptUte1 } from "@untracenetwork/sdk"

import { b64u, fromB64, fromUtf8, utf8 } from "./b64"

/** The Workers KV methods used here (a Map-backed fake in tests). */
export interface KV {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
}

export async function getJson<T>(kv: KV, key: string): Promise<T | null> {
  const v = await kv.get(key)
  if (v == null) return null
  try {
    return JSON.parse(v) as T
  } catch {
    return null
  }
}

export const putJson = (kv: KV, key: string, value: unknown, ttlSeconds?: number) =>
  kv.put(key, JSON.stringify(value), ttlSeconds ? { expirationTtl: Math.max(60, Math.ceil(ttlSeconds)) } : undefined)

/** TOKEN_KEY: 32 bytes, base64url. Anything else: the hosted sign-in stays off. */
export function tokenKey(raw: string | undefined): Uint8Array | null {
  if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null
  const k = fromB64(raw)
  return k.length === 32 ? k : null
}

export async function seal(key: Uint8Array, value: unknown): Promise<string> {
  return b64u(await encryptUte1(utf8(JSON.stringify(value)), key))
}

/** Opens what seal() made with the same key; null for anything else (never throws). */
export async function unseal<T>(key: Uint8Array, sealed: string): Promise<T | null> {
  try {
    return JSON.parse(fromUtf8(await decryptUte1(fromB64(sealed), key))) as T
  } catch {
    return null
  }
}

// -- records ------------------------------------------------------------------------------------

export interface ClientRecord {
  client_id: string
  client_name?: string
  redirect_uris: string[]
  client_id_issued_at: number
}

export interface PendingRecord {
  clientId: string
  redirectUri: string
  appState: string | null
  challenge: string
  resource: string | null
  name: string
  cid: string
  bp: string
  /** { signSeed, oauth } sealed under TOKEN_KEY. The client secret itself is never stored. */
  keySealed: string
  verifier: string
  /** SHA-256 (hex) of the browser cookie that started this sign-in. */
  binding: string
}

export interface GrantRecord {
  cid: string
  /** The agent key's OAuth value, sealed under TOKEN_KEY: the only lasting credential. */
  oauthSealed: string
  bp: string
  clientId: string
  name: string
  createdAt: number
}

export interface CodeRecord {
  linkId: string
  clientId: string
  redirectUri: string
  challenge: string
  resource: string | null
}

export interface RefreshRecord {
  lid: string
  clientId: string
  family: string
  exp: number
}

/** What an access token carries (sealed, opaque to the app). */
export interface AccessClaims {
  v: 1
  lid: string
  cid: string
  azp: string
  aud: string
  scope: string
  exp: number
}
