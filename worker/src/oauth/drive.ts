/**
 * The Drive side of a hosted sign-in (CONTRACT.md sections 3 and 4): the /connect request for
 * kind `mcp`, the confirm, the Drive token, and the write-only upload.
 *
 * The connect fields, the signed message and the confirm message are untrace-drive
 * docs/api/connect.md section 3, unchanged; test/worker-oauth.test.ts checks them against that
 * document's fixed test vector.
 */
import { UntraceIntegrityError, encryptUte1, newFileKey, sealToPublicKey, verifyShareKey } from "@untracenetwork/sdk"

import { b64u, fromB64, randomToken, sha256B64u, utf8 } from "./b64"

export const CONNECT_FIELDS = ["v", "kind", "cid", "sp", "bp", "ks", "oh", "code", "name", "cb", "state", "ch", "iat"] as const
export type ConnectFields = Record<(typeof CONNECT_FIELDS)[number], string>
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

export function connectMessage(f: ConnectFields): string {
  return ["untrace:connect:v1", ...CONNECT_FIELDS.map((k) => `${k}=${f[k]}`)].join("\n")
}

export function confirmMessage(pathId: string, nonceOrCode: string, verifier: string): string {
  return `untrace:connect-confirm:v1\n${pathId}\n${nonceOrCode}\n${verifier}`
}

/** PKCE S256 of the connect verifier: SHA-256 of its base64url text, base64url. */
export const challengeOf = (verifier: string) => sha256B64u(verifier)

export function newCode(rand: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  return [...rand(6)].map((b) => CODE_ALPHABET[b % 32]).join("")
}

/** `https://drive.../connect#<fields>&sig=...`, URL-encoded like URLSearchParams. */
export function connectUrl(driveOrigin: string, f: ConnectFields, sig: string): string {
  const q = new URLSearchParams()
  for (const k of CONNECT_FIELDS) q.set(k, f[k])
  q.set("sig", sig)
  return `${driveOrigin}/connect#${q.toString()}`
}

// -- Drive calls --------------------------------------------------------------------------------

export class DriveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "DriveError"
  }
}

type Fetch = typeof fetch

async function answer(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    body = {}
  }
  if (!res.ok) {
    const code = typeof body.code === "string" ? body.code : typeof body.error === "string" ? body.error : `http_${res.status}`
    throw new DriveError(res.status, code, typeof body.message === "string" ? body.message : `Drive answered ${res.status}`)
  }
  return body
}

/** The loopback-form confirm (connect.md section 3): proves the Worker holds the key and the browser's nonce. */
export async function confirmLink(f: Fetch, driveOrigin: string, linkId: string, body: { n: string; verifier: string; sig: string }) {
  const res = await f(`${driveOrigin}/api/connect/${encodeURIComponent(linkId)}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  return answer(res)
}

export interface DriveToken {
  token: string
  scopes: string[]
  expiresAt: number
}

/** A Drive token for the agent key, by the OAuth value (client credentials). */
export async function driveToken(f: Fetch, driveOrigin: string, cid: string, oauth: string, now: number): Promise<DriveToken> {
  const res = await f(`${driveOrigin}/api/v1/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: cid, client_secret: oauth }).toString(),
  })
  const b = await answer(res)
  if (typeof b.access_token !== "string" || String(b.token_type).toLowerCase() !== "bearer") throw new DriveError(502, "server_error", "Drive sent a malformed token answer")
  const ttl = Number(b.expires_in)
  return { token: b.access_token, scopes: typeof b.scope === "string" ? b.scope.split(" ").filter(Boolean) : [], expiresAt: now + (Number.isFinite(ttl) && ttl > 0 ? ttl : 900) * 1000 }
}

/** The owner's sharing key, signature checked (the SDK's verifyShareKey). */
export async function ownerShareKey(f: Fetch, driveOrigin: string, token: string): Promise<Uint8Array> {
  const rec = await answer(await f(`${driveOrigin}/api/v1/owner/share-key`, { headers: { authorization: `Bearer ${token}` } }))
  const r = rec as { wallet?: string; publicKey?: string; keySignature?: string }
  if (typeof r.wallet !== "string" || typeof r.publicKey !== "string" || typeof r.keySignature !== "string" || !verifyShareKey(r as Required<typeof r>)) {
    throw new UntraceIntegrityError("untrace: the owner's sharing key signature does not verify; nothing was uploaded")
  }
  const pk = fromB64(r.publicKey)
  if (pk.length !== 32) throw new UntraceIntegrityError("untrace: the owner's sharing key is not 32 bytes")
  return pk
}

export const AGENT_VAULT = "Agent documents"

/**
 * Encrypt one document and upload it write-only (CONTRACT.md 4.5 and 4.6): a fresh file key, the
 * index entry sealed to the owner's sharing key, the key's own copy sealed to its throwaway box
 * key (so it opens nowhere) and holding no key. The file key and both secrets are dropped when
 * this returns.
 */
export async function uploadWriteOnly(
  f: Fetch,
  driveOrigin: string,
  token: string,
  input: { plain: Uint8Array; name: string; mime: string; boxPublicKey: Uint8Array; now: Date }
): Promise<{ fileToken: string; size: number }> {
  const ownerKey = await ownerShareKey(f, driveOrigin, token)
  const fileKey = newFileKey()
  let body: Uint8Array
  const fileToken = randomToken()
  const deleteSecret = randomToken()
  const readSecret = randomToken()
  const createdAt = input.now.toISOString()
  let sealed: string
  try {
    body = await encryptUte1(input.plain, fileKey)
    const entry = {
      v: 2,
      file_id: crypto.randomUUID(),
      name: input.name,
      mime: input.mime,
      size: body.length,
      created_at: createdAt,
      file_key: b64u(fileKey),
      file_token: fileToken,
      delete_secret: deleteSecret,
      read_secret: readSecret,
      folder_id: null,
      vault: AGENT_VAULT,
    }
    sealed = sealToPublicKey(utf8(JSON.stringify(entry)), ownerKey)
  } finally {
    fileKey.fill(0)
  }
  const selfSealed = sealToPublicKey(utf8(JSON.stringify({ v: 1, app: "untrace-mcp-hosted", name: input.name, created_at: createdAt })), input.boxPublicKey)
  const boundary = `untrace-${randomToken().slice(0, 24)}`
  const head = utf8(
    `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ fileToken, deleteSecret, readSecret, selfSealed, sealed, vault: true })}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`
  )
  const tail = utf8(`\r\n--${boundary}--\r\n`)
  const form = new Uint8Array(head.length + body.length + tail.length)
  form.set(head, 0)
  form.set(body, head.length)
  form.set(tail, head.length + body.length)
  const res = await f(`${driveOrigin}/api/v1/device-files/upload`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${boundary}` },
    body: form,
  })
  await answer(res)
  return { fileToken, size: body.length }
}
