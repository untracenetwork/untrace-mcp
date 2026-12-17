# Hosted MCP server

This folder is a Cloudflare Worker that serves the Untrace MCP tools that need no key at
`https://mcp.untrace.network/mcp`. Anyone can add it to Claude as a custom connector. It needs no
sign-in.

## What it serves

| Tool | What it does |
| --- | --- |
| `untrace_generate_link` | Turns an HTML document, or one of Drive's templates with its fields, into a link that opens it in Untrace Drive's editor. |
| `untrace_setup_guide` | Returns the steps and code for adding the Drive SDK to a Next.js, Node.js, React or Vue app. |
| `untrace_about` | Says what this connector can do, and that files, secrets, team vaults and database backups need the coding-agent package from Untrace > Settings > Agents & SDK. |

All three are the npm package's own tools (`src/keyless.ts`), so the same input gets the same answer.
Two differences: `untrace_about` describes this connector, not the package, and `untrace_generate_link` here has no `path` input, because the Worker has no
files to read. Write the document into `html` instead.

The tools that reach a Drive (files, folders, keys, shares, secrets, `untrace_save_document`) are
not served here: a shared server would have to hold each person's developer key, and access to a
person's files must stay with a key that person holds. Run the npm package
(`npx -y @untracenetwork/mcp`) with your own key for those.

## Hosted sign-in

With the sign-in on, Claude, ChatGPT, Cursor and VS Code can connect this server to a person's Drive.
The person approves on Untrace Drive. The connection can save documents to Drive. It cannot read
anything. The full design, including what Drive does, is in the contract
(`CONTRACT.md` in the connect-agent share). This is a summary.

- **How an app signs in.** The app follows the MCP authorization spec: `/mcp` answers 401 with
  `resource_metadata`, and the app reads `/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-authorization-server`.
  - Then it registers (`POST /register`, public clients only) or uses a client metadata document
    URL as its `client_id`.
  - Then it opens `/authorize` with PKCE S256.
- **How the owner approves.** The Worker makes a new agent key for this connection and sends the
  owner to `drive.untrace.network/connect` with kind `mcp`.
  - The page shows the app's name, which comes from the redirect address, not from the app's own
    claim.
  - After **Allow**, Drive opens `/oauth/callback`. The Worker checks that the same browser
    started the sign-in (a `__Host-` cookie), confirms the link with Drive and gets a Drive token
    once.
  - A token with any scope but `upload` is refused. The app then gets its code, with `iss` on
    every redirect.
- **What the connection can do.** It can only save documents. `untrace_save_document` takes HTML
  or a template and makes a PDF on the Worker.
  - The Worker encrypts the PDF with a new file key (the SDK's UTE1) and seals the index entry to
    the owner's sharing key. It uploads to `/api/v1/device-files/upload` into the vault
    "Agent documents", then forgets the file key.
  - The key's box key is a throwaway whose private half is never exported. The connection cannot
    read, list or change anything in Drive, and Drive enforces that.
- **What is stored.** The Worker keeps these in KV:
  - registered clients
  - the 15-minute pending sign-in
  - 60-second codes
  - refresh tokens, by hash
  - one record per connection, holding the key's sign-in value sealed with `TOKEN_KEY`

  It stores no document, no file key and no key that can decrypt anything.
- **Where the encryption happens.** For documents saved this way, encryption runs on Untrace's
  Worker, not on the person's device. The signed-in introduction says so.

`worker/wrangler.toml` turns it on: it sets `HOSTED_OAUTH = "1"`, binds the KV namespace `OAUTH_KV`
(no id in the file: wrangler creates the namespace on the first deploy and reuses it after that) and
binds `REGISTER_LIMITER` (10 registrations a minute per IP address). The deployer adds one secret,
once, before or right after that deploy:

```bash
openssl rand 32 | basenc --base64url | tr -d = | npx wrangler@4 secret put TOKEN_KEY --config worker/wrangler.toml
```

Until `TOKEN_KEY` is set, the OAuth routes answer 404 and `/mcp` is the keyless server above.
Optionally, set `PUBLIC_ORIGIN` (staging) and `DRIVE_ORIGIN` on the Worker.

- **Turn it off:** set `HOSTED_OAUTH = "0"` in `worker/wrangler.toml` and deploy. A value changed only
  in the dashboard goes back to the file's value on the next deploy.
- **Rotating `TOKEN_KEY`** ends every connection: each app has to sign in again, and each old
  connection's key stays in the owner's Drive list until the owner revokes it.
- With the sign-in on, every `/mcp` call needs a token, including `untrace_generate_link`. Drive
  must serve kind `mcp` first; see the contract.
- The PDF fonts make the Worker bundle larger: about 1.7 MB gzipped, against 0.25 MB without them.

## Limits

- **HTML.** More than 2 MB of HTML is refused. Above about 200 KB the answer carries a
  `warning`: the link works, but some chat apps cut very long links.
- **Request body.** A body over 2.5 MB is refused with 413. A `Content-Length` over the limit is
  refused before the body is read; a body without one stops being read at the limit.
- **Rate limit.** 60 requests a minute per IP address (`CF-Connecting-IP`), in each Cloudflare
  location. Over that, the answer is 429 with a JSON-RPC error and `Retry-After: 60`.
- **Stores and logs nothing.** The HTML reaches the Worker inside the request and stays in memory
  while the link is built. The Worker has no storage binding and no secrets, never writes to the
  console, and has Workers Logs turned off. The part of the link after `#` is never sent to Drive.
- **Stateless.** `POST /mcp` answers JSON. `GET /mcp` answers 405: there is no event stream and
  no session. CORS is open, so claude.ai can call it from the browser.

## Routes

| Route | Answer |
| --- | --- |
| `POST /mcp` | MCP Streamable HTTP: `initialize`, `notifications/initialized` (202), `tools/list`, `tools/call`, `ping`. |
| `GET /mcp` | 405, `Allow: POST, OPTIONS`. |
| `OPTIONS` (any path) | 204 with the CORS headers. |
| `/.well-known/oauth-*`, `/authorize`, `/oauth/callback`, `POST /token`, `POST /register`, `POST /revoke` | The hosted sign-in, only when it is on (above). Off: 404. |
| `GET /health`, `HEAD /health` | 200 `{ "ok": true, "name": "untrace-mcp", "version": "...", "tools": [...] }`, `cache-control: no-store`. |
| anything else | 404 `{ "error": "not_found" }`. |

## Before you start

- A Cloudflare account that has the `untrace.network` zone.
- Node.js 20 or later, and this repo installed (`npm ci`, or `ci/local-install.sh`).
- Wrangler signed in to that account (`npx wrangler@4 login`), or `CLOUDFLARE_API_TOKEN` set to a
  token with **Workers Scripts: Edit** and **Workers Routes: Edit** on the account and zone.

## Deploy

Run these from the repo root.

1. Check that it bundles. This needs no sign-in:

   ```bash
   npx wrangler@4 deploy --config worker/wrangler.toml --dry-run --outdir "$(mktemp -d)"
   ```

2. Deploy:

   ```bash
   npx wrangler@4 deploy --config worker/wrangler.toml
   ```

   The Worker is named `untrace-mcp`. It has no `workers.dev` address.

3. Add the domain. In the Cloudflare dashboard, open **Workers & Pages**, select
   **untrace-mcp**, then **Settings > Domains & Routes > Add > Custom domain**. Enter
   `mcp.untrace.network` and select **Add domain**. Cloudflare creates the DNS record.

   To keep the domain in config instead, uncomment the `routes` line in `worker/wrangler.toml`
   and deploy again.

4. Check it:

   ```bash
   curl -s https://mcp.untrace.network/health
   ```

   The answer is `{"ok":true,"name":"untrace-mcp","version":"...","tools":["untrace_generate_link","untrace_setup_guide"]}`.

   ```bash
   curl -s https://mcp.untrace.network/mcp \
     -H 'content-type: application/json' \
     -H 'accept: application/json, text/event-stream' \
     -H 'mcp-protocol-version: 2025-06-18' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

   Without `TOKEN_KEY` (sign-in off), the answer lists `untrace_generate_link` and `untrace_setup_guide`.
   With the sign-in on, it answers `401` with a `WWW-Authenticate` header naming
   `/.well-known/oauth-protected-resource/mcp`, and these answer `200` with issuer
   `https://mcp.untrace.network`:

   ```bash
   curl -s https://mcp.untrace.network/.well-known/oauth-protected-resource
   curl -s https://mcp.untrace.network/.well-known/oauth-authorization-server
   ```

   `curl -si https://mcp.untrace.network/mcp` answers `405`.

## Add it to Claude

1. In Claude, open **Settings > Connectors**.
2. Select **Add custom connector**.
3. Name: `Untrace`. URL: `https://mcp.untrace.network/mcp`.
4. Leave **Advanced settings** empty.
5. Select **Add**.

On Team and Enterprise plans an owner adds the connector for the organisation first.

Try it: "Write a one-page business plan for my bakery and open it in Untrace Drive." Claude
answers with a link. Opening it shows the plan in Drive's editor.

## Change the rate limit

The limit is in two places that must match: `[[ratelimits]]` in `wrangler.toml` (`limit`, with
`period` 10 or 60 seconds) and `RATE_LIMIT_PER_MINUTE` in `src/mcp.ts`. A test checks they match.

## Test

The tests run with the rest of the package, from the repo root:

```bash
npm test -- test/worker.test.ts
```

They call the Worker's fetch handler with `Request` objects, compare every answer with the npm
package's tool for the same input, and run one session with the official MCP client.
