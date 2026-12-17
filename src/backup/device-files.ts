/**
 * Device uploads into the owner's Drive (Drive `/api/v1/device-files`, the
 * user-key path), for database backups. Ported from untracenetwork/untrace-cli
 * src/device-files.ts at main 86599fee8e84dacb53a24e74d65ffe121db250f3; keep the
 * two in step (the records are the same, so either tool lists and restores the
 * other's backups made with the same key). This server encrypts here and Drive
 * only ever stores ciphertext:
 *
 *   POST   /api/v1/device-files/upload                 multipart: meta (JSON) + file (UTE1)
 *   GET    /api/v1/device-files                        this key's own uploads
 *   POST   /api/v1/device-files/{fileToken}/content    { readSecret } -> the UTE1 bytes
 *   DELETE /api/v1/device-files/{fileToken}            { deleteSecret } (for good)
 *
 * Per upload this server makes a fresh file key, a random file token, a read
 * secret and a delete secret. Two sealed boxes go with the bytes:
 *
 *   sealed      the index entry (format v2), sealed to the owner's published
 *               sharing key: the owner's Drive files it into the named
 *               Files vault. Drive never sees the name, the vault or the key.
 *   selfSealed  this key's own copy (OwnCopy below), sealed to this key's box
 *               key. `GET /api/v1/device-files` hands it back, so listing and
 *               restoring need no local state.
 *
 * Encryption and sealing are the SDK's (encryptUte1, sealToPublicKey,
 * openSealed, decryptUte1). This file only builds the records and calls
 * the routes.
 */
import {
  UntraceError,
  UntraceIntegrityError,
  backoffDelay,
  decryptUte1,
  deriveClientKeys,
  encryptUte1,
  isRetryable,
  newFileKey,
  openSealed,
  parseClientSecret,
  randomBytes,
  sealToPublicKey,
  type UntraceClient,
} from "@untracenetwork/sdk"

export const DEVICE_FILES_PATH = "/api/v1/device-files"
/** Tries per upload (the first one plus retries), for network errors, 5xx and 429 only. */
export const UPLOAD_ATTEMPTS = 3
const UPLOAD_RETRY_BASE_MS = 500
const TRANSFER_TIMEOUT_MS = 300_000
const LIST_PAGE = 500
const TOKEN_RE = /^[A-Za-z0-9_-]{43,64}$/
const KEY_RE = /^[A-Za-z0-9_-]{43}$/

/** What this key seals to itself for each upload: everything needed to find, read and delete it again. */
export interface OwnCopy {
  v: 1
  /** The record format's tag, shared with untrace-cli (not the program that wrote it). */
  app: "untrace-cli"
  /** The Files vault the owner's Drive files it into. */
  vault: string
  /** `<engine>-<timestamp>` */
  backup: string
  /** `part-0001.bin` or `manifest.json` */
  name: string
  file_id: string
  file_token: string
  file_key: string
  read_secret: string
  delete_secret: string
  size: number
  created_at: string
}

/** One of this key's uploads as Drive lists it, with its own copy opened. */
export interface OwnUpload {
  fileToken: string
  size: number
  state: "pending" | "complete"
  createdAt: string
  filed: boolean
  own: OwnCopy
}

/** A client plus this key's box key pair (to open its own copies). */
export interface DeviceSession {
  client: UntraceClient
  boxPublicKey: Uint8Array
  boxSecretKey: Uint8Array
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url")
const fromB64u = (s: string) => new Uint8Array(Buffer.from(s, "base64url"))
const utf8 = (s: string) => new TextEncoder().encode(s)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function deviceSession(client: UntraceClient, clientSecret: string): Promise<DeviceSession> {
  const keys = await deriveClientKeys(parseClientSecret(clientSecret))
  return { client, boxPublicKey: keys.boxPublicKey, boxSecretKey: keys.boxSecretKey }
}

function isOwnCopy(v: unknown): v is OwnCopy {
  if (!v || typeof v !== "object") return false
  const o = v as Record<string, unknown>
  const str = (k: string) => typeof o[k] === "string" && (o[k] as string).length > 0
  return (
    o.v === 1 &&
    o.app === "untrace-cli" &&
    str("vault") &&
    str("backup") &&
    str("name") &&
    str("file_id") &&
    typeof o.file_token === "string" &&
    TOKEN_RE.test(o.file_token) &&
    typeof o.file_key === "string" &&
    KEY_RE.test(o.file_key) &&
    typeof o.read_secret === "string" &&
    TOKEN_RE.test(o.read_secret) &&
    typeof o.delete_secret === "string" &&
    TOKEN_RE.test(o.delete_secret) &&
    Number.isSafeInteger(o.size) &&
    str("created_at")
  )
}

/** Open one sealed own copy; null when it is not a backup record or does not open with this key. */
export function openOwnCopy(s: DeviceSession, selfSealed: string): OwnCopy | null {
  try {
    const v = JSON.parse(new TextDecoder().decode(openSealed(selfSealed, s.boxSecretKey))) as unknown
    return isOwnCopy(v) ? v : null
  } catch {
    return null
  }
}

/** Drive answered with something worth another try: no answer at all, a 5xx or a 429. Never a 4xx refusal. */
function retryable(err: unknown): boolean {
  if (isRetryable(err)) return true
  return err instanceof UntraceError && err.status >= 500
}

function multipart(meta: unknown, body: Uint8Array): { headers: Record<string, string>; body: Uint8Array } {
  const boundary = `untrace-${b64u(randomBytes(18))}`
  const head = utf8(
    `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(meta)}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`
  )
  const tail = utf8(`\r\n--${boundary}--\r\n`)
  const out = new Uint8Array(head.length + body.length + tail.length)
  out.set(head, 0)
  out.set(body, head.length)
  out.set(tail, head.length + body.length)
  return { headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, body: out }
}

/** This key's uploads with their own copies, every page. Uploads whose copy does not open here are skipped. */
export async function listOwnUploads(s: DeviceSession): Promise<OwnUpload[]> {
  const out: OwnUpload[] = []
  let cursor: string | null = null
  for (let page = 0; page < 1000; page++) {
    const { bytes } = await s.client.request("GET", DEVICE_FILES_PATH, { query: { limit: LIST_PAGE, cursor } })
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { files?: unknown[]; nextCursor?: string | null }
    for (const raw of body.files ?? []) {
      const f = raw as { fileToken?: unknown; size?: unknown; state?: unknown; createdAt?: unknown; selfSealed?: unknown; filed?: unknown }
      if (typeof f.fileToken !== "string" || typeof f.selfSealed !== "string") continue
      const own = openOwnCopy(s, f.selfSealed)
      // A copy that names another token is not trusted: it could point a restore at another upload.
      if (!own || own.file_token !== f.fileToken) continue
      out.push({ fileToken: f.fileToken, size: Number(f.size), state: f.state === "complete" ? "complete" : "pending", createdAt: String(f.createdAt ?? ""), filed: f.filed === true, own })
    }
    cursor = typeof body.nextCursor === "string" && body.nextCursor ? body.nextCursor : null
    if (!cursor) break
  }
  return out
}

/** Is this key's upload `fileToken` complete on Drive? (After an upload whose answer was lost.) */
async function landed(s: DeviceSession, fileToken: string): Promise<boolean> {
  return (await listOwnUploads(s)).some((u) => u.fileToken === fileToken && u.state === "complete")
}

/**
 * Encrypt `plain` under a fresh file key and upload it in one call: Drive
 * stores the ciphertext, and the owner's Drive files it as `name` in the
 * Files vault `vault`. Network errors, 5xx and 429 are retried with the same
 * token (a lost answer is checked against the key's own list); any other
 * refusal (402 free_pool_full, 403, ...) fails at once.
 */
export async function uploadEncrypted(
  s: DeviceSession,
  input: { plain: Uint8Array; vault: string; backup: string; name: string; mime: string; createdAt: string }
): Promise<OwnCopy> {
  const fileKey = newFileKey()
  const body = await encryptUte1(input.plain, fileKey)
  const own: OwnCopy = {
    v: 1,
    app: "untrace-cli",
    vault: input.vault,
    backup: input.backup,
    name: input.name,
    file_id: crypto.randomUUID(),
    file_token: b64u(randomBytes(32)),
    file_key: b64u(fileKey),
    read_secret: b64u(randomBytes(32)),
    delete_secret: b64u(randomBytes(32)),
    size: body.length,
    created_at: input.createdAt,
  }
  fileKey.fill(0)
  // The owner's index entry, format v2: Drive chooses how the bytes are stored, so no layout here.
  const entry = {
    v: 2,
    file_id: own.file_id,
    name: `${input.backup}/${input.name}`,
    mime: input.mime,
    size: body.length,
    created_at: input.createdAt,
    file_key: own.file_key,
    file_token: own.file_token,
    delete_secret: own.delete_secret,
    read_secret: own.read_secret,
    folder_id: null,
    vault: input.vault,
  }
  const ownerKey = await s.client.ownerShareKey({ timeoutMs: TRANSFER_TIMEOUT_MS })
  const meta = {
    fileToken: own.file_token,
    deleteSecret: own.delete_secret,
    readSecret: own.read_secret,
    selfSealed: sealToPublicKey(utf8(JSON.stringify(own)), s.boxPublicKey),
    sealed: sealToPublicKey(utf8(JSON.stringify(entry)), ownerKey),
    vault: true,
  }
  const form = multipart(meta, body)
  for (let attempt = 0; ; attempt++) {
    try {
      await s.client.request("POST", `${DEVICE_FILES_PATH}/upload`, { body: form.body, headers: form.headers, timeoutMs: TRANSFER_TIMEOUT_MS, idempotent: false })
      return own
    } catch (e) {
      // A retry of an upload that did land the first time: the token is taken by this key's own complete upload.
      if (attempt > 0 && e instanceof UntraceError && e.status === 409 && e.code === "file_exists" && (await landed(s, own.file_token))) return own
      if (attempt + 1 >= UPLOAD_ATTEMPTS || !retryable(e)) throw e
      await sleep(backoffDelay(attempt, UPLOAD_RETRY_BASE_MS, e))
    }
  }
}

/** Read one of this key's uploads back and decrypt it here. A body that does not decrypt is an integrity error. */
export async function downloadDecrypted(s: DeviceSession, own: OwnCopy): Promise<Uint8Array> {
  const { bytes } = await s.client.request("POST", `${DEVICE_FILES_PATH}/${own.file_token}/content`, {
    json: { readSecret: own.read_secret },
    headers: { accept: "application/octet-stream" },
    timeoutMs: TRANSFER_TIMEOUT_MS,
    idempotent: true,
  })
  const key = fromB64u(own.file_key)
  try {
    return await decryptUte1(bytes, key)
  } catch {
    throw new UntraceIntegrityError(`untrace: ${own.backup}/${own.name} does not decrypt with its own key`)
  } finally {
    key.fill(0)
  }
}

/** Delete one of this key's uploads for good (it frees the space at once). True when it was there. */
export async function deleteUpload(s: DeviceSession, own: OwnCopy): Promise<boolean> {
  try {
    await s.client.request("DELETE", `${DEVICE_FILES_PATH}/${own.file_token}`, { json: { deleteSecret: own.delete_secret } })
    return true
  } catch (e) {
    if (e instanceof UntraceError && e.status === 404) return false
    throw e
  }
}
