/**
 * HTML to a named PDF, with no file system: the caller passes the font loader. The npm package
 * (./save-document) reads the bundled fonts from disk; the hosted Worker bundles them.
 */
import { ToolRefusal } from "./refusal"
import { documentTitle, htmlToBlocks, pdfFileName, plainText } from "./doc-blocks"
import { PAPER_IDS, renderPdf, type FontFile, type PaperId, type RenderNotes } from "./doc-pdf"

export { PAPER_IDS, type FontFile, type PaperId }

/** Largest HTML accepted, in UTF-8 bytes (256 KiB). */
export const MAX_SAVE_HTML_BYTES = 256 * 1024
/** Most pages one saved document may have. */
export const MAX_SAVE_PAGES = 10

const KB = (n: number) => `${Math.round(n / 1024)} KB`

export interface BuiltDocument {
  bytes: Uint8Array
  name: string
  title: string
  pages: number
  htmlBytes: number
  warnings: string[]
}

function glyphWarning(n: RenderNotes): string | null {
  if (!n.missingGlyphs) return null
  const sample = n.missingSample.map((c) => JSON.stringify(c)).join(", ")
  return `${n.missingGlyphs} character(s) are not in the document font (Geist covers Latin, Greek and Cyrillic) and show as "?": ${sample}.`
}

/** HTML to a named PDF. Refuses over 256 KB of HTML, an empty document, or more than 10 pages. */
export async function buildDocumentPdf(
  html: string,
  opts: { name?: string; paper?: PaperId; loadFont: (f: FontFile) => Uint8Array }
): Promise<BuiltDocument> {
  const htmlBytes = new TextEncoder().encode(html).byteLength
  if (htmlBytes > MAX_SAVE_HTML_BYTES) {
    throw new ToolRefusal(
      `Refused: the HTML is ${htmlBytes} bytes (${KB(htmlBytes)}). untrace_save_document takes at most ${MAX_SAVE_HTML_BYTES} bytes (256 KB) of HTML. Shorten it, or split it into parts and save each part with its own name.`
    )
  }
  if (!html.trim()) throw new ToolRefusal("Refused: the HTML is empty.")
  const blocks = htmlToBlocks(html)
  if (!plainText(blocks) && !blocks.some((b) => b.type === "hr" || b.type === "table")) {
    throw new ToolRefusal("Refused: nothing is left to save after cleanup (no text, lists or tables). Images, scripts and styles are removed. Write the document as text, headings, lists and tables.")
  }
  const heading = documentTitle(blocks)
  const name = pdfFileName(opts.name?.trim() || heading)
  const title = name.replace(/\.pdf$/i, "")
  const r = await renderPdf(blocks, { paper: opts.paper ?? "a4", title, loadFont: opts.loadFont, maxPages: MAX_SAVE_PAGES })
  if (!r.bytes) {
    throw new ToolRefusal(
      `Refused: the document is ${r.pages} pages. untrace_save_document saves at most ${MAX_SAVE_PAGES} pages. Split it into parts of at most ${MAX_SAVE_PAGES} pages and save each part with its own name, for example "${title} (part 1)".`
    )
  }
  const warnings: string[] = []
  const g = glyphWarning(r.notes)
  if (g) warnings.push(g)
  return { bytes: r.bytes, name, title, pages: r.pages, htmlBytes, warnings }
}

