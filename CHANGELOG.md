# Changelog

## Unreleased

- Hosted sign-in turned on in `worker/wrangler.toml`: `HOSTED_OAUTH = "1"`, the `OAUTH_KV` binding
  (no id; wrangler creates it) and a `REGISTER_LIMITER` of 10 registrations a minute per IP. It runs
  once the deployer sets the `TOKEN_KEY` secret. With it on, every `/mcp` call needs a sign-in.
- Hosted sign-in for the hosted connector, off by default (`HOSTED_OAUTH`, `TOKEN_KEY`, `OAUTH_KV`).
  The Worker becomes an OAuth authorization server for AI apps. It follows the MCP authorization
  spec: discovery, dynamic client registration, client metadata documents, PKCE S256 and `iss` on
  every redirect.
  - The owner approves on Drive's `/connect` page with kind `mcp`. A signed-in connection gets
    `untrace_save_document`, which saves a PDF to the "Agent documents" vault.
  - The connection is write-only: the document is sealed to the owner's key, the connection's box
    key is a throwaway, and it holds only the `upload` scope.
  - Nothing that can decrypt user data is stored. Without the three settings the Worker is the
    keyless server, unchanged. See worker/README.md.
- PDF building without a file system (`src/doc-build.ts`), shared by the package and the Worker.

- The agent introduces itself: when the user asks what Untrace or this MCP can do ("Read docs
  untrace.network/docs/mcp and list what it can do"), the server instructions tell it to start
  with one line (documents and artifacts on by default; secrets, team vaults and database backups
  turned on in Untrace > Settings > Agents & SDK). The hosted connector has its own line that
  claims only what it does. New tool `untrace_about` (package and hosted connector, no key)
  returns the line, the tools by task and that settings path. The same line is in README.md,
  llms.txt and SKILL.md.
- Database backups (stdio only): `untrace_backup_database`, `untrace_list_backups` and
  `untrace_restore_database` back up Postgres or MongoDB into a Files vault and restore them. The
  connection URL is read from an environment variable the agent names (`urlEnv`,
  `targetUrlEnv`), never passed in or returned. The dump is encrypted on this machine part by
  part and never written to disk in plain text, then sent to Drive's device uploads with
  `vault: true`. A restore checks every part's SHA-256 before the restore tool starts and needs
  `confirm: true`. Passwords are masked in every error. Ported from untrace-cli `src/backup.ts`
  (same record and manifest format). The remote HTTP server and the hosted connector do not
  serve them.
- Hosted connector: `worker/` is a Cloudflare Worker that serves `untrace_generate_link` (no
  `path` input) and `untrace_setup_guide` over stateless MCP Streamable HTTP at
  `https://mcp.untrace.network/mcp`, with `GET /health`. No sign-in, no key, no storage, no logs;
  60 requests a minute per IP address, request bodies up to 2.5 MB. Tools that reach a Drive are
  not hosted. The tools' schemas and handlers moved to `src/keyless.ts`, shared by the package and
  the Worker, so both answer the same for the same input. The npm package's contents do not
  change. See worker/README.md.
- `untrace_save_document`: takes an HTML document (`html`, a local `.html`/`.htm` file at `path`,
  or a `template` with `fields`), makes a PDF from it on this machine and uploads it into a Drive
  folder as this server's key (the agent key from `agent init` and `agent claim`, or
  `UNTRACE_CLIENT_ID`). The PDF is encrypted before it is stored, like any upload. The HTML is read
  with the rules of Drive's Generate editor and laid out with its print styles: Geist and Geist
  Mono (bundled under `fonts/`, SIL Open Font License 1.1), A4, US Letter or Legal, page numbers,
  repeated table header rows, page breaks from `break-before: page`. At most 256 KB of HTML and 10
  pages; over either limit nothing is uploaded. `folderId` may be left out when the key can add
  files to exactly one top-level folder. Returns the file id, name, page count and a Drive `url`.
  New dependencies: `pdf-lib`, `@pdf-lib/fontkit`, `parse5`. See docs/SAVE-DOCUMENT.md.

- `untrace_generate_link`: above about 200 KB (204,800 bytes) of HTML the answer carries a
  `warning` (the link works, but chat apps can cut very long links); more than 2 MiB is still
  refused. The link builder is now a pure module with no Node built-ins
  (`CompressionStream("deflate-raw")`, `btoa`), exported as `@untracenetwork/mcp/generate`, so a
  browser or an edge worker can import it. `buildGenerateLink` is now async and rejects with
  `GenerateLinkError`. The tool description carries the whole public guide (limits, what the
  editor keeps and removes, how to build the link by hand), matching
  https://untrace.network/docs/generate-links. Corrected: inline styles and images do not survive
  the editor's cleanup.
- `untrace_generate_link` templates: `template` (`mutual-nda`, `invoice`, `proposal-quote`,
  `letter`, `meeting-minutes`) starts from the same templates as Drive's editor, byte for byte (the
  NDA is Common Paper Mutual NDA 1.0, CC BY 4.0, credit line kept). `fields` fills them: each value
  replaces every `<mark>[Name]</mark>` of its field as escaped plain text; an empty value leaves the
  field highlighted; unknown names are refused; at most 200 fields of 2,000 characters. The answer
  adds `template`, `fieldsFilled` and `fieldsLeft`. Give exactly one of `html`, `path` or
  `template`. A refusal never repeats a value.
- `untrace_generate_link`: turns an HTML document (`html`, or a local `.html`/`.htm` file at
  `path`) into a link that opens it in Drive's editor at `/generate`. The document travels in the
  URL fragment (`#doc=` deflate-raw + base64url, or `#html=`), so no server receives the draft. No
  request, no key needed, nothing logged. At most 2 MiB of HTML and 1,500,000 payload characters.
  See docs/GENERATE.md.
- Connected project: `agent claim --project aiteam.space` (or `UNTRACE_AGENT_PROJECT`, the flag
  wins) names the project the agent works for. It is sent as `project` and signed into the claim as
  a `project:` line, the same as Drive. Only `aiteam.space` is accepted; anything else is refused
  before any request. Without a project the request and the signed message are unchanged.
- Secrets v0: `untrace_secret_set`, `untrace_secret_get`, `untrace_secret_list`,
  `untrace_secret_share`, `untrace_secret_unshare`. A secret is a small encrypted file in a reserved
  `.untrace/secrets/<name>` folder of the owner's Drive, made and opened by the SDK like any file,
  with per-secret key entries. Set never returns the value, list returns names only, and a value
  this server has seen is redacted from every other result, error and log line.
- Secrets: own vault first. `set` writes only into this key's own `/.untrace/secrets/<name>`;
  `get`, `share` and `unshare` read only the own vault, and `list` adds shared secrets only with
  `includeShared: true`. A shared secret is used only with `shared: true` (or its `id`) and is marked
  `shared: true`; Untrace refuses a write into another owner's folder and a share with another
  account's key, both mapped to a plain refusal. `untrace_secret_unshare` needs `confirm: true`.

## 2.0.0 (unreleased)

- `untrace-mcp agent claim <link> --want ...`: claim a one-time agent link from Drive (Settings >
  Developer > Give your agent access). Public keys and signatures only; the link works once.

Built on `@untracenetwork/sdk` ^2.0.0 (Drive API v1: OAuth client credentials, files encrypted on
the developer's machine).

- New tools: `untrace_list` (folders and files), folders (`untrace_create_folder`,
  `untrace_get_folder`, `untrace_rename_folder`, `untrace_move_folder`, `untrace_trash_folder`),
  `untrace_move_file`, sharing (`untrace_share` offers a file or folder to a username,
  `untrace_list_incoming_shares`, `untrace_accept_share`; the person accepts with their own key),
  key entries (`untrace_list_keys`, `untrace_attach_key`, `untrace_change_key`,
  `untrace_remove_key`; key types `passkey` and `client`, role `none` to block), `untrace_whoami`.
- `untrace_upload_file` needs `folderId`: a folder the key was added to as editor or admin. The key
  becomes an editor of the new file. A folder it was not added to answers
  `folder_access_required`.
- Removed: `untrace_list_files` (use `untrace_list`) and the per-file member tools
  `untrace_list_members`, `untrace_add_member`, `untrace_set_member_role`, `untrace_remove_member`
  (use the key tools).
- `untrace_upload_file` also takes inline `content`; `untrace_download_file` returns the file
  inline when no `path` is given. Upload limit is 16 MB (Drive API v1).
- New Streamable HTTP transport with a built-in OAuth 2.1 authorization server (authorization
  code + PKCE), so the server works as a Claude custom connector and a ChatGPT app:
  `untrace-mcp http`, `untrace-mcp new-connector-secret`.
- Folders, key entries and sharing are live in Drive API v1. The MCP server does no
  cryptography: the SDK makes folder keys, opens key paths and seals keys on this machine.
- Licence is now Apache-2.0.

## 1.0.0 (not published)

- First version: an MCP stdio server on `@untracenetwork/sdk` ^1.0.0.
