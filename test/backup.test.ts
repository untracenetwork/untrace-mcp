/**
 * Database backups through the MCP tools: the real SDK client against the mock Drive's device
 * uploads, with fake pg_dump / pg_restore / mongodump / mongorestore processes (no database).
 * Encryption, sealing and the manifest checks run for real.
 */
import { createHash, randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { readFileSync, statSync } from "node:fs"
import { PassThrough } from "node:stream"

import { UntraceClient, decryptUte1, deriveClientKeys, openSealed } from "@untracenetwork/sdk"
import { afterEach, describe, expect, it } from "vitest"

import { PART_BYTES, maskSecrets, splitPassword, type BackupIo, type ToolProcess } from "../src/backup/db"
import { BACKUP_TOOL_NAMES, createServer, type UntraceLike } from "../src/server"
import { harness } from "./helpers"
import { BASE, CLIENT_ID, RAW_SECRET, SECRET, createMockDrive, type MockDrive, type StoredDeviceFile } from "./mock-drive"

const PASSWORD = "s3cr3t-P@ss/word"
const PG_URL = `postgres://app:${encodeURIComponent(PASSWORD)}@db.example.test:5432/shop`
const MONGO_URI = `mongodb://root:${encodeURIComponent(PASSWORD)}@mongo.example.test:27017/?authSource=admin`
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const ALL = ["download", "upload", "delete", "manage-sharing"]

interface FakeTool {
  stdout?: Uint8Array
  stderr?: string
  code?: number
}
interface Spawned {
  cmd: string
  args: string[]
  env: Record<string, string | undefined>
  stdin: Uint8Array
  config?: { text: string; mode: number }
}

/** Fake dump/restore tools behind BackupIo (after untrace-cli test/harness.ts fakeTools). */
function fakeIo(tools: Record<string, FakeTool>, env: Record<string, string | undefined>, clock: { now: Date }): BackupIo & { spawned: Spawned[] } {
  const spawned: Spawned[] = []
  return {
    env,
    spawned,
    now: () => clock.now,
    sleep: async () => {
      clock.now = new Date(clock.now.getTime() + 1100)
    },
    which: async (cmd) => (cmd in tools ? `/usr/bin/${cmd}` : null),
    spawn(cmd, args, opts) {
      const name = cmd.split("/").pop()!
      const version = args.length === 1 && args[0] === "--version"
      const b: FakeTool = version ? { stdout: new TextEncoder().encode(`${name} (fake) 16.4\n`) } : (tools[name] ?? { code: 127 })
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const ee = new EventEmitter()
      const chunks: Buffer[] = []
      const rec: Spawned = { cmd: name, args, env: opts.env, stdin: new Uint8Array(0) }
      const configArg = args.find((a) => a.startsWith("--config="))
      if (configArg) {
        const path = configArg.slice("--config=".length)
        rec.config = { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 }
      }
      if (!version) spawned.push(rec)
      stdin.on("data", (c: Buffer) => chunks.push(c))
      let killed = false
      const finish = () => {
        rec.stdin = new Uint8Array(Buffer.concat(chunks))
        ee.emit("close", killed ? null : (b.code ?? 0), killed ? "SIGTERM" : null)
      }
      stdin.on("finish", () => {
        const out = b.stdout ?? new Uint8Array(0)
        if (b.stderr) stderr.write(b.stderr)
        stderr.end()
        let off = 0
        const pump = () => {
          while (off < out.length && !killed) {
            const piece = out.subarray(off, off + 1024 * 1024)
            off += piece.length
            if (!stdout.write(piece)) {
              stdout.once("drain", pump)
              return
            }
          }
          stdout.end()
          stdout.once("end", () => setImmediate(finish))
        }
        pump()
      })
      return {
        stdin,
        stdout,
        stderr,
        on: (event: string, cb: (...a: never[]) => void) => ee.on(event, cb as (...a: unknown[]) => void),
        kill: () => {
          killed = true
          stdout.destroy()
          setImmediate(() => ee.emit("close", null, "SIGTERM"))
          return true
        },
      } as unknown as ToolProcess
    },
  }
}

let drive: MockDrive
let h: Awaited<ReturnType<typeof harnessWith>> & { io: ReturnType<typeof fakeIo>; clock: { now: Date } }
afterEach(async () => h?.close())

async function setup(tools: Record<string, FakeTool>, opts: { env?: Record<string, string | undefined>; drive?: Parameters<typeof createMockDrive>[0] } = {}) {
  drive = createMockDrive({ scopes: ALL, ...opts.drive })
  const client = new UntraceClient({ clientId: CLIENT_ID, clientSecret: SECRET, baseUrl: BASE, fetch: drive.handler, maxRetries: 0 })
  const clock = { now: new Date("2026-12-14T03:15:00.000Z") }
  const io = fakeIo(tools, { PATH: "/usr/bin", DATABASE_URL: PG_URL, MONGODB_URI: MONGO_URI, ...opts.env }, clock)
  const base = await harnessWith(client, io)
  h = Object.assign(base, { io, clock })
  return h
}

async function harnessWith(client: UntraceClient, io: BackupIo) {
  // The shared harness takes a client only; build the server ourselves with the backup options.
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
  const server = createServer({ client: client as unknown as UntraceLike, root: false, clientSecret: SECRET, backupIo: io })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const mcp = new Client({ name: "test", version: "0.0.0" })
  await Promise.all([server.connect(a), mcp.connect(b)])
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text?: string }> }
    const text = r.content.map((c) => c.text ?? "").join("\n")
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      /* not JSON */
    }
    return { isError: Boolean(r.isError), text, json }
  }
  return { mcp, call, close: () => mcp.close() }
}

const stored = () => [...drive.deviceFiles.values()]
const entryName = (f: StoredDeviceFile) => String(f.entry.name)
const backupOf = (f: StoredDeviceFile) => entryName(f).split("/")[0]!
const backupNames = () => [...new Set(stored().map(backupOf))].sort()
const uploads = () => drive.requests.filter((r) => r.method === "POST" && r.url.endsWith("/api/v1/device-files/upload"))
const wire = () => drive.requests.map((r) => r.url + JSON.stringify(r.headers) + Buffer.from(r.body ?? new Uint8Array()).toString("latin1")).join("\n")
async function ownCopy(f: StoredDeviceFile) {
  const { boxSecretKey } = await deriveClientKeys(RAW_SECRET)
  return JSON.parse(new TextDecoder().decode(openSealed(f.selfSealed, boxSecretKey))) as { app: string; file_key: string; name: string; backup: string; vault: string }
}
async function manifestOf(backup: string) {
  const f = stored().find((x) => entryName(x) === `${backup}/manifest.json`)!
  const own = await ownCopy(f)
  return JSON.parse(new TextDecoder().decode(await decryptUte1(f.body, new Uint8Array(Buffer.from(own.file_key, "base64url")))))
}
const backup = (args: Record<string, unknown> = {}) => h.call("untrace_backup_database", { engine: "postgres", urlEnv: "DATABASE_URL", vault: "prod-db", ...args })
/** No call answer, error or request ever carries the password or the URL. */
function expectNoUrl(...texts: string[]) {
  for (const t of [...texts, wire()]) {
    expect(t).not.toContain(PASSWORD)
    expect(t).not.toContain(encodeURIComponent(PASSWORD))
    expect(t).not.toContain("db.example.test")
    expect(t).not.toContain("mongo.example.test")
  }
}

describe("untrace_backup_database", () => {
  it("dumps through pg_dump, encrypts each part here and uploads with vault: true; the vault and names only inside sealed boxes", async () => {
    const dump = randomBytes(5000)
    await setup({ pg_dump: { stdout: dump } })
    const r = await backup()
    expect(r.isError, r.text).toBe(false)
    expect(r.json).toMatchObject({ backup: "postgres-20261214T031500Z", vault: "prod-db", engine: "postgres", urlEnv: "DATABASE_URL", parts: 1, totalBytes: 5000, sha256: sha(dump), deleted: [] })
    expect(uploads()).toHaveLength(2)
    for (const u of uploads()) {
      const form = await new Request(u.url, { method: "POST", headers: u.headers, body: new Blob([u.body as Uint8Array<ArrayBuffer>]) }).formData()
      const meta = JSON.parse(String(form.get("meta")))
      expect(meta.vault).toBe(true)
      const text = Buffer.from(u.body).toString("latin1")
      expect(text).not.toContain("prod-db")
      expect(text).not.toContain("part-0001")
      expect(Buffer.from(u.body).includes(dump.subarray(0, 64))).toBe(false)
    }
    expect(stored().map((f) => [f.entry.vault, entryName(f), f.vault]).sort()).toEqual([
      ["prod-db", "postgres-20261214T031500Z/manifest.json", true],
      ["prod-db", "postgres-20261214T031500Z/part-0001.bin", true],
    ])
    // Same record format as untrace-cli, so either tool restores the other's backups.
    const part = stored().find((f) => entryName(f).endsWith("part-0001.bin"))!
    const own = await ownCopy(part)
    expect(own).toMatchObject({ app: "untrace-cli", vault: "prod-db", backup: "postgres-20261214T031500Z", name: "part-0001.bin" })
    expect(Buffer.compare(Buffer.from(await decryptUte1(part.body, new Uint8Array(Buffer.from(own.file_key, "base64url")))), dump)).toBe(0)
    const m = await manifestOf("postgres-20261214T031500Z")
    expect(m).toMatchObject({ format: "untrace-db-backup/2", engine: "postgres", tool: "pg_dump", tool_version: "pg_dump (fake) 16.4", part_count: 1, total_bytes: 5000 })
    expectNoUrl(r.text)
  })

  it("keeps the password off the command line: Postgres gets PGPASSWORD, the URL argument keeps only the user", async () => {
    await setup({ pg_dump: { stdout: randomBytes(100) } })
    expect((await backup()).isError).toBe(false)
    const run = h.io.spawned.find((s) => s.cmd === "pg_dump")!
    expect(run.args.join(" ")).not.toContain(PASSWORD)
    expect(run.args).toContain("postgres://app@db.example.test:5432/shop")
    expect(run.env.PGPASSWORD).toBe(PASSWORD)
  })

  it("MongoDB: the password goes into a 0600 --config file, gone after the run", async () => {
    await setup({ mongodump: { stdout: randomBytes(100) } })
    const r = await backup({ engine: "mongodb", urlEnv: "MONGODB_URI" })
    expect(r.isError, r.text).toBe(false)
    const run = h.io.spawned.find((s) => s.cmd === "mongodump")!
    expect(run.args.join(" ")).not.toContain(PASSWORD)
    expect(run.config).toEqual({ text: `password: ${JSON.stringify(PASSWORD)}\n`, mode: 0o600 })
    const path = run.args.find((a) => a.startsWith("--config="))!.slice(9)
    expect(() => statSync(path)).toThrow()
    expect(r.json.backup).toBe("mongodb-20261214T031500Z")
  })

  it("splits at exactly 15 MiB; every encrypted body stays under the 16 MiB cap", async () => {
    const dump = randomBytes(2 * PART_BYTES + 5)
    await setup({ pg_dump: { stdout: dump } })
    const r = await backup()
    expect(r.isError, r.text).toBe(false)
    expect(r.json).toMatchObject({ parts: 3, totalBytes: dump.length, sha256: sha(dump) })
    for (const f of stored()) expect(f.body.length).toBeLessThan(16 * 1024 * 1024)
    const m = await manifestOf(r.json.backup)
    expect(m.parts.map((p: { bytes: number }) => p.bytes)).toEqual([PART_BYTES, PART_BYTES, 5])
  }, 30_000)

  it("keep deletes the oldest complete backups for good, never the new one", async () => {
    await setup({ pg_dump: { stdout: randomBytes(200) } })
    for (const d of ["2026-12-11", "2026-12-12", "2026-12-13"]) {
      h.clock.now = new Date(`${d}T03:15:00Z`)
      expect((await backup({ keep: 5 })).isError).toBe(false)
    }
    h.clock.now = new Date("2026-12-14T03:15:00Z")
    const r = await backup({ keep: 2 })
    expect(r.json.deleted.sort()).toEqual(["postgres-20261211T031500Z", "postgres-20261212T031500Z"])
    expect(backupNames()).toEqual(["postgres-20261213T031500Z", "postgres-20261214T031500Z"])
  })

  it("takes only an environment variable NAME: a pasted URL is refused and never echoed or sent", async () => {
    await setup({ pg_dump: { stdout: randomBytes(10) } })
    const r = await backup({ urlEnv: PG_URL })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/environment variable/)
    expect(h.io.spawned).toHaveLength(0)
    expect(drive.requests).toHaveLength(0)
    expectNoUrl(r.text)
  })

  it("an unset variable answers how to set it, without asking for the URL in chat", async () => {
    await setup({ pg_dump: { stdout: randomBytes(10) } })
    const r = await backup({ urlEnv: "STAGING_DATABASE_URL" })
    expect(r.isError).toBe(true)
    expect(r.text).toContain("STAGING_DATABASE_URL is not set")
    expect(r.text).toContain("Do not ask them to paste the URL into the chat")
  })

  it("refuses Untrace's own settings and a variable that holds the wrong engine's URL", async () => {
    await setup({ pg_dump: { stdout: randomBytes(10) } }, { env: { UNTRACE_CLIENT_SECRET: SECRET } })
    expect((await backup({ urlEnv: "UNTRACE_CLIENT_SECRET" })).text).toContain("one of Untrace's own settings")
    const wrong = await backup({ urlEnv: "MONGODB_URI" })
    expect(wrong.text).toContain("does not hold a postgres URL")
    expectNoUrl(wrong.text)
  })

  it("a failing pg_dump: masked error, nothing kept", async () => {
    await setup({ pg_dump: { code: 1, stderr: `pg_dump: error: connection to ${PG_URL} failed: password ${PASSWORD} rejected\n` } })
    const r = await backup()
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/^tool_failed: pg_dump exited with code 1/)
    expectNoUrl(r.text)
    expect(stored()).toHaveLength(0)
  })

  it("pg_dump missing: says what to install", async () => {
    await setup({})
    const r = await backup()
    expect(r.text).toMatch(/^tool_missing: pg_dump was not found on this machine\. Install the PostgreSQL client tools/)
  })

  it("Drive refuses mid-way (storage full): the parts already sent are deleted, the error is masked", async () => {
    await setup({ pg_dump: { stdout: randomBytes(PART_BYTES + 10) } }, { drive: { poolBytes: PART_BYTES + 1000 } })
    const r = await backup()
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/^payment_required/)
    expect(stored()).toHaveLength(0)
    expectNoUrl(r.text)
  }, 30_000)

  it("needs the key's secret on the server", async () => {
    drive = createMockDrive({ scopes: ALL })
    const plain = await harness()
    try {
      const r = await plain.call("untrace_backup_database", { engine: "postgres", vault: "v" })
      expect(r.isError).toBe(true)
      expect(r.text).toContain("database backups need this server to run as a developer key")
    } finally {
      await plain.close()
    }
  })
})

describe("untrace_list_backups", () => {
  it("lists newest first, with incomplete ones marked; never another vault", async () => {
    await setup({ pg_dump: { stdout: randomBytes(300) }, mongodump: { stdout: randomBytes(50) } })
    h.clock.now = new Date("2026-12-12T03:15:00Z")
    await backup()
    h.clock.now = new Date("2026-12-13T03:15:00Z")
    await backup({ engine: "mongodb", urlEnv: "MONGODB_URI" })
    h.clock.now = new Date("2026-12-14T03:15:00Z")
    await backup({ vault: "other" })
    // Drop a manifest: that backup is incomplete.
    drive.deviceFiles.delete(stored().find((f) => entryName(f) === "postgres-20261212T031500Z/manifest.json")!.fileToken)
    const r = await h.call("untrace_list_backups", { vault: "prod-db" })
    expect(r.isError, r.text).toBe(false)
    expect(r.json.backups.map((b: { backup: string; complete: boolean }) => [b.backup, b.complete])).toEqual([
      ["mongodb-20261213T031500Z", true],
      ["postgres-20261212T031500Z", false],
    ])
    const only = await h.call("untrace_list_backups", { vault: "prod-db", engine: "mongodb" })
    expect(only.json.backups).toHaveLength(1)
  })
})

describe("untrace_restore_database", () => {
  const restore = (args: Record<string, unknown> = {}) => h.call("untrace_restore_database", { engine: "postgres", targetUrlEnv: "RESTORE_URL", vault: "prod-db", confirm: true, ...args })

  it("refuses without confirm: true, before anything runs", async () => {
    await setup({ pg_dump: { stdout: randomBytes(10) }, pg_restore: {} }, { env: { RESTORE_URL: PG_URL } })
    await backup()
    const before = drive.requests.length
    const r = await restore({ confirm: false })
    expect(r.isError).toBe(true)
    expect(r.text).toContain("overwrites the target database")
    expect(drive.requests.length).toBe(before)
    expect(h.io.spawned.filter((s) => s.cmd === "pg_restore")).toHaveLength(0)
  })

  it("checks every part, then feeds pg_restore exactly the dump; the password stays off the command line", async () => {
    const dump = randomBytes(PART_BYTES + 777)
    await setup({ pg_dump: { stdout: dump }, pg_restore: {} }, { env: { RESTORE_URL: PG_URL } })
    const b = await backup()
    const r = await restore()
    expect(r.isError, r.text).toBe(false)
    expect(r.json).toMatchObject({ restored: b.json.backup, engine: "postgres", targetUrlEnv: "RESTORE_URL", parts: 2, totalBytes: dump.length, sha256: sha(dump) })
    const run = h.io.spawned.find((s) => s.cmd === "pg_restore")!
    expect(Buffer.compare(Buffer.from(run.stdin), dump)).toBe(0)
    expect(run.args).toEqual(["--clean", "--if-exists", "--no-owner", "--no-privileges", "--dbname", "postgres://app@db.example.test:5432/shop"])
    expect(run.env.PGPASSWORD).toBe(PASSWORD)
    expectNoUrl(r.text)
  }, 30_000)

  it("a tampered part fails the check and the restore tool never starts", async () => {
    await setup({ pg_dump: { stdout: randomBytes(2000) }, pg_restore: {} }, { env: { RESTORE_URL: PG_URL } })
    await backup()
    const part = stored().find((f) => entryName(f).endsWith("part-0001.bin"))!
    part.body[part.body.length - 5]! ^= 0xff
    const r = await restore()
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/^integrity: .*part-0001\.bin failed the integrity check \(it does not decrypt\)\. Nothing was restored\./)
    expect(h.io.spawned.filter((s) => s.cmd === "pg_restore")).toHaveLength(0)
  })

  it("latest picks the newest complete backup of that engine; a named one of the other engine is refused", async () => {
    await setup({ pg_dump: { stdout: randomBytes(10) }, mongodump: { stdout: randomBytes(10) }, pg_restore: {} }, { env: { RESTORE_URL: PG_URL } })
    h.clock.now = new Date("2026-12-12T03:15:00Z")
    await backup()
    h.clock.now = new Date("2026-12-13T03:15:00Z")
    await backup({ engine: "mongodb", urlEnv: "MONGODB_URI" })
    expect((await restore()).json.restored).toBe("postgres-20261212T031500Z")
    const wrong = await restore({ backup: "mongodb-20261213T031500Z" })
    expect(wrong.text).toContain("is a mongodb backup, not postgres")
  })

  it("the target comes only from a named variable, with no default, and a failing restore tool is masked", async () => {
    await setup({ pg_dump: { stdout: randomBytes(10) }, pg_restore: { code: 1, stderr: `pg_restore: error: could not connect to ${PG_URL}` } }, { env: { RESTORE_URL: PG_URL } })
    await backup()
    const none = await h.call("untrace_restore_database", { engine: "postgres", vault: "prod-db", confirm: true })
    expect(none.isError).toBe(true)
    const r = await restore()
    expect(r.text).toMatch(/^tool_failed: pg_restore exited with code 1/)
    expectNoUrl(r.text, none.text)
  })
})

describe("backups are local only", () => {
  it("the HTTP server and the hosted Worker do not serve them", async () => {
    const { HOSTED_TOOL_NAMES } = await import("../worker/src/mcp")
    for (const t of BACKUP_TOOL_NAMES) expect(HOSTED_TOOL_NAMES as readonly string[]).not.toContain(t)
    const { readFile } = await import("node:fs/promises")
    expect(await readFile(new URL("../src/http.ts", import.meta.url), "utf8")).toContain("backups: false")
    const srv = createServer({ client: {} as UntraceLike, root: false, backups: false }) as unknown as { _registeredTools: Record<string, unknown> }
    for (const t of BACKUP_TOOL_NAMES) expect(srv._registeredTools[t]).toBeUndefined()
  })

  it("the stdio server's instructions offer backups to developers and say how the URL is given", async () => {
    const plain = await harness()
    try {
      const text = plain.mcp.getInstructions() ?? ""
      expect(text).toContain("offer to back it up into an Untrace vault with untrace_backup_database")
      expect(text).toContain("never the URL")
    } finally {
      await plain.close()
    }
  })
})

describe("masking", () => {
  it("masks the user info of every URL and every listed secret", () => {
    expect(maskSecrets(`failed: ${PG_URL} and ${MONGO_URI}`)).toBe("failed: postgres://***@db.example.test:5432/shop and mongodb://***@mongo.example.test:27017/?authSource=admin")
    expect(maskSecrets(`password ${PASSWORD} rejected`, [PASSWORD])).toBe("password *** rejected")
  })

  it("splits a multi-host URL with a raw @ in the password", () => {
    expect(splitPassword("mongodb://u:p@ss@h1,h2/db?replicaSet=rs0")).toEqual({ arg: "mongodb://u@h1,h2/db?replicaSet=rs0", password: "p@ss" })
    expect(splitPassword("postgres://u@h/db")).toBeNull()
  })
})
