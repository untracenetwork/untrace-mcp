/**
 * The agent key a hosted connection signs in with (CONTRACT.md section 3.2), made per
 * authorization request. This is the Worker's one file allowed a crypto primitive (listed in
 * scripts/check-public.mjs), for the same reason as src/agent/keys.ts: the SDK does not export
 * the developer key's Ed25519 sign key, so the sign half is derived here, with WebCrypto (in
 * workerd and Node alike).
 *
 * Write-only by construction:
 * - The client secret lives only inside makeAgentKey: the sign seed and the OAuth value are
 *   derived from it, then it is wiped. It is never stored.
 * - The box key Drive registers (`bp`) is a separate, random X25519 key whose private half is
 *   never exported and goes out of scope at once. The key's own derived box key is never
 *   computed. So nothing sealed to this key (a key entry, a selfSealed copy) can be opened by
 *   anyone, the Worker included.
 */
import { deriveOAuthClientSecret } from "@untracenetwork/sdk"

import { b64std, b64u, fromB64, randomBytes, utf8 } from "./b64"

export const CLIENT_SIGN_INFO = "untrace:client-key:sign:v1"
export const CLIENT_KEY_SIGN_PREFIX = "untrace:client-key:v1:"
type CryptoKeyT = Awaited<ReturnType<typeof crypto.subtle.importKey>>
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
/** PKCS#8 wrapping of a raw Ed25519 seed (RFC 8410). */
const ED25519_PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20])

export interface AgentKey {
  cid: string
  /** Ed25519 seed (32 bytes). Sealed with TOKEN_KEY until the confirm, then dropped. */
  signSeed: Uint8Array
  /** The OAuth value Drive's token endpoint checks (base64url). The only lasting credential. */
  oauth: string
  sp: string
  bp: string
  ks: string
  oh: string
}

/** `utc_` + 22 base58 characters, uniform (rejection sampling). */
export function newClientId(rand: (n: number) => Uint8Array = randomBytes): string {
  let out = "utc_"
  while (out.length < 26) for (const b of rand(32)) if (b < 232 && out.length < 26) out += B58[b % 58]
  return out
}

export async function signSeedOf(secret: Uint8Array): Promise<Uint8Array> {
  const ikm = await crypto.subtle.importKey("raw", secret as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(CLIENT_SIGN_INFO) }, ikm, 256)
  return new Uint8Array(bits)
}

async function signKey(seed: Uint8Array): Promise<CryptoKeyT> {
  const pkcs8 = new Uint8Array(48)
  pkcs8.set(ED25519_PKCS8_PREFIX, 0)
  pkcs8.set(seed, 16)
  try {
    return await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"])
  } finally {
    pkcs8.fill(0)
  }
}

export async function signPublicKey(seed: Uint8Array): Promise<string> {
  const jwk = await crypto.subtle.exportKey("jwk", await signKey(seed))
  return jwk.x!
}

/** Ed25519 by the seed's key over the UTF-8 message, base64url (86 characters). */
export async function sign(seed: Uint8Array, message: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, await signKey(seed), utf8(message))))
}

/** A box public key with no secret anywhere: generated, the private half never exported. */
export async function throwawayBoxKey(): Promise<Uint8Array> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as { publicKey: CryptoKeyT; privateKey: CryptoKeyT }
  return new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
}

/**
 * Make the agent key. `secret`, `cid` and `boxPublicKey` are for tests (the contract vector);
 * normally all three are fresh random values.
 */
export async function makeAgentKey(opts: { secret?: Uint8Array; cid?: string; boxPublicKey?: Uint8Array } = {}): Promise<AgentKey> {
  const secret = opts.secret ? new Uint8Array(opts.secret) : randomBytes(32)
  try {
    const signSeed = await signSeedOf(secret)
    const oauth = await deriveOAuthClientSecret(secret)
    const bp = opts.boxPublicKey ?? (await throwawayBoxKey())
    const cid = opts.cid ?? newClientId()
    const ks = await sign(signSeed, `${CLIENT_KEY_SIGN_PREFIX}${cid}:${b64std(bp)}`)
    const oh = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64(oauth) as Uint8Array<ArrayBuffer>)))
    return { cid, signSeed, oauth, sp: await signPublicKey(signSeed), bp: b64u(bp), ks, oh }
  } finally {
    secret.fill(0)
  }
}
