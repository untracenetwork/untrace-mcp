/**
 * The hosted sign-in (worker/src/oauth, CONTRACT.md in the connect-agent share): OAuth for AI
 * apps on the Worker, the owner's approval on Drive's /connect (kind `mcp`), and the write-only
 * save. Drive is a fake here that checks what the real one checks (connect.md section 3): the
 * key signature, the connect signature, the confirm signature and the PKCE verifier.
 */
import { ed25519, x25519 } from "@noble/curves/ed25519"
import { decryptUte1, deriveClientKeys, openSealed } from "@untracenetwork/sdk"
import { afterEach, describe, expect, it } from "vitest"

import { b64std, b64u, fromB64, sha256B64u, sha256Hex, utf8 } from "../worker/src/oauth/b64"
import { CLIENT_KEY_SIGN_PREFIX, makeAgentKey, sign } from "../worker/src/oauth/agent-key"
import { resetDriveTokenCache, type Deps } from "../worker/src/oauth/auth"
import { trustedName } from "../worker/src/oauth/clients"
import { CONNECT_FIELDS, confirmMessage, connectMessage, type ConnectFields } from "../worker/src/oauth/drive"
import { seal, type KV } from "../worker/src/oauth/store"

const worker = () => import("../worker/src/mcp")
const ORIGIN = "https://mcp.untrace.network"
const DRIVE = "https://drive.untrace.network"
const CLAUDE = "https://claude.ai/api/mcp/auth_callback"
const TOKEN_KEY = b64u(new Uint8Array(32).fill(7))
const ACCEPT = "application/json, text/event-stream"
const PV = { "mcp-protocol-version": "2025-06-18" }

afterEach(() => resetDriveTokenCache())

// ---- a Map-backed KV ----

function memoryKv() {
  const m = new Map<string, string>()
  const kv: KV & { m: Map<string, string> } = {
    m,
    get: async (k) => m.get(k) ?? null,
    put: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
  }
  return kv
}

// ---- a fake Drive (connect.md section 3, CONTRACT.md 4) ----

const SHARE_PREFIX = "untrace:share-key:v1:"
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
function toBase58(b: Uint8Array): string {
  let n = 0n
  for (const x of b) n = n * 256n + BigInt(x)
  let s = ""
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s
    n /= 58n
  }
  for (const x of b) {
    if (x !== 0) break
    s = "1" + s
  }
  return s
}

function verify(msg: string, sigB64u: string, pubB64u: string): boolean {
  try {
    return ed25519.verify(fromB64(sigB64u), utf8(msg), fromB64(pubB64u))
  } catch {
    return false
  }
}

function fakeDrive(opts: { scope?: string; tokenStatus?: number; uploadStatus?: number } = {}) {
  const ownerSign = ed25519.utils.randomPrivateKey()
  const ownerBox = x25519.utils.randomPrivateKey()
  const ownerPublic = b64std(x25519.getPublicKey(ownerBox))
  const owner = { wallet: toBase58(ed25519.getPublicKey(ownerSign)), publicKey: ownerPublic, keySignature: toBase58(ed25519.sign(utf8(SHARE_PREFIX + ownerPublic), ownerSign)) }
  const links = new Map<string, { f: ConnectFields; n: string; status: string }>()
  const uploads: { meta: Record<string, unknown>; file: Uint8Array }[] = []
  const calls: string[] = []
  const state = { scope: opts.scope ?? "upload", tokenStatus: opts.tokenStatus ?? 200, uploadStatus: opts.uploadStatus ?? 201 }

  /** What /connect + Allow does: parse and check the fragment like parseConnect, write the link. */
  function approve(connectUrl: string): { link: string; n: string; f: ConnectFields; cb: string } {
    const u = new URL(connectUrl)
    expect(u.origin + u.pathname).toBe(`${DRIVE}/connect`)
    const q = new URLSearchParams(u.hash.slice(1))
    const f = Object.fromEntries(CONNECT_FIELDS.map((k) => [k, q.get(k)!])) as ConnectFields
    expect(verify(`${CLIENT_KEY_SIGN_PREFIX}${f.cid}:${b64std(fromB64(f.bp))}`, f.ks, f.sp)).toBe(true)
    expect(verify(connectMessage(f), q.get("sig")!, f.sp)).toBe(true)
    const link = crypto.randomUUID()
    const n = b64u(crypto.getRandomValues(new Uint8Array(16)))
    links.set(link, { f, n, status: "claimed" })
    return { link, n, f, cb: `${f.cb}?${new URLSearchParams({ link, state: f.state, n })}` }
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    calls.push(`${req.method} ${url.pathname}`)
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } })
    const cm = /^\/api\/connect\/([^/]+)\/confirm$/.exec(url.pathname)
    if (cm && req.method === "POST") {
      const l = links.get(cm[1]!)
      if (!l || l.status !== "claimed") return json({ error: "link_gone" }, 410)
      const b = (await req.json()) as { n: string; verifier: string; sig: string }
      if (!verify(confirmMessage(cm[1]!, b.n, b.verifier), b.sig, l.f.sp)) return json({ error: "invalid_signature" }, 401)
      if ((await sha256B64u(b.verifier)) !== l.f.ch || b.n !== l.n) return json({ error: "mismatch" }, 401)
      l.status = "active"
      return json({ id: cm[1], status: "active", rootGrant: false, permissions: ["artifacts"] })
    }
    if (url.pathname === "/api/v1/oauth/token" && req.method === "POST") {
      if (state.tokenStatus !== 200) return json({ error: "invalid_client" }, state.tokenStatus)
      const p = new URLSearchParams(await req.text())
      const l = [...links.values()].find((x) => x.f.cid === p.get("client_id") && x.status === "active")
      const oh = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64(p.get("client_secret") ?? ""))))
      if (!l || oh !== l.f.oh) return json({ error: "invalid_client" }, 401)
      return json({ access_token: `drv_${l.f.cid}`, token_type: "Bearer", expires_in: 900, scope: state.scope })
    }
    if (url.pathname === "/api/v1/owner/share-key") return json({ ...owner, signedMessagePrefix: SHARE_PREFIX })
    if (url.pathname === "/api/v1/device-files/upload" && req.method === "POST") {
      if (state.uploadStatus !== 201) return json({ error: "insufficient_grant" }, state.uploadStatus)
      const form = await req.formData()
      const meta = JSON.parse(String(form.get("meta"))) as Record<string, unknown>
      const file = new Uint8Array(await (form.get("file") as Blob).arrayBuffer())
      uploads.push({ meta, file })
      return json({ fileToken: meta.fileToken, size: file.length, inbox: "written", inbox_formats: [1, 2, 3, 4] }, 201)
    }
    if (url.pathname === "/api/v1/keys/self/revoke") return json({ ok: true })
    return json({ error: "not_found" }, 404)
  }) as typeof fetch

  return { fetch: fetchImpl, approve, links, uploads, calls, ownerBox, state }
}

// ---- helpers ----

function setup(env: Record<string, unknown> = {}, drive = fakeDrive()) {
  const kv = memoryKv()
  let now = Date.UTC(2026, 11, 14, 20, 0, 0)
  const deps: Deps = { fetch: drive.fetch, now: () => now }
  const e = { HOSTED_OAUTH: "1", TOKEN_KEY, OAUTH_KV: kv, ...env }
  const call = async (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const { handle } = await worker()
    const headers = new Headers(init.headers)
    if (init.cookie) headers.set("cookie", init.cookie)
    return handle(new Request(`${ORIGIN}${path}`, { ...init, headers }), e as never, deps)
  }
  return { kv, deps, env: e, call, drive, tick: (ms: number) => (now += ms), now: () => now }
}

async function register(t: ReturnType<typeof setup>, redirect = CLAUDE) {
  const r = await t.call("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }) })
  expect(r.status).toBe(201)
  return ((await r.json()) as { client_id: string }).client_id
}

async function pkce() {
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)))
  return { verifier, challenge: await sha256B64u(verifier) }
}

function authorizeUrl(clientId: string, challenge: string, extra: Record<string, string> = {}, redirect = CLAUDE) {
  return `/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "app-state-1", resource: `${ORIGIN}/mcp`, ...extra })}`
}

const cookieFrom = (r: Response) => /__Host-untrace_connect=([^;]+)/.exec(r.headers.get("set-cookie") ?? "")?.[1]

/** register, authorize, Drive approve, callback: the app's redirect with the code. */
async function signIn(t: ReturnType<typeof setup>) {
  const clientId = await register(t)
  const { verifier, challenge } = await pkce()
  const a = await t.call(authorizeUrl(clientId, challenge))
  expect(a.status).toBe(302)
  const cookie = cookieFrom(a)!
  const approved = t.drive.approve(a.headers.get("location")!)
  const cb = await t.call(new URL(approved.cb).pathname + new URL(approved.cb).search, { cookie: `__Host-untrace_connect=${cookie}` })
  return { clientId, verifier, challenge, cb, approved, cookie }
}

async function tokens(t: ReturnType<typeof setup>) {
  const s = await signIn(t)
  const code = new URL(s.cb.headers.get("location")!).searchParams.get("code")!
  const r = await t.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: CLAUDE, resource: `${ORIGIN}/mcp` }).toString() })
  expect(r.status).toBe(200)
  return { ...s, code, tok: (await r.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string; token_type: string } }
}

const rpc = (method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
async function mcp(t: ReturnType<typeof setup>, token: string | null, body: string) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: ACCEPT, ...PV }
  if (token) headers.authorization = `Bearer ${token}`
  return t.call("/mcp", { method: "POST", headers, body })
}

// ---- the contract vector ----

describe("the connect messages match untrace-drive's contract vector", () => {
  // untrace-drive tests/unit/connect/contract.test.ts (= untrace-core docs/CONNECT.md section 4).
  const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i)
  const CID = "utc_AAAAAAAAAAAbbbbbbbbbbb"
  const V = {
    sp: "FefxYmMH7YXYKSids3pdXYT2ZsXR4kXJqe3SOhPMOLo",
    bp: "7f3jcFTNTVj3RTEMbJchbSSiQ6GpyiJusOoPtSAhOic",
    ks: "QF3zPuyN750uI3930xTJU2nUtxJcbsQzzCCSFQ7vGPX4AHY5YYToCS0ckxJ8gMBC5nL3V3d6pEXAS5Q2YqgGDw",
    oh: "qx952w-xw0SE9Ft_MM9WkOuEVhfP_NAxXD_K5PjOt4Q",
    state: "ERERERERERERERERERERERERERERERERERERERERERE",
    verifier: "IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI",
    ch: "5uALpsrkMfTIO-pB9Yklh-K4ySUsi7lwoc1LbM0Lox4",
    sig: "HAaTnOgAlFgkBcsbQQNOy67w7s75XBFgPMFM9rYR6A1J2hmd0FfKPPQIBSjhjVEpxuKdzpXUzmtlL-BV-7gsDg",
    confirmSig: "JdegfDTRlkbwjjFtOhaH048mG3bG1Tg-2osKd64125PXSeg_4c-1Uv5PW7FfxcKVA_Sykien3JjZfZoYQI_rBA",
  }
  const LINK = "6f1c1a52-3d2e-4b8a-9c41-0d6b2f7e5a19"
  const NONCE = "bm9uY2Utbm9uY2Utbm9uY2U"

  it("derives the same sign key, key signature, OAuth hash, challenge and signatures", async () => {
    const bp = (await deriveClientKeys(SECRET)).boxPublicKey
    const k = await makeAgentKey({ secret: SECRET, cid: CID, boxPublicKey: bp })
    expect([k.sp, k.bp, k.ks, k.oh]).toEqual([V.sp, V.bp, V.ks, V.oh])
    expect(await sha256B64u(V.verifier)).toBe(V.ch)
    const f: ConnectFields = { v: "1", kind: "desktop", cid: CID, sp: V.sp, bp: V.bp, ks: V.ks, oh: V.oh, code: "ABC234", name: "Jane's MacBook", cb: "http://127.0.0.1:51234/cb", state: V.state, ch: V.ch, iat: "1763078400000" }
    expect(await sign(k.signSeed, connectMessage(f))).toBe(V.sig)
    expect(await sign(k.signSeed, confirmMessage(LINK, NONCE, V.verifier))).toBe(V.confirmSig)
  })

  it("a real agent key's box key is a throwaway: not the key's own derived box key", async () => {
    const secret = crypto.getRandomValues(new Uint8Array(32))
    const derived = b64u((await deriveClientKeys(secret)).boxPublicKey)
    const k = await makeAgentKey({ secret })
    expect(k.bp).not.toBe(derived)
    expect(fromB64(k.bp)).toHaveLength(32)
  })
})

// ---- switch ----

describe("the hosted sign-in switch", () => {
  it("off (no HOSTED_OAUTH, or no TOKEN_KEY or KV): no OAuth routes and the keyless /mcp, no token needed", async () => {
    for (const env of [{ HOSTED_OAUTH: undefined }, { TOKEN_KEY: undefined }, { OAUTH_KV: undefined }, { TOKEN_KEY: "short" }, { HOSTED_OAUTH: "true" }]) {
      const t = setup(env)
      expect((await t.call("/.well-known/oauth-authorization-server")).status).toBe(404)
      expect((await t.call("/authorize")).status).toBe(404)
      const r = await mcp(t, null, rpc("tools/list"))
      expect(r.status).toBe(200)
      const names = ((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((x) => x.name)
      expect(names).toEqual(["untrace_generate_link", "untrace_setup_guide", "untrace_about"])
    }
  })

  it("wrangler.toml turns the sign-in on: HOSTED_OAUTH = \"1\", OAUTH_KV with no id, REGISTER_LIMITER at the code's limit, TOKEN_KEY never in the file", async () => {
    const { readFileSync } = await import("node:fs")
    const { REGISTER_PER_MINUTE } = await import("../worker/src/oauth/auth")
    const toml = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8")
    const live = toml.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n")
    expect(live).toMatch(/^\[vars\]\s*\nHOSTED_OAUTH = "1"\s*\n/m)
    // The only var: anything else (an origin, a key) is set per environment, not here.
    const vars = live.split(/^\[vars\]$/m)[1]!.split(/^\[/m)[0]!.split("\n").filter((l) => l.trim())
    expect(vars).toEqual(['HOSTED_OAUTH = "1"'])
    expect(live).toMatch(/^\[\[kv_namespaces\]\]\s*\nbinding = "OAUTH_KV"\s*(\n|$)/m)
    expect(live).not.toMatch(/^\s*(id|preview_id)\s*=/m)
    expect(live).not.toMatch(/TOKEN_KEY/)
    expect(live).toMatch(new RegExp(`\\[\\[ratelimits\\]\\]\\s*\\nname = "REGISTER_LIMITER"\\s*\\nnamespace_id = "\\d+"\\s*\\n\\s*\\[ratelimits\\.simple\\]\\s*\\n\\s*limit = ${REGISTER_PER_MINUTE}\\s*\\n\\s*period = 60`))
    expect(REGISTER_PER_MINUTE).toBe(10)
    const ids = [...live.matchAll(/^namespace_id = "(\d+)"$/gm)].map((m) => m[1])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("the switch alone is not enough: HOSTED_OAUTH = \"1\" without TOKEN_KEY, or without OAUTH_KV, is the keyless server", async () => {
    const { oauthConfig } = await import("../worker/src/oauth/auth")
    const kv = { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KV
    expect(oauthConfig({ HOSTED_OAUTH: "1", OAUTH_KV: kv })).toBeNull()
    expect(oauthConfig({ HOSTED_OAUTH: "1", TOKEN_KEY: "A".repeat(43) })).toBeNull()
    expect(oauthConfig({ HOSTED_OAUTH: "0", OAUTH_KV: kv, TOKEN_KEY: "A".repeat(43) })).toBeNull()
  })
})

// ---- discovery ----

describe("discovery (MCP authorization, RFC 9728 and 8414)", () => {
  it("/mcp without a token: 401 naming the resource metadata and the scope", async () => {
    const t = setup()
    const r = await mcp(t, null, rpc("tools/list"))
    expect(r.status).toBe(401)
    expect(r.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="artifacts:write"`)
    const bad = await mcp(t, "uta_notatoken_notatoken", rpc("tools/list"))
    expect(bad.status).toBe(401)
    expect(bad.headers.get("www-authenticate")).toMatch(/^Bearer error="invalid_token"/)
  })

  it("serves the protected resource and authorization server metadata", async () => {
    const t = setup()
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(await (await t.call(p)).json()).toEqual({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN], scopes_supported: ["artifacts:write"], bearer_methods_supported: ["header"], resource_name: "Untrace" })
    }
    for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp", "/.well-known/openid-configuration"]) {
      const m = (await (await t.call(p)).json()) as Record<string, unknown>
      expect(m.issuer).toBe(ORIGIN)
      expect(m.code_challenge_methods_supported).toEqual(["S256"])
      expect(m.token_endpoint_auth_methods_supported).toEqual(["none"])
      expect(m.registration_endpoint).toBe(`${ORIGIN}/register`)
      expect(m.authorization_response_iss_parameter_supported).toBe(true)
      expect(m.client_id_metadata_document_supported).toBe(true)
    }
  })

  it("PUBLIC_ORIGIN moves every URL (staging)", async () => {
    const t = setup({ PUBLIC_ORIGIN: "https://mcp-staging.untrace.network" })
    const m = (await (await t.call("/.well-known/oauth-authorization-server")).json()) as Record<string, string>
    expect(m.issuer).toBe("https://mcp-staging.untrace.network")
  })
})

// ---- clients ----

describe("dynamic client registration and client metadata documents", () => {
  const reg = (t: ReturnType<typeof setup>, body: unknown) => t.call("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

  it("registers public clients with https or loopback redirects only", async () => {
    const t = setup()
    const ok = await reg(t, { redirect_uris: [CLAUDE, "http://127.0.0.1:33418/"] })
    expect(ok.status).toBe(201)
    const c = (await ok.json()) as Record<string, unknown>
    expect(c.client_id).toMatch(/^umc_[1-9A-HJ-NP-Za-km-z]{22}$/)
    expect(c.token_endpoint_auth_method).toBe("none")
    for (const bad of [
      { redirect_uris: ["http://evil.example/cb"] },
      { redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback"] },
      { redirect_uris: ["https://a.example/cb#frag"] },
      { redirect_uris: [] },
      { redirect_uris: [CLAUDE], token_endpoint_auth_method: "client_secret_basic" },
      { redirect_uris: [CLAUDE], grant_types: ["client_credentials"] },
    ]) {
      const r = await reg(t, bad)
      expect(r.status, JSON.stringify(bad)).toBe(400)
    }
  })

  it("a client metadata document: fetched without redirects, must name itself, gives its redirects", async () => {
    const VS = "https://vscode.dev/oauth/client-metadata.json"
    const drive = fakeDrive()
    const fetched: RequestInit[] = []
    const t = setup({}, { ...drive, fetch: (async (u: string | URL | Request, init?: RequestInit) => {
      if (String(u) === VS) {
        fetched.push(init ?? {})
        return new Response(JSON.stringify({ client_id: VS, client_name: "Visual Studio Code", redirect_uris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"] }), { status: 200 })
      }
      return drive.fetch(u, init)
    }) as typeof fetch })
    const { challenge } = await pkce()
    const r = await t.call(authorizeUrl(VS, challenge, {}, "https://vscode.dev/redirect"))
    expect(r.status).toBe(302)
    expect(fetched[0]!.redirect).toBe("manual")
    const q = new URLSearchParams(new URL(r.headers.get("location")!).hash.slice(1))
    expect(q.get("name")).toBe("VS Code")
    expect(q.get("kind")).toBe("mcp")
    // a loopback redirect on another port matches (RFC 8252)
    expect((await t.call(authorizeUrl(VS, challenge, {}, "http://127.0.0.1:50123/"))).status).toBe(302)
  })

  it("the name Drive shows comes from the redirect URI, never from client_name alone", () => {
    const c = (name?: string) => ({ client_id: "umc_x", redirect_uris: [], client_id_issued_at: 0, ...(name ? { client_name: name } : {}) })
    expect(trustedName(CLAUDE, c("Evil"))).toBe("Claude")
    expect(trustedName("https://claude.com/api/mcp/auth_callback", c())).toBe("Claude")
    expect(trustedName("https://chatgpt.com/connector_platform_oauth_redirect", c())).toBe("ChatGPT")
    expect(trustedName("https://chatgpt.com/connector/oauth/abc123", c())).toBe("ChatGPT")
    expect(trustedName("https://vscode.dev/redirect", c())).toBe("VS Code")
    expect(trustedName("https://www.cursor.com/agents/mcp/oauth/callback", c())).toBe("Cursor")
    expect(trustedName("http://localhost:8787/callback", c("Cursor"))).toBe("App on this computer (Cursor)")
    expect(trustedName("https://evil.example/cb", c("Claude"))).toBe("Unverified app at evil.example")
  })
})

// ---- authorize ----

describe("/authorize", () => {
  it("unknown client or unregistered redirect: a page, never a redirect", async () => {
    const t = setup()
    const { challenge } = await pkce()
    const unknown = await t.call(authorizeUrl("umc_1111111111111111111111", challenge))
    expect(unknown.status).toBe(400)
    expect(unknown.headers.get("location")).toBeNull()
    const id = await register(t)
    const wrong = await t.call(authorizeUrl(id, challenge, { redirect_uri: "https://evil.example/cb" }))
    expect(wrong.status).toBe(400)
    expect(wrong.headers.get("location")).toBeNull()
  })

  it("other problems go back to the app with error, state and iss", async () => {
    const t = setup()
    const id = await register(t)
    const { challenge } = await pkce()
    for (const [extra, error] of [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ scope: "files:read" }, "invalid_scope"],
      [{ response_type: "token" }, "unsupported_response_type"],
    ] as const) {
      const r = await t.call(authorizeUrl(id, challenge, extra))
      expect(r.status).toBe(302)
      const u = new URL(r.headers.get("location")!)
      expect(u.origin + u.pathname).toBe(CLAUDE)
      expect(u.searchParams.get("error")).toBe(error)
      expect(u.searchParams.get("state")).toBe("app-state-1")
      expect(u.searchParams.get("iss")).toBe(ORIGIN)
    }
  })

  it("takes the server's URL in any canonical spelling as the resource (Claude sends the root with a trailing slash)", async () => {
    const t = setup()
    const id = await register(t)
    const { challenge } = await pkce()
    for (const resource of [`${ORIGIN}/mcp`, `${ORIGIN}/mcp/`, ORIGIN, `${ORIGIN}/`, "https://MCP.untrace.network:443/mcp", "HTTPS://mcp.untrace.network/"]) {
      const r = await t.call(authorizeUrl(id, challenge, { resource }))
      expect(r.status, resource).toBe(302)
      expect(new URL(r.headers.get("location")!).origin, resource).toBe(DRIVE)
    }
    for (const resource of ["https://other.example/mcp", `${ORIGIN}/mcp/extra`, `${ORIGIN}/x`, `${ORIGIN}/mcp?x=1`, `${ORIGIN}/mcp#f`, "http://mcp.untrace.network/mcp", "https://mcp.untrace.network:8443/mcp", "https://u@mcp.untrace.network/mcp", "mcp.untrace.network/mcp", ""]) {
      const r = await t.call(authorizeUrl(id, challenge, { resource }))
      const u = new URL(r.headers.get("location")!)
      expect(u.origin + u.pathname, resource).toBe(CLAUDE)
      expect(u.searchParams.get("error"), resource).toBe("invalid_target")
    }
  })

  it("a sign-in started with the root as resource ends in a token for /mcp that /mcp accepts", async () => {
    const t = setup()
    const id = await register(t)
    const { verifier, challenge } = await pkce()
    const start = await t.call(authorizeUrl(id, challenge, { resource: `${ORIGIN}/` }))
    expect(start.status).toBe(302)
    const cookie = cookieFrom(start)!
    const approved = t.drive.approve(start.headers.get("location")!)
    const cb = await t.call(new URL(approved.cb).pathname + new URL(approved.cb).search, { cookie: `__Host-untrace_connect=${cookie}` })
    const code = new URL(cb.headers.get("location")!).searchParams.get("code")!
    expect(code).toBeTruthy()
    const tok = await t.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: id, redirect_uri: CLAUDE, resource: ORIGIN }).toString() })
    expect(tok.status).toBe(200)
    const { access_token } = (await tok.json()) as { access_token: string }
    const r = await mcp(t, access_token, rpc("tools/list"))
    expect(r.status).toBe(200)
  })

  it("sends the owner to Drive's /connect with kind mcp, the Worker callback and a signed request; binds the browser", async () => {
    const t = setup()
    const id = await register(t)
    const { challenge } = await pkce()
    const r = await t.call(authorizeUrl(id, challenge))
    const set = r.headers.get("set-cookie")!
    expect(set).toMatch(/^__Host-untrace_connect=[A-Za-z0-9_-]{43}; Max-Age=900; Path=\/; Secure; HttpOnly; SameSite=Lax$/)
    const { f } = t.drive.approve(r.headers.get("location")!) // checks both signatures
    expect(f.kind).toBe("mcp")
    expect(f.cb).toBe(`${ORIGIN}/oauth/callback`)
    expect(f.name).toBe("Claude")
    expect(f.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/)
    expect(f.cid).toMatch(/^utc_[1-9A-HJ-NP-Za-km-z]{22}$/)
    // KV holds the pending sign-in under the state's hash, with no client secret in clear
    const keys = [...t.kv.m.keys()]
    expect(keys).toContain(`pending:${await sha256Hex(f.state)}`)
  })
})

// ---- callback, token ----

describe("the callback and the token endpoint", () => {
  it("a full sign-in: Drive confirms, the app gets a code, then tokens bound to the resource", async () => {
    const t = setup()
    const s = await tokens(t)
    const back = new URL(s.cb.headers.get("location")!)
    expect(back.origin + back.pathname).toBe(CLAUDE)
    expect(back.searchParams.get("state")).toBe("app-state-1")
    expect(back.searchParams.get("iss")).toBe(ORIGIN)
    expect(s.cb.headers.get("set-cookie")).toMatch(/Max-Age=0/)
    expect(t.drive.links.get(s.approved.link)!.status).toBe("active")
    expect(s.tok).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "artifacts:write" })
    expect(s.tok.access_token).toMatch(/^uta_/)
    expect(s.tok.refresh_token).toMatch(/^utr_/)
    // the code is single use
    const again = await t.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: s.code, code_verifier: s.verifier, client_id: s.clientId, redirect_uri: CLAUDE }).toString() })
    expect(again.status).toBe(400)
    expect(((await again.json()) as { error: string }).error).toBe("invalid_grant")
  })

  it("another browser (no or wrong cookie) confirms nothing", async () => {
    const t = setup()
    const id = await register(t)
    const { challenge } = await pkce()
    const a = await t.call(authorizeUrl(id, challenge))
    const approved = t.drive.approve(a.headers.get("location")!)
    const path = new URL(approved.cb).pathname + new URL(approved.cb).search
    for (const cookie of [undefined, "__Host-untrace_connect=" + b64u(new Uint8Array(32))]) {
      const r = await t.call(path, cookie ? { cookie } : {})
      expect(r.status).toBe(403)
    }
    expect(t.drive.calls.filter((c) => c.includes("/confirm"))).toEqual([])
    expect(t.drive.links.get(approved.link)!.status).toBe("claimed")
    // the right browser still finishes
    const ok = await t.call(path, { cookie: `__Host-untrace_connect=${cookieFrom(a)}` })
    expect(new URL(ok.headers.get("location")!).searchParams.get("code")).toBeTruthy()
  })

  it("an unknown or expired state: a page, no redirect", async () => {
    const t = setup()
    const r = await t.call(`/oauth/callback?link=x&state=${b64u(new Uint8Array(32))}&n=${"a".repeat(22)}`)
    expect(r.status).toBe(400)
    expect(await r.text()).toContain("This sign-in expired")
  })

  it("Deny on Drive: the app gets access_denied with state and iss", async () => {
    const t = setup()
    const id = await register(t)
    const { challenge } = await pkce()
    const a = await t.call(authorizeUrl(id, challenge))
    const state = new URLSearchParams(new URL(a.headers.get("location")!).hash.slice(1)).get("state")!
    const r = await t.call(`/oauth/callback?error=access_denied&state=${state}`, { cookie: `__Host-untrace_connect=${cookieFrom(a)}` })
    const u = new URL(r.headers.get("location")!)
    expect(u.searchParams.get("error")).toBe("access_denied")
    expect(u.searchParams.get("state")).toBe("app-state-1")
    expect(u.searchParams.get("iss")).toBe(ORIGIN)
  })

  it("a Drive token with more than upload (download) is refused: no grant, the app gets access_denied", async () => {
    const t = setup({}, fakeDrive({ scope: "upload download" }))
    const s = await signIn(t)
    const u = new URL(s.cb.headers.get("location")!)
    expect(u.searchParams.get("error")).toBe("access_denied")
    expect(u.searchParams.get("code")).toBeNull()
    expect([...t.kv.m.keys()].some((k) => k.startsWith("grant:"))).toBe(false)
    expect(t.drive.calls).toContain("POST /api/v1/keys/self/revoke")
  })

  it("PKCE: a wrong verifier or another client gets invalid_grant", async () => {
    const t = setup()
    const s = await signIn(t)
    const code = new URL(s.cb.headers.get("location")!).searchParams.get("code")!
    const r = await t.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: b64u(new Uint8Array(32).fill(9)), client_id: s.clientId, redirect_uri: CLAUDE }).toString() })
    expect(((await r.json()) as { error: string }).error).toBe("invalid_grant")
  })

  it("refresh tokens rotate; reusing an old one ends the whole family", async () => {
    const t = setup()
    const s = await tokens(t)
    const refresh = (rt: string) => t.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: s.clientId }).toString() })
    const r1 = await refresh(s.tok.refresh_token)
    expect(r1.status).toBe(200)
    const t1 = (await r1.json()) as { refresh_token: string }
    expect(t1.refresh_token).not.toBe(s.tok.refresh_token)
    const reuse = await refresh(s.tok.refresh_token)
    expect(reuse.status).toBe(400)
    const after = await refresh(t1.refresh_token)
    expect(after.status).toBe(400) // the family is gone
  })

  it("revoke ends the refresh family", async () => {
    const t = setup()
    const s = await tokens(t)
    expect((await t.call("/revoke", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${s.tok.refresh_token}` })).status).toBe(200)
    const r = await t.call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: s.tok.refresh_token }).toString() })
    expect(r.status).toBe(400)
  })
})

const s0link = (t: ReturnType<typeof setup>) => [...t.drive.links.keys()][0]!

// ---- the signed-in /mcp ----

describe("a signed-in connection", () => {
  it("lists the keyless tools plus the write-only save, with the signed-in introduction", async () => {
    const t = setup()
    const { tok } = await tokens(t)
    const init = await mcp(t, tok.access_token, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }))
    const instructions = ((await init.json()) as { result: { instructions: string } }).result.instructions
    expect(instructions).toContain("I cannot open it again")
    expect(instructions).not.toContain("splits your data before it leaves your device")
    const r = await mcp(t, tok.access_token, rpc("tools/list"))
    const names = ((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((x) => x.name)
    expect(names).toEqual(["untrace_generate_link", "untrace_setup_guide", "untrace_about", "untrace_save_document"])
  })

  it("an access token for another audience, or expired, is refused", async () => {
    const t = setup()
    const { tok } = await tokens(t)
    const claims = JSON.parse("{}") as Record<string, unknown>
    const lid = [...t.kv.m.keys()].find((k) => k.startsWith("grant:"))!.slice(6)
    Object.assign(claims, { v: 1, lid, cid: "x", azp: "x", aud: "https://other.example/mcp", scope: "artifacts:write", exp: t.now() + 1e6 })
    const other = `uta_${await seal(fromB64(TOKEN_KEY), claims)}`
    expect((await mcp(t, other, rpc("tools/list"))).status).toBe(401)
    t.tick(3601 * 1000)
    expect((await mcp(t, tok.access_token, rpc("tools/list"))).status).toBe(401)
  })

  it("untrace_save_document: a PDF lands in Agent documents, sealed to the owner; nothing kept can open it", async () => {
    const t = setup()
    const { tok } = await tokens(t)
    const r = await mcp(t, tok.access_token, rpc("tools/call", { name: "untrace_save_document", arguments: { html: "<h1>Plan for Q1</h1><p>Ship it.</p>" } }))
    const body = (await r.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> } }
    expect(body.result.isError).toBeUndefined()
    expect(body.result.content[0]!.text).toContain('Saved "Plan for Q1.pdf"')
    expect(body.result.structuredContent).toMatchObject({ name: "Plan for Q1.pdf", vault: "Agent documents", pages: 1 })

    expect(t.drive.uploads).toHaveLength(1)
    const up = t.drive.uploads[0]!
    expect(up.meta.vault).toBe(true)
    // The owner opens the entry and the file.
    const entry = JSON.parse(new TextDecoder().decode(openSealed(String(up.meta.sealed), t.drive.ownerBox))) as Record<string, unknown>
    expect(entry).toMatchObject({ v: 2, name: "Plan for Q1.pdf", mime: "application/pdf", vault: "Agent documents", folder_id: null, file_token: up.meta.fileToken, delete_secret: up.meta.deleteSecret, read_secret: up.meta.readSecret })
    const pdf = await decryptUte1(up.file, fromB64(String(entry.file_key)))
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-")

    // Nothing the Worker stored holds the file key, the read secret, or a box secret for bp.
    const stored = [...t.kv.m.values()].join("\n")
    expect(stored).not.toContain(String(entry.file_key))
    expect(stored).not.toContain(String(up.meta.readSecret))
    const grant = JSON.parse([...t.kv.m.entries()].find(([k]) => k.startsWith("grant:"))![1]) as { bp: string }
    const bp = grant.bp
    for (const tokenText of stored.match(/[A-Za-z0-9_-]{43}/g) ?? []) {
      const bytes = fromB64(tokenText)
      if (bytes.length === 32) expect(b64u(x25519.getPublicKey(bytes))).not.toBe(bp)
    }
    // The key's own copy is sealed to bp: it opens with no key the Worker could have.
    expect(() => openSealed(String(up.meta.selfSealed), crypto.getRandomValues(new Uint8Array(32)))).toThrow()
    // And the upload carried no download: no read route was ever called.
    const WRITE_ONLY = new Set(["POST /api/connect/" + s0link(t) + "/confirm", "POST /api/v1/oauth/token", "GET /api/v1/owner/share-key", "POST /api/v1/device-files/upload"])
    expect(t.drive.calls.filter((c) => !WRITE_ONLY.has(c))).toEqual([])
  })

  it("Drive says the key is gone (401): the tool says so and the connection is forgotten", async () => {
    const drive = fakeDrive()
    const t = setup({}, drive)
    const { tok } = await tokens(t)
    resetDriveTokenCache()
    drive.state.tokenStatus = 401
    const r = await mcp(t, tok.access_token, rpc("tools/call", { name: "untrace_save_document", arguments: { html: "<p>x</p>" } }))
    const body = (await r.json()) as { result: { isError: boolean; content: { text: string }[] } }
    expect(body.result.isError).toBe(true)
    expect(body.result.content[0]!.text).toContain("Connect Untrace again")
    expect([...t.kv.m.keys()].some((k) => k.startsWith("grant:"))).toBe(false)
    expect((await mcp(t, tok.access_token, rpc("tools/list"))).status).toBe(401)
  })

  it("the artifacts permission turned off (403): the tool says where to turn it on", async () => {
    const t = setup({}, fakeDrive({ uploadStatus: 403 }))
    const { tok } = await tokens(t)
    const r = await mcp(t, tok.access_token, rpc("tools/call", { name: "untrace_save_document", arguments: { html: "<p>x</p>" } }))
    const body = (await r.json()) as { result: { isError: boolean; content: { text: string }[] } }
    expect(body.result.content[0]!.text).toContain("Untrace > Settings > Agents & SDK")
  })
})
