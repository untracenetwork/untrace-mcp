/**
 * untrace_save_document on the hosted Worker (CONTRACT.md section 5), for a signed-in
 * connection: HTML or a template in, a PDF made here, encrypted here and uploaded write-only into
 * the owner's "Agent documents" vault. No folderId and no path: the connection has no read
 * access, so it cannot list folders, and nothing it saves can be opened by it again.
 */
import { buildDocumentPdf, MAX_SAVE_HTML_BYTES, MAX_SAVE_PAGES, PAPER_IDS, type FontFile, type PaperId } from "../../../src/doc-build"
import { FONT_BASE64 } from "../../../src/generated/fonts"
import { readDocumentInput } from "../../../src/keyless"
import { ToolRefusal } from "../../../src/refusal"
import { TEMPLATE_IDS, type TemplateId } from "../../../src/templates"
import { z } from "zod"

import { fromB64 } from "./b64"
import { AGENT_VAULT, DriveError, uploadWriteOnly } from "./drive"
import type { Session } from "./auth"

const fonts = new Map<FontFile, Uint8Array>()
function loadFont(f: FontFile): Uint8Array {
  let b = fonts.get(f)
  if (!b) {
    const raw = FONT_BASE64[f]
    if (!raw) throw new ToolRefusal(`Refused: the document font ${f} is missing from this server.`)
    b = fromB64(raw)
    fonts.set(f, b)
  }
  return b
}

export const HOSTED_SAVE_DESCRIPTION = [
  "Save a document to the user's Untrace Drive as a PDF, in the vault \"Agent documents\". This server turns the HTML into the PDF, with the same rules and page style as Drive's Generate editor: do not build a PDF yourself.",
  "Write-only: the PDF is encrypted on Untrace's server for the owner's key before it is stored, and this connection cannot open, list or change it afterwards. Only the owner can, in Drive.",
  "Input: exactly one of html (a full page or a fragment) or template (mutual-nda, invoice, proposal-quote, letter, meeting-minutes) with fields. name sets the file name (.pdf is added); without it the first heading names the file. paper is a4 (default), letter or legal.",
  `Limits: at most ${MAX_SAVE_HTML_BYTES} bytes (256 KB) of HTML and ${MAX_SAVE_PAGES} pages. Over either limit nothing is saved: split the document into parts and save each part with its own name.`,
  "Images, scripts, styles and forms are removed; headings, text styles, lists, quotes and tables are kept.",
].join(" ")

export const hostedSaveTool = {
  title: "Save a document to Drive (write-only)",
  description: HOSTED_SAVE_DESCRIPTION,
  inputSchema: {
    html: z.string().min(1).optional().describe("The document as HTML: a full page or a fragment. At most 256 KB."),
    template: z.enum(TEMPLATE_IDS as unknown as [TemplateId, ...TemplateId[]]).optional().describe("A ready-made document to fill instead of html."),
    fields: z.record(z.string(), z.string()).optional().describe("Template fields, with template only."),
    name: z.string().min(1).max(200).optional().describe("File name; .pdf is added."),
    paper: z.enum(PAPER_IDS as unknown as [PaperId, ...PaperId[]]).optional().describe("a4 (default), letter or legal."),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}

export interface HostedSaveArgs {
  html?: string
  template?: TemplateId
  fields?: Record<string, string>
  name?: string
  paper?: PaperId
}

export async function hostedSave(session: Session, args: HostedSaveArgs, deps: { fetch: typeof fetch; drive: string; now: () => number }) {
  const { doc } = await readDocumentInput({ html: args.html, template: args.template, fields: args.fields })
  const built = await buildDocumentPdf(doc, { name: args.name, paper: args.paper, loadFont })
  const send = async () =>
    uploadWriteOnly(deps.fetch, deps.drive, await session.driveToken(), { plain: built.bytes, name: built.name, mime: "application/pdf", boxPublicKey: fromB64(session.bp), now: new Date(deps.now()) })
  try {
    const up = await send()
    const result = { name: built.name, pages: built.pages, size: up.size, vault: AGENT_VAULT, warnings: built.warnings }
    const text = [
      `Saved "${built.name}" (${built.pages} page${built.pages === 1 ? "" : "s"}). It shows in the "${AGENT_VAULT}" vault the next time the owner opens Untrace Drive.`,
      "This connection is write-only: it cannot open this file again. Tell the user where to find it.",
      ...built.warnings,
    ].join(" ")
    return { content: [{ type: "text" as const, text }], structuredContent: result }
  } catch (err) {
    if (err instanceof DriveError && err.status === 401) {
      await session.forget()
      throw new ToolRefusal("Refused: this connection was removed in Untrace Drive. Connect Untrace again in your app.")
    }
    if (err instanceof DriveError && err.status === 403) {
      throw new ToolRefusal("Refused: Generate documents and artifacts is off for this connection. The owner can turn it on in Untrace > Settings > Agents & SDK.")
    }
    if (err instanceof DriveError && err.status === 402) {
      throw new ToolRefusal("Refused: the owner's Drive is full. Nothing was saved.")
    }
    throw err
  }
}
