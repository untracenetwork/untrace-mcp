/**
 * Opt-in round trip with a real Postgres: real pg_dump and pg_restore through the MCP tools, the
 * real SDK, and the mock Drive's device uploads. Skipped unless UNTRACE_TEST_PG_URL and
 * UNTRACE_TEST_PG_RESTORE_URL point at two scratch databases (the first with a table `orders`;
 * the second is overwritten). CI does not set them.
 */
import { spawnSync } from "node:child_process"

import { UntraceClient } from "@untracenetwork/sdk"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { describe, expect, it } from "vitest"

import { realBackupIo } from "../src/backup/db"
import { createServer, type UntraceLike } from "../src/server"
import { BASE, CLIENT_ID, SECRET, createMockDrive } from "./mock-drive"

const SRC = process.env.UNTRACE_TEST_PG_URL
const DST = process.env.UNTRACE_TEST_PG_RESTORE_URL

const psql = (url: string, sql: string) => {
  const r = spawnSync("psql", [url, "-At", "-c", sql], { encoding: "utf8" })
  if (r.status !== 0) throw new Error(r.stderr)
  return r.stdout.trim()
}

describe.skipIf(!SRC || !DST)("real Postgres round trip", () => {
  it("backs up with pg_dump, restores with pg_restore into another database, rows equal", async () => {
    const drive = createMockDrive({ scopes: ["download", "upload", "delete", "manage-sharing"] })
    const client = new UntraceClient({ clientId: CLIENT_ID, clientSecret: SECRET, baseUrl: BASE, fetch: drive.handler, maxRetries: 0 })
    const server = createServer({ client: client as unknown as UntraceLike, root: false, clientSecret: SECRET, backupIo: realBackupIo({ ...process.env, SHOP_URL: SRC, SHOP_RESTORE_URL: DST }) })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await Promise.all([server.connect(a), mcp.connect(b)])
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] }
      return { isError: Boolean(r.isError), text: r.content.map((c) => c.text ?? "").join("\n") }
    }
    try {
      const before = psql(SRC!, "select count(*), sum(qty), md5(string_agg(item, ',' order by id)) from orders")
      const up = await call("untrace_backup_database", { engine: "postgres", urlEnv: "SHOP_URL", vault: "rt" })
      expect(up.isError, up.text).toBe(false)
      const down = await call("untrace_restore_database", { engine: "postgres", targetUrlEnv: "SHOP_RESTORE_URL", vault: "rt", confirm: true })
      expect(down.isError, down.text).toBe(false)
      expect(psql(DST!, "select count(*), sum(qty), md5(string_agg(item, ',' order by id)) from orders")).toBe(before)
      for (const t of [up.text, down.text]) expect(t).not.toContain(new URL(SRC!).password)
    } finally {
      await mcp.close()
    }
  }, 60_000)
})
