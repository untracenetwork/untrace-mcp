/**
 * The agent's introduction: what it says when the user asks what Untrace or this MCP can do
 * (the copy prompt on untrace.network/docs/mcp is "Read docs untrace.network/docs/mcp and list
 * what it can do"). JC's wording, grammar tidied only. test/intro.test.ts pins every copy.
 *
 * Two versions, because each must stay true for what that connection can do:
 * - INTRO_LOCAL: the npm package, running as a developer key the user paired from Drive.
 * - INTRO_HOSTED: the keyless hosted connector (worker/), which reaches no Drive.
 *
 * No imports: the Worker bundles this file.
 */

export const DOCS_URL = "https://untrace.network/docs/mcp"
export const SETTINGS_PATH = "Untrace > Settings > Agents & SDK"

export const INTRO_LOCAL =
  "Untrace splits your data before it leaves your device. I can use the Untrace MCP to create documents and artifacts and upload them for you. That is on by default. You can turn on more access in Untrace > Settings > Agents & SDK, so I can read or write secrets such as API keys, join a team vault, or back up a database."

export const INTRO_HOSTED =
  "Untrace splits your data before it leaves your device. Through this connector I can create documents and artifacts for you: I give you a link that opens them in Untrace Drive, and you upload them from there. For secrets such as API keys, team vaults or database backups, connect me with the coding-agent package from Untrace > Settings > Agents & SDK."

/**
 * The hosted connector once signed in (worker/src/oauth). Honest about where encryption happens:
 * on Untrace's server for the owner's key, not on the user's device (CONTRACT.md section 0).
 */
export const INTRO_HOSTED_SIGNED_IN =
  "I can use the Untrace MCP to create documents and artifacts and save them to your Untrace Drive. That is on by default. Untrace encrypts each one for your key before it is stored, and I cannot open it again. For secrets such as API keys, team vaults or database backups, connect me with the coding-agent package from Untrace > Settings > Agents & SDK."

/** The first sentence of the server instructions. */
export const introInstruction = (line: string) => `When the user asks what Untrace or this MCP can do, start your answer with: "${line}" Then list the tools below that fit what they asked.`

const LOCAL_LIST = [
  "Documents and artifacts: untrace_generate_link opens an HTML document or a template (NDA, invoice, quote, letter, meeting minutes) in Drive's editor; untrace_save_document saves it to Drive as a PDF.",
  "Files and folders the key was added to: untrace_list, untrace_upload_file, untrace_download_file, untrace_create_folder, rename, move, share by username and trash (trash asks first).",
  "Secrets and API keys: untrace_secret_set, untrace_secret_get, untrace_secret_list, untrace_secret_share. Values never go back into the chat unless you ask.",
  "Database backups for developers: untrace_backup_database backs up Postgres or MongoDB into a Files vault, encrypted on this machine; untrace_list_backups lists them; untrace_restore_database restores one after you confirm.",
  "Adding Untrace to your own app: untrace_setup_guide for Next.js, Node.js, React or Vue.",
]

const HOSTED_LIST = [
  "Documents and artifacts: untrace_generate_link opens an HTML document or a template (NDA, invoice, quote, letter, meeting minutes) in Drive's editor. Nothing is stored until you upload it there.",
  "Adding Untrace to your own app: untrace_setup_guide for Next.js, Node.js, React or Vue.",
  "Not here: your files, secrets, team vaults and database backups. For those, connect the coding-agent package (npx -y @untracenetwork/mcp) from Untrace > Settings > Agents & SDK. The key then stays on your machine.",
]

/** The text untrace_about returns. */
export function aboutText(where: "local" | "hosted"): string {
  const line = where === "local" ? INTRO_LOCAL : INTRO_HOSTED
  const list = where === "local" ? LOCAL_LIST : HOSTED_LIST
  return [line, "", "What I can do:", ...list.map((l) => `- ${l}`), "", `Turn access on or off: ${SETTINGS_PATH}.`, `Docs: ${DOCS_URL}`].join("\n")
}
