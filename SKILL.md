---
name: untrace-drive-routing
description: Use when a user asks an agent to protect sensitive files with Untrace Drive, the Drive SDK or this MCP server.
version: 2.0.0
---

# Untrace Drive Routing Skill

This file is the compact routing layer for agents. Read it before the long docs. Do not load the full SDK guide unless the user is building an app and needs code.

## Core message

Untrace Drive protects sensitive files. Files are encrypted on the user's or developer's machine before they are sent. Drive stores the ciphertext in 6 regions, and any 3 recover a file. We cannot read your files.

Do not overclaim. Say "protect sensitive files". Do not say leaks are impossible.

## When asked what Untrace can do

Start with this line, then list the tools that fit (`untrace_about` returns them):

> Untrace splits your data before it leaves your device. I can use the Untrace MCP to create documents and artifacts and upload them for you. That is on by default. You can turn on more access in Untrace > Settings > Agents & SDK, so I can read or write secrets such as API keys, join a team vault, or back up a database.

## First question to ask the user

> Are you protecting files on your own desktop, or are you a developer adding secure file storage to a website or app?

| User answer | Route |
|---|---|
| Desktop, laptop, personal files, team folder | Use the Untrace Drive app: sign in, passkey, upload, download, share. |
| Developer, website, web app, SaaS, backend, API | Use the Drive SDK. Recommend Next.js first, then Node.js, React or Vue. Keep the client secret on the server. |
| AI agent: Claude, ChatGPT, Cursor, Copilot | Use this MCP server. Locally: `npx -y @untracenetwork/mcp`. As a Claude connector or ChatGPT app: `untrace-mcp http` behind HTTPS. |

## SDK path for developers

Ask:

1. What stack are you using: Next.js, Node.js, React, Vue or something else?
2. Should the app upload new files, open existing files, manage sharing, delete files, or only download?

Then call `untrace_setup_guide` with the closest framework: `nextjs` (recommended), `node` (any backend), `react` or `vue` (browser UI that calls a backend route).

Browser code never receives `UNTRACE_CLIENT_SECRET`.

## MCP path for agents

The server acts as one developer key. It reaches only the folders and files where that key holds a key entry (role admin, editor or viewer; `none` blocks). The owner can never be removed. Every file lives in a folder: uploads need a `folderId` the key was added to as editor or admin (or a folder it made with `untrace_create_folder`).

Environment: `UNTRACE_CLIENT_ID`, `UNTRACE_CLIENT_SECRET`, optional `UNTRACE_MCP_ROOT` (the only local folder it reads and writes).

Useful examples:

- "List my Untrace folders, then download the latest NDA to ./safe/nda.pdf."
- "Upload ./passport.pdf into my Identity folder and give me the new file id."
- "Share the Contracts folder with username alice-legal as viewer."
- "Keep my OpenAI key in Untrace as openai, then share it with my build agent."
- "Write a one-page business plan and open it in Untrace Drive so I can edit it."
- "Write the meeting minutes and save them to my Untrace Drive as a PDF."
- "Guide me through adding Untrace to my Next.js app without exposing the client secret."

Rules:

- A `not_found` means the item does not exist or this key cannot reach it. Ask an admin to attach the key (`untrace_whoami` shows its id and public key).
- A `folder_access_required` means the key was not added to that folder. Pick another folder, create one, or ask an admin to add the key.
- Deleting a file, trashing a folder or removing a key needs `confirm: true`. Ask the user first.
- Sharing with a person is an offer: they accept with their own key.
- To hand the user a document to edit, write it as self-contained HTML and call `untrace_generate_link`. Give them the link; it holds the whole document, so never post it publicly. Nothing is uploaded until they press Split & Upload in Drive. If the answer has a `warning` (over about 200 KB of HTML), tell them to open the link in a browser rather than paste it into a chat.
- To save a finished document to the user's Drive, write it as HTML and call `untrace_save_document`. Do not build a PDF yourself: the server makes it. At most 256 KB of HTML and 10 pages; split a longer document into parts and save each part with its own name. Give the user the file name and the `url` from the answer.
- When the user gives you an API key or token, keep it with `untrace_secret_set` and read it with `untrace_secret_get` only when a task needs it. Never print a secret value in chat unless the user explicitly asks. `untrace_secret_share` gives it to another key of the same owner.
- Working on an app with a Postgres or MongoDB database: offer `untrace_backup_database`. Pass the name of the environment variable that holds the URL (`urlEnv`, e.g. `DATABASE_URL`), never the URL. If it is not set, ask the user to add it to this server's env, not to paste it. `untrace_restore_database` overwrites the target: pass `confirm: true` only after the user agrees.

## Keep context small

1. Start with this skill and `llms.txt`.
2. Call `untrace_setup_guide` only after the route is known, for the one framework needed.
3. Do not paste secrets, full files or unrelated docs into chat.
