/**
 * Database backups into a Files vault, for the untrace_backup_database, untrace_list_backups and
 * untrace_restore_database tools. Local (stdio) only: the dump and restore tools run on this
 * machine, and the hosted Worker never imports this file.
 *
 * Ported from untracenetwork/untrace-cli src/backup.ts at main
 * 86599fee8e84dacb53a24e74d65ffe121db250f3 (the dump/restore engine, the manifest, the part
 * split, --keep and the integrity checks), with the CLI's argument parsing and exit codes
 * replaced by a typed API. The records and manifest are the same format
 * (`untrace-db-backup/2`), so the CLI and this server list and restore each other's backups made
 * with the same developer key. Keep the two in step.
 *
 * Differences from the CLI, on purpose:
 * - The connection URL is never an argument. The caller names an environment variable
 *   (`urlEnv`, e.g. DATABASE_URL) and this file reads it from the server's environment, so the
 *   URL never passes through the chat, the tool input or the tool output.
 * - A restore also takes its target from an environment variable the caller names (no default),
 *   and the tool asks for confirm: true.
 *
 * Each part is UTE1-encrypted here under its own key and sent to Drive's device uploads
 * (./device-files.ts). The owner's Drive files it into the named Files vault:
 *
 *   <vault>/postgres-20261122T031500Z/part-0001.bin   at most 15 MiB of dump each
 *   <vault>/postgres-20261122T031500Z/manifest.json   uploaded LAST, names every part's token
 *
 * The dump tool's stdout is cut into parts in memory and never touches the disk in plain text.
 * A restore checks every part's SHA-256 and the total against the manifest before the restore
 * tool starts. Passwords are masked in every message this file produces.
 */
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { spawn as nodeSpawn } from "node:child_process"

import { UntraceIntegrityError } from "@untracenetwork/sdk"

import { deleteUpload, downloadDecrypted, listOwnUploads, uploadEncrypted, type DeviceSession, type OwnCopy, type OwnUpload } from "./device-files"

/** Plaintext bytes per part. UTE1 of 15 MiB is 15 MiB + 420 bytes, under the 16 MiB request cap. */
export const PART_BYTES = 15 * 1024 * 1024
/** Parts in flight at once (upload or download). */
export const CONCURRENCY = 2
/** Up to this much dump is kept in memory between the check and the restore; above it, parts are fetched twice. */
export const RESTORE_MEMORY_BYTES = 64 * 1024 * 1024
export const DEFAULT_KEEP = 14
export const MAX_KEEP = 1000
export const MANIFEST_NAME = "manifest.json"
/** Format 2: every part names its file token (device uploads). Same as untrace-cli. */
export const MANIFEST_FORMAT = "untrace-db-backup/2"
const STDERR_TAIL_BYTES = 8 * 1024
const TOKEN_RE = /^[A-Za-z0-9_-]{43,64}$/
/** An environment variable name. */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export type Engine = "postgres" | "mongodb"
export const ENGINES: readonly Engine[] = ["postgres", "mongodb"]
export const BACKUP_NAME_RE = /^(postgres|mongodb)-(\d{8}T\d{6}Z)$/

interface EngineSpec {
  dumpTool: string
  restoreTool: string
  install: string
  urlEnv: string
  scheme: RegExp
  dumpFormat: string
  /** `config` is the path of a 0600 file holding the password, when the URL had one. */
  dumpArgs(url: string, config?: string): string[]
  restoreArgs(url: string, config?: string): string[]
}

export const SPECS: Record<Engine, EngineSpec> = {
  postgres: {
    dumpTool: "pg_dump",
    restoreTool: "pg_restore",
    install: "Install the PostgreSQL client tools (pg_dump and pg_restore) on the machine running this server.",
    urlEnv: "DATABASE_URL",
    scheme: /^postgres(ql)?:\/\//i,
    dumpFormat: "pg_dump custom",
    dumpArgs: (url) => ["--format=custom", "--no-owner", "--no-privileges", url],
    restoreArgs: (url) => ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--dbname", url],
  },
  mongodb: {
    dumpTool: "mongodump",
    restoreTool: "mongorestore",
    install: "Install the MongoDB Database Tools (mongodump and mongorestore) on the machine running this server.",
    urlEnv: "MONGODB_URI",
    scheme: /^mongodb(\+srv)?:\/\//i,
    dumpFormat: "mongodump archive, gzip",
    dumpArgs: (uri, config) => [`--uri=${uri}`, ...(config ? [`--config=${config}`] : []), "--archive", "--gzip"],
    restoreArgs: (uri, config) => [`--uri=${uri}`, ...(config ? [`--config=${config}`] : []), "--archive", "--gzip", "--drop"],
  },
}

export interface ManifestPart {
  name: string
  bytes: number
  sha256: string
  /** The part's device upload (its own sealed copy has the key and the read secret). */
  file_token: string
}

export interface Manifest {
  format: typeof MANIFEST_FORMAT
  engine: Engine
  tool: string
  tool_version: string
  dump_format: string
  created_at: string
  backup_id: string
  part_bytes: number
  part_count: number
  total_bytes: number
  total_sha256: string
  parts: ManifestPart[]
}

// -- what this file needs from the machine (faked in tests) ------------------------------------

/** A long-running child process with streaming stdio (pg_dump, mongorestore...). */
export interface ToolProcess {
  stdin: NodeJS.WritableStream & { destroyed?: boolean }
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  on(event: "close", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: "error", cb: (err: Error) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

export interface BackupIo {
  env: Record<string, string | undefined>
  /** Start a program with an args array and its own environment. Never through a shell. */
  spawn(cmd: string, args: string[], opts: { env: Record<string, string | undefined> }): ToolProcess
  /** The full path of a program on PATH, or null. */
  which(cmd: string): Promise<string | null>
  now(): Date
  /** Wait (between name retries). */
  sleep(ms: number): Promise<void>
}

async function whichOnPath(cmd: string, env: Record<string, string | undefined>): Promise<string | null> {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""]
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const full = join(dir, cmd + ext)
      try {
        await access(full, constants.X_OK)
        return full
      } catch {
        // next
      }
    }
  }
  return null
}

export function realBackupIo(env: Record<string, string | undefined> = process.env): BackupIo {
  return {
    env,
    spawn: (cmd, args, opts) => nodeSpawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], shell: false, env: opts.env as NodeJS.ProcessEnv }) as unknown as ToolProcess,
    which: (cmd) => whichOnPath(cmd, env),
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }
}

// -- errors and masking -------------------------------------------------------------------------

/** A backup refusal or failure, with a code for the tool answer. Its message is already masked. */
export class BackupError extends Error {
  constructor(
    readonly code: "refused" | "tool_missing" | "tool_failed" | "integrity" | "not_found",
    message: string
  ) {
    super(message)
    this.name = "BackupError"
  }
}

/** Replace the userinfo of every URL in `text` with ***, then every listed secret. */
export function maskSecrets(text: string, secrets: readonly string[] = []): string {
  // Listed secrets first, longest first (the whole URL before its password), then any user info left.
  let out = text
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) if (s && s.length >= 3) out = out.split(s).join("***")
  // The user info runs to the LAST @ before the hosts, so a raw @ in a password stays masked.
  return out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#'"]+@/gi, "$1***@")
}

/** The secret parts of a URL (the password raw and decoded, the user info, and the URL itself), for masking. */
export function urlSecrets(url: string): string[] {
  const out = [url]
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(url)
  if (m) {
    const userinfo = m[1]!
    const i = userinfo.indexOf(":")
    if (i >= 0) {
      const raw = userinfo.slice(i + 1)
      let decoded = raw
      try {
        decoded = decodeURIComponent(raw)
      } catch {
        // keep raw
      }
      out.push(raw, decoded, userinfo)
    }
  }
  return [...new Set(out)].filter(Boolean)
}

/**
 * Take the password out of a database URL without parsing it as a WHATWG URL (`new URL`
 * refuses the multi-host forms the drivers accept, and a refusal must never leave the password
 * on the command line). The user info is everything between `://` and the LAST `@` before the
 * first `/`, `?` or `#`. Returns the URL with only the user name kept, and the percent-decoded
 * password; `null` when the URL has no password.
 */
export function splitPassword(url: string): { arg: string; password: string } | null {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@([\s\S]*)$/i.exec(url)
  if (!m) return null
  const [, scheme, userinfo, rest] = m as unknown as [string, string, string, string]
  const i = userinfo.indexOf(":")
  if (i < 0) return null
  const raw = userinfo.slice(i + 1)
  if (!raw) return null
  let password = raw
  try {
    password = decodeURIComponent(raw)
  } catch {
    // keep as is
  }
  return { arg: `${scheme}${userinfo.slice(0, i)}@${rest}`, password }
}

interface ToolTarget {
  arg: string
  env: Record<string, string | undefined>
  config?: string
  cleanup: () => Promise<void>
}

/**
 * Keep the password off the command line (other local users read it in `ps`): Postgres gets it
 * in PGPASSWORD; MongoDB in a temporary YAML file (0600, in a fresh 0700 directory) passed with
 * --config, removed in a finally. Only the password is ever written there, never the dump.
 */
async function toolTarget(engine: Engine, url: string, env: Record<string, string | undefined>): Promise<ToolTarget> {
  const none = async () => {}
  const split = SPECS[engine].scheme.test(url) ? splitPassword(url) : null
  if (!split) return { arg: url, env, cleanup: none }
  if (engine === "postgres") return { arg: split.arg, env: { ...env, PGPASSWORD: split.password }, cleanup: none }
  const dir = await mkdtemp(join(tmpdir(), "untrace-mongo-"))
  const config = join(dir, "config.yaml")
  try {
    // A JSON string is a valid YAML double-quoted scalar: any password survives.
    await writeFile(config, `password: ${JSON.stringify(split.password)}\n`, { mode: 0o600, flag: "wx" })
  } catch (e) {
    await rm(dir, { recursive: true, force: true })
    throw e
  }
  return { arg: split.arg, env, config, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

// -- inputs ------------------------------------------------------------------------------------

/**
 * The connection URL from the environment variable the user named. Refuses names that are not
 * variable names (a pasted URL) and Untrace's own credentials, without echoing what was given.
 */
export function urlFromEnv(io: BackupIo, engine: Engine, name: string | undefined, role: "source" | "target"): string {
  const n = (name ?? (role === "source" ? SPECS[engine].urlEnv : "")).trim()
  if (!n) throw new BackupError("refused", "Refused: name the environment variable that holds the target database URL (targetUrlEnv). This tool never takes a URL itself.")
  if (!ENV_NAME_RE.test(n)) {
    throw new BackupError("refused", "Refused: that is not an environment variable name. Give the NAME of a variable set where this server runs (for example DATABASE_URL), never the URL itself. Nothing was sent anywhere.")
  }
  if (/^UNTRACE_/i.test(n)) throw new BackupError("refused", `Refused: ${n} is one of Untrace's own settings, not a database URL.`)
  const url = io.env[n]?.trim()
  if (!url) {
    throw new BackupError(
      "refused",
      `Refused: ${n} is not set in this server's environment. Ask the user to add it to the MCP server's env (in the client's MCP config) and restart the server. Do not ask them to paste the URL into the chat.`
    )
  }
  if (!SPECS[engine].scheme.test(url)) {
    const want = engine === "postgres" ? "postgres:// or postgresql://" : "mongodb:// or mongodb+srv://"
    throw new BackupError("refused", `Refused: ${n} does not hold a ${engine} URL (it should start with ${want}).`)
  }
  return url
}

export function vaultName(value: string): string {
  const v = value.trim()
  if (!v) throw new BackupError("refused", "Refused: vault is required: the name of the Files vault the backups go into.")
  if (v.length > 255) throw new BackupError("refused", "Refused: the vault name is too long (255 characters at most).")
  return v
}

/** `20261122T031500Z` */
export function stamp(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "")
}

export function partName(i: number): string {
  return `part-${String(i).padStart(4, "0")}.bin`
}

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

/** Run `fn` over `items` with at most `limit` running, results in order. */
async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  let failed: unknown = null
  const worker = async () => {
    while (failed === null && next < items.length) {
      const i = next++
      try {
        results[i] = await fn(items[i]!, i)
      } catch (e) {
        failed ??= e
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (failed !== null) throw failed
  return results
}

async function requireTool(io: BackupIo, tool: string, install: string): Promise<string> {
  const path = await io.which(tool)
  if (!path) throw new BackupError("tool_missing", `${tool} was not found on this machine. ${install}`)
  return path
}

/** Keep the last bytes of a stream (the tool's stderr). */
function tail(stream: NodeJS.ReadableStream): () => string {
  let buf = Buffer.alloc(0)
  stream.on("data", (c: Buffer | string) => {
    buf = Buffer.concat([buf, typeof c === "string" ? Buffer.from(c) : c])
    if (buf.length > STDERR_TAIL_BYTES * 2) buf = buf.subarray(buf.length - STDERR_TAIL_BYTES)
  })
  return () => {
    const t = buf.subarray(Math.max(0, buf.length - STDERR_TAIL_BYTES)).toString("utf8")
    return t
      .split("\n")
      .filter((l) => l.trim())
      .slice(-15)
      .join("\n")
  }
}

/** Collect all of a short stream (a --version answer). */
async function collect(proc: ToolProcess): Promise<string> {
  let out = ""
  proc.stdout.on("data", (c: Buffer | string) => {
    if (out.length < 4096) out += c.toString()
  })
  proc.stderr.on("data", () => {})
  proc.stdin.on("error", () => {})
  proc.stdin.end()
  const r = await exited(proc)
  return r.code === 0 ? out : ""
}

async function toolVersion(io: BackupIo, path: string): Promise<string> {
  try {
    const out = await collect(io.spawn(path, ["--version"], { env: io.env }))
    return (out.split("\n").find((l) => l.trim()) ?? "unknown").trim().slice(0, 200) || "unknown"
  } catch {
    return "unknown"
  }
}

function exited(proc: ToolProcess): Promise<{ code: number | null; signal: string | null; error?: Error }> {
  return new Promise((resolve) => {
    let done = false
    proc.on("error", (error) => {
      if (!done) {
        done = true
        resolve({ code: null, signal: null, error })
      }
    })
    proc.on("close", (code, signal) => {
      if (!done) {
        done = true
        resolve({ code, signal })
      }
    })
  })
}

function toolFailure(tool: string, r: { code: number | null; signal: string | null; error?: Error }, stderr: string, secrets: string[]): BackupError {
  const why = r.error ? `could not start: ${r.error.message}` : r.signal ? `was stopped by ${r.signal}` : `exited with code ${r.code}`
  const detail = stderr ? `\n${stderr}` : ""
  return new BackupError("tool_failed", maskSecrets(`${tool} ${why}.${detail}`, secrets))
}

// -- this key's backups ------------------------------------------------------------------------

export interface BackupEntry {
  /** `<engine>-<timestamp>` */
  name: string
  engine: Engine
  stamp: string
  /** Every complete upload of this backup (parts and manifest). */
  uploads: OwnUpload[]
  manifest: OwnUpload | null
}

/** This key's backups into `vault`, newest first, from its own sealed copies. Other uploads are ignored. */
export function groupBackups(all: readonly OwnUpload[], vault: string, engine?: Engine): BackupEntry[] {
  const by = new Map<string, OwnUpload[]>()
  for (const u of all) {
    if (u.state !== "complete" || u.own.vault !== vault || !BACKUP_NAME_RE.test(u.own.backup)) continue
    by.set(u.own.backup, [...(by.get(u.own.backup) ?? []), u])
  }
  const entries: BackupEntry[] = []
  for (const [name, uploads] of by) {
    const m = BACKUP_NAME_RE.exec(name)!
    if (engine && m[1] !== engine) continue
    const manifests = uploads.filter((u) => u.own.name === MANIFEST_NAME).sort((a, b) => (a.own.created_at < b.own.created_at ? -1 : 1))
    entries.push({ name, engine: m[1] as Engine, stamp: m[2]!, uploads, manifest: manifests[manifests.length - 1] ?? null })
  }
  entries.sort((a, b) => (a.stamp === b.stamp ? 0 : a.stamp < b.stamp ? 1 : -1))
  return entries
}

async function entries(s: DeviceSession, vault: string, engine?: Engine): Promise<BackupEntry[]> {
  return groupBackups(await listOwnUploads(s), vault, engine)
}

async function readManifest(s: DeviceSession, upload: OwnUpload): Promise<Manifest> {
  const bytes = await downloadDecrypted(s, upload.own)
  let m: Manifest
  try {
    m = JSON.parse(new TextDecoder().decode(bytes)) as Manifest
  } catch {
    throw new BackupError("integrity", `${MANIFEST_NAME} of ${upload.own.backup} is not valid JSON`)
  }
  const hex = /^[0-9a-f]{64}$/
  const ok =
    m &&
    m.format === MANIFEST_FORMAT &&
    ENGINES.includes(m.engine) &&
    m.backup_id === upload.own.backup &&
    Array.isArray(m.parts) &&
    m.parts.length === m.part_count &&
    Number.isSafeInteger(m.total_bytes) &&
    typeof m.total_sha256 === "string" &&
    hex.test(m.total_sha256) &&
    m.parts.every(
      (p, i) =>
        p && p.name === partName(i + 1) && Number.isSafeInteger(p.bytes) && p.bytes > 0 && typeof p.sha256 === "string" && hex.test(p.sha256) && typeof p.file_token === "string" && TOKEN_RE.test(p.file_token)
    ) &&
    m.parts.reduce((sum, p) => sum + p.bytes, 0) === m.total_bytes
  if (!ok) throw new BackupError("integrity", `${MANIFEST_NAME} of ${upload.own.backup} is not a backup manifest this server understands`)
  return m
}

/** Delete every upload of a backup for good, the manifest first (so a half-deleted backup is never complete). */
async function deleteBackup(s: DeviceSession, entry: { uploads: readonly { own: OwnCopy }[] }): Promise<void> {
  const ordered = [...entry.uploads].sort((a, b) => (a.own.name === MANIFEST_NAME ? -1 : b.own.name === MANIFEST_NAME ? 1 : 0))
  for (const u of ordered) await deleteUpload(s, u.own)
}

// -- backup ------------------------------------------------------------------------------------

export interface BackupInput {
  engine: Engine
  /** The environment variable holding the database URL. Default DATABASE_URL / MONGODB_URI. */
  urlEnv?: string
  vault: string
  /** Complete backups of this engine to keep in the vault, the new one included. Default 14. */
  keep?: number
}

export interface BackupResult {
  backup: string
  vault: string
  engine: Engine
  urlEnv: string
  parts: number
  totalBytes: number
  sha256: string
  /** Older backups deleted for good because of keep. */
  deleted: string[]
  /** Things that went wrong after the backup was complete (trimming old ones). */
  warnings: string[]
}

export async function backupDatabase(s: DeviceSession, io: BackupIo, input: BackupInput): Promise<BackupResult> {
  const { engine } = input
  const spec = SPECS[engine]
  const urlEnv = (input.urlEnv ?? spec.urlEnv).trim()
  const url = urlFromEnv(io, engine, urlEnv, "source")
  const secrets = urlSecrets(url)
  const vault = vaultName(input.vault)
  const keep = input.keep ?? DEFAULT_KEEP
  if (!Number.isSafeInteger(keep) || keep < 1 || keep > MAX_KEEP) throw new BackupError("refused", `Refused: keep must be a whole number from 1 to ${MAX_KEEP}.`)

  try {
    const toolPath = await requireTool(io, spec.dumpTool, spec.install)
    const version = await toolVersion(io, toolPath)

    // One backup per UTC second it started, named in its sealed entries only.
    let name = ""
    for (let attempt = 0; ; attempt++) {
      name = `${engine}-${stamp(io.now())}`
      const taken = (await entries(s, vault)).some((e) => e.name === name)
      if (!taken) break
      if (attempt >= 3) throw new BackupError("refused", `A backup named ${name} already exists in "${vault}". Try again in a second.`)
      await io.sleep(1100)
    }
    const createdAt = io.now().toISOString()
    const ctx: PartContext = { s, vault, backup: name, createdAt }

    const uploaded: OwnCopy[] = []
    let manifest: Manifest
    try {
      const result = await dumpToParts(io, ctx, engine, url, toolPath, uploaded, secrets)
      manifest = {
        format: MANIFEST_FORMAT,
        engine,
        tool: spec.dumpTool,
        tool_version: version,
        dump_format: spec.dumpFormat,
        created_at: createdAt,
        backup_id: name,
        part_bytes: PART_BYTES,
        part_count: result.parts.length,
        total_bytes: result.total,
        total_sha256: result.sha,
        parts: result.parts,
      }
      // Last: a backup without its manifest is incomplete and never restored as `latest`.
      await uploadEncrypted(s, { plain: new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`), vault, backup: name, name: MANIFEST_NAME, mime: "application/json", createdAt })
    } catch (e) {
      // No manifest was written, so this backup is incomplete either way; delete what was uploaded.
      try {
        await deleteBackup(s, { uploads: uploaded.map((own) => ({ own })) })
      } catch {
        // It has no manifest, so it is never restored as `latest`; list shows it as incomplete.
      }
      throw e
    }

    const warnings: string[] = []
    const deleted = await trim(s, vault, engine, keep, name, warnings)
    return { backup: name, vault, engine, urlEnv, parts: manifest.part_count, totalBytes: manifest.total_bytes, sha256: manifest.total_sha256, deleted, warnings: warnings.map((w) => maskSecrets(w, secrets)) }
  } catch (e) {
    throw masked(e, secrets)
  }
}

interface PartContext {
  s: DeviceSession
  vault: string
  backup: string
  createdAt: string
}

async function dumpToParts(io: BackupIo, ctx: PartContext, engine: Engine, url: string, toolPath: string, uploaded: OwnCopy[], secrets: string[]) {
  const target = await toolTarget(engine, url, io.env)
  try {
    return await pumpDump(io, ctx, SPECS[engine], toolPath, target, uploaded, secrets)
  } finally {
    await target.cleanup()
  }
}

async function pumpDump(
  io: BackupIo,
  ctx: PartContext,
  spec: EngineSpec,
  toolPath: string,
  target: ToolTarget,
  uploaded: OwnCopy[],
  secrets: string[]
): Promise<{ parts: ManifestPart[]; total: number; sha: string }> {
  const proc = io.spawn(toolPath, spec.dumpArgs(target.arg, target.config), { env: target.env })
  const done = exited(proc)
  const stderr = tail(proc.stderr)
  proc.stdin.on("error", () => {})
  proc.stdin.end()

  const total = createHash("sha256")
  let totalBytes = 0
  const parts: ManifestPart[] = []
  const inflight = new Set<Promise<void>>()
  let uploadError: unknown = null
  let buf = Buffer.allocUnsafe(PART_BYTES)
  let filled = 0

  const flush = async () => {
    // allocUnsafe at this size is never pooled, so the part owns its ArrayBuffer (no copy).
    const data = new Uint8Array(buf.buffer, buf.byteOffset, filled)
    buf = Buffer.allocUnsafe(PART_BYTES)
    filled = 0
    const entry: ManifestPart = { name: partName(parts.length + 1), bytes: data.length, sha256: sha256Hex(data), file_token: "" }
    parts.push(entry)
    const p = uploadEncrypted(ctx.s, { plain: data, vault: ctx.vault, backup: ctx.backup, name: entry.name, mime: "application/octet-stream", createdAt: ctx.createdAt })
      .then((own) => {
        entry.file_token = own.file_token
        uploaded.push(own)
      })
      .catch((e) => {
        uploadError ??= e
      })
      .finally(() => inflight.delete(p))
    inflight.add(p)
    // Backpressure: the tool waits while CONCURRENCY parts are in flight.
    while (inflight.size >= CONCURRENCY) await Promise.race(inflight)
  }

  try {
    for await (const raw of proc.stdout as AsyncIterable<Buffer | string>) {
      if (uploadError) break
      let chunk = typeof raw === "string" ? Buffer.from(raw) : raw
      total.update(chunk)
      totalBytes += chunk.length
      while (chunk.length) {
        const n = Math.min(chunk.length, PART_BYTES - filled)
        chunk.copy(buf, filled, 0, n)
        filled += n
        chunk = chunk.subarray(n)
        if (filled === PART_BYTES) await flush()
        if (uploadError) break
      }
    }
  } catch (e) {
    uploadError ??= e
  }
  if (uploadError) {
    proc.kill("SIGTERM")
    await Promise.allSettled(inflight)
    await done
    throw uploadError
  }
  const r = await done
  if (r.error || r.code !== 0 || r.signal) {
    await Promise.allSettled(inflight)
    throw toolFailure(spec.dumpTool, r, stderr(), secrets)
  }
  if (filled > 0) await flush()
  await Promise.allSettled(inflight)
  if (uploadError) throw uploadError
  if (totalBytes === 0) throw new BackupError("tool_failed", `${spec.dumpTool} wrote nothing.`)
  return { parts, total: totalBytes, sha: total.digest("hex") }
}

/** Delete for good the oldest complete backups of `engine` beyond `keep`. Never the new one, never incomplete ones. */
async function trim(s: DeviceSession, vault: string, engine: Engine, keep: number, newName: string, warnings: string[]): Promise<string[]> {
  let list: BackupEntry[]
  try {
    list = await entries(s, vault, engine)
  } catch (e) {
    warnings.push(`The backup is complete, but listing old backups for keep failed: ${(e as Error).message}`)
    return []
  }
  // The new backup always counts as one of the N kept; the N-1 newest others stay too.
  const complete = list.filter((e) => e.manifest && e.name !== newName)
  const keepSet = new Set(complete.slice(0, keep - 1).map((e) => e.name))
  const deleted: string[] = []
  for (const e of complete) {
    if (keepSet.has(e.name)) continue
    try {
      await deleteBackup(s, e)
      deleted.push(e.name)
    } catch (err) {
      warnings.push(`The backup is complete, but ${e.name} could not be deleted: ${(err as Error).message}`)
    }
  }
  return deleted
}

// -- list --------------------------------------------------------------------------------------

export interface BackupRow {
  backup: string
  engine: Engine
  createdAt: string
  complete: boolean
  parts: number | null
  totalBytes: number | null
  sha256: string | null
}

export async function listDatabaseBackups(s: DeviceSession, input: { vault: string; engine?: Engine }): Promise<{ vault: string; backups: BackupRow[] }> {
  const vault = vaultName(input.vault)
  const rows: BackupRow[] = []
  for (const e of await entries(s, vault, input.engine)) {
    let m: Manifest | null = null
    if (e.manifest) {
      try {
        m = await readManifest(s, e.manifest)
      } catch {
        m = null
      }
    }
    rows.push({
      backup: e.name,
      engine: e.engine,
      createdAt: m?.created_at ?? e.uploads[0]!.own.created_at,
      complete: m !== null,
      parts: m?.part_count ?? null,
      totalBytes: m?.total_bytes ?? null,
      sha256: m?.total_sha256 ?? null,
    })
  }
  return { vault, backups: rows }
}

// -- restore -----------------------------------------------------------------------------------

export interface RestoreInput {
  engine: Engine
  /** The environment variable holding the TARGET database URL. Required: no default. */
  targetUrlEnv: string
  vault: string
  /** `<engine>-<timestamp>` from untrace_list_backups, or "latest" (default). */
  backup?: string
}

export interface RestoreResult {
  restored: string
  vault: string
  engine: Engine
  targetUrlEnv: string
  parts: number
  totalBytes: number
  sha256: string
}

export async function restoreDatabase(s: DeviceSession, io: BackupIo, input: RestoreInput): Promise<RestoreResult> {
  const { engine } = input
  const spec = SPECS[engine]
  const url = urlFromEnv(io, engine, input.targetUrlEnv, "target")
  const targetUrlEnv = input.targetUrlEnv.trim()
  const secrets = urlSecrets(url)
  const vault = vaultName(input.vault)
  const wanted = (input.backup ?? "latest").trim() || "latest"
  try {
    const toolPath = await requireTool(io, spec.restoreTool, spec.install)
    const list = await entries(s, vault)

    let entry: BackupEntry | undefined
    if (wanted === "latest") {
      entry = list.find((e) => e.engine === engine && e.manifest)
      if (!entry) throw new BackupError("not_found", `There is no complete ${engine} backup in "${vault}". untrace_list_backups shows what is there.`)
    } else {
      entry = list.find((e) => e.name === wanted)
      if (!entry) throw new BackupError("not_found", `There is no backup ${JSON.stringify(wanted)} in "${vault}". untrace_list_backups shows what is there.`)
      if (entry.engine !== engine) throw new BackupError("refused", `Refused: ${entry.name} is a ${entry.engine} backup, not ${engine}.`)
      if (!entry.manifest) throw new BackupError("integrity", `${entry.name} has no manifest: it is incomplete and cannot be restored.`)
    }
    const manifest = await readManifest(s, entry.manifest!)
    if (manifest.engine !== engine) throw new BackupError("integrity", `${entry.name}: the manifest says ${manifest.engine}, not ${engine}.`)

    // Each part is the upload the manifest names by token, and it must be this backup's part of that name.
    const byToken = new Map(entry.uploads.map((u) => [u.fileToken, u]))
    for (const p of manifest.parts) {
      const u = byToken.get(p.file_token)
      if (!u || u.own.name !== p.name) throw new BackupError("integrity", `${entry.name}: ${p.name} is missing. Nothing was restored.`)
    }

    const name = entry.name
    const fetchPart = async (p: ManifestPart): Promise<Uint8Array> => {
      let why = "it does not match the manifest"
      let bytes: Uint8Array | null = null
      try {
        bytes = await downloadDecrypted(s, byToken.get(p.file_token)!.own)
      } catch (e) {
        if (!(e instanceof UntraceIntegrityError)) throw e
        why = "it does not decrypt"
      }
      if (bytes && bytes.length === p.bytes && sha256Hex(bytes) === p.sha256) return bytes
      throw new BackupError("integrity", `${name}: ${p.name} failed the integrity check (${why}). Nothing was restored.`)
    }

    // 1. Check everything before the target is touched: every part against its sha256, in order for the total.
    const keepInMemory = manifest.total_bytes <= RESTORE_MEMORY_BYTES
    const total = createHash("sha256")
    const held: Uint8Array[] = []
    for (let i = 0; i < manifest.parts.length; i += CONCURRENCY) {
      const batch = await pool(manifest.parts.slice(i, i + CONCURRENCY), CONCURRENCY, (p) => fetchPart(p))
      for (const b of batch) {
        total.update(b)
        if (keepInMemory) held.push(b)
      }
    }
    if (total.digest("hex") !== manifest.total_sha256) throw new BackupError("integrity", `${name}: the total sha256 does not match the manifest. Nothing was restored.`)

    // 2. Stream into the restore tool.
    const target = await toolTarget(engine, url, io.env)
    try {
      await feedRestore(io, spec, toolPath, target, manifest, held, keepInMemory, fetchPart, secrets)
    } finally {
      await target.cleanup()
    }
    return { restored: name, vault, engine, targetUrlEnv, parts: manifest.part_count, totalBytes: manifest.total_bytes, sha256: manifest.total_sha256 }
  } catch (e) {
    throw masked(e, secrets)
  }
}

async function feedRestore(
  io: BackupIo,
  spec: EngineSpec,
  toolPath: string,
  target: ToolTarget,
  manifest: Manifest,
  held: Uint8Array[],
  keepInMemory: boolean,
  fetchPart: (p: ManifestPart) => Promise<Uint8Array>,
  secrets: string[]
): Promise<void> {
  const proc = io.spawn(toolPath, spec.restoreArgs(target.arg, target.config), { env: target.env })
  const done = exited(proc)
  const stderr = tail(proc.stderr)
  proc.stdout.resume()
  let writeError: Error | null = null
  proc.stdin.on("error", (e: Error) => {
    writeError ??= e
  })
  const write = (b: Uint8Array) =>
    new Promise<void>((resolve) => {
      if (writeError || proc.stdin.destroyed) return resolve()
      const ok = proc.stdin.write(b, (e) => {
        if (e) writeError ??= e
      })
      if (ok) resolve()
      else {
        proc.stdin.once("drain", () => resolve())
        proc.stdin.once("close", () => resolve())
      }
    })
  try {
    if (keepInMemory) {
      for (let i = 0; i < held.length; i++) {
        await write(held[i]!)
        held[i] = new Uint8Array(0)
      }
    } else {
      for (let i = 0; i < manifest.parts.length; i += CONCURRENCY) {
        // Above RESTORE_MEMORY_BYTES the parts are fetched again; fetchPart checks each one again.
        const batch = await pool(manifest.parts.slice(i, i + CONCURRENCY), CONCURRENCY, (p) => fetchPart(p))
        for (const b of batch) await write(b)
      }
    }
  } catch (e) {
    proc.kill("SIGTERM")
    await done
    throw e
  }
  proc.stdin.end()
  const r = await done
  if (r.error || r.code !== 0 || r.signal) throw toolFailure(spec.restoreTool, r, stderr(), secrets)
  if (writeError) throw new BackupError("tool_failed", maskSecrets(`${spec.restoreTool} stopped reading its input (${(writeError as Error).message}).`, secrets))
}

/** The same error with every URL password and the URL itself masked out of its message. */
function masked(e: unknown, secrets: readonly string[]): unknown {
  if (e instanceof Error) {
    const m = maskSecrets(e.message, secrets)
    if (m !== e.message) {
      try {
        Object.defineProperty(e, "message", { value: m, configurable: true, writable: true })
      } catch {
        return new BackupError("tool_failed", m)
      }
    }
    if (e.stack) e.stack = maskSecrets(e.stack, secrets)
  }
  return e
}
