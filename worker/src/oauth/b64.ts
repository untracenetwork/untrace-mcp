/** Small encoding helpers for the Worker (no Buffer: it runs in workerd). */

export const utf8 = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>
export const fromUtf8 = (b: Uint8Array) => new TextDecoder().decode(b)

export function b64std(b: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(bin)
}

export const b64u = (b: Uint8Array) => b64std(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** Standard or url-safe base64, padded or not. Throws on anything else. */
export function fromB64(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(s)) throw new Error("not base64")
  const std = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "")
  const bin = atob(std + "=".repeat((4 - (std.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(n))
}

/** A fresh random value: 32 bytes, base64url (43 characters). */
export const randomToken = () => b64u(randomBytes(32))

export async function sha256Hex(s: string | Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", typeof s === "string" ? utf8(s) : s))
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export async function sha256B64u(s: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(s))))
}

/** Compare two strings without an early exit on the first difference. */
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
