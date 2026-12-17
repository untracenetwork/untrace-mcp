/**
 * The agent's introduction: what an agent says when the user asks "Read docs untrace.network/docs/mcp
 * and list what it can do". JC's line (grammar tidied only), pinned word for word, in the stdio
 * server's instructions, the hosted Worker's instructions (its honest version), the untrace_about
 * tool on both, and README.md, llms.txt and SKILL.md.
 */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { harness } from "./helpers"

const intro = () => import("../src/intro")
const worker = () => import("../worker/src/mcp")
const root = fileURLToPath(new URL("../", import.meta.url))
const read = (p: string) => readFileSync(`${root}${p}`, "utf8")

const LOCAL =
  "Untrace splits your data before it leaves your device. I can use the Untrace MCP to create documents and artifacts and upload them for you. That is on by default. You can turn on more access in Untrace > Settings > Agents & SDK, so I can read or write secrets such as API keys, join a team vault, or back up a database."
const HOSTED =
  "Untrace splits your data before it leaves your device. Through this connector I can create documents and artifacts for you: I give you a link that opens them in Untrace Drive, and you upload them from there. For secrets such as API keys, team vaults or database backups, connect me with the coding-agent package from Untrace > Settings > Agents & SDK."

describe("the introduction line", () => {
  it("the local package's line is JC's, word for word", async () => {
    const { INTRO_LOCAL } = await intro()
    expect(INTRO_LOCAL).toBe(LOCAL)
  })

  it("the hosted line claims only what the keyless connector does", async () => {
    const { INTRO_HOSTED } = await intro()
    expect(INTRO_HOSTED).toBe(HOSTED)
    expect(INTRO_HOSTED).not.toMatch(/I can read or write secrets|back up a database/)
  })

  it("the stdio server's instructions open with how to answer 'what can Untrace do'", async () => {
    const h = await harness()
    try {
      const text = h.mcp.getInstructions() ?? ""
      expect(text.startsWith(`When the user asks what Untrace or this MCP can do, start your answer with: "${LOCAL}"`)).toBe(true)
    } finally {
      await h.close()
    }
  })

  it("the hosted Worker's instructions open with the hosted line", async () => {
    const { createHostedServer } = await worker()
    const s = createHostedServer() as unknown as { server: { _instructions?: string } }
    const text = s.server._instructions ?? ""
    expect(text.startsWith(`When the user asks what Untrace or this MCP can do, start your answer with: "${HOSTED}"`)).toBe(true)
    expect(text).toContain("Settings > Agents & SDK")
  })

  it("untrace_about answers the line, the capability list and the settings path, with no key", async () => {
    const h = await harness({ client: () => {
      throw new Error("untrace_about must not touch the Drive client")
    } } as never)
    try {
      const r = await h.call("untrace_about")
      expect(r.isError).toBe(false)
      expect(r.text.startsWith(LOCAL)).toBe(true)
      for (const part of ["untrace_save_document", "untrace_generate_link", "untrace_secret_set", "untrace_backup_database", "Untrace > Settings > Agents & SDK", "https://untrace.network/docs/mcp"]) {
        expect(r.text).toContain(part)
      }
    } finally {
      await h.close()
    }
  })

  it("README.md, llms.txt and SKILL.md carry the line", () => {
    for (const f of ["README.md", "llms.txt", "SKILL.md"]) expect(read(f).replace(/\s+/g, " ")).toContain(LOCAL)
  })

  it("README.md and llms.txt carry the hosted line too", () => {
    for (const f of ["README.md", "llms.txt"]) expect(read(f).replace(/\s+/g, " ")).toContain(HOSTED)
  })
})
