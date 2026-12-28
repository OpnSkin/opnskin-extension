/**
 * DMarket request signing, without a dependency: Ed25519 through WebCrypto
 * (Chrome 137+, Firefox 129+, Node 20+).
 *
 * DMarket signs `METHOD + path-with-query + body + timestamp` (no
 * separators, timestamp in unix seconds) with the account's secret key, and
 * expects the hex signature as "dmar ed25519 <hex>" in X-Request-Sign, the
 * public key in X-Api-Key and the timestamp in X-Sign-Date. Their secret key
 * is 128 hex characters (seed + public key, as tweetnacl stores it); a bare
 * 64-character seed is accepted too.
 */

// PKCS#8 wrapper of a raw 32-byte Ed25519 seed (RFC 8410).
const PKCS8_PREFIX = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

const hexToBytes = (hex: string) => new Uint8Array((hex.match(/../g) ?? []).map((b) => parseInt(b, 16)));
const bytesToHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function isDmarketSecret(secret: string): boolean {
  return /^[0-9a-fA-F]{64}([0-9a-fA-F]{64})?$/.test(secret.trim());
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function importSecret(secretHex: string): Promise<CryptoKey> {
  const hex = secretHex.trim().toLowerCase();
  let p = keyCache.get(hex);
  if (!p) {
    const seed = hexToBytes(hex.slice(0, 64));
    const pkcs8 = new Uint8Array([...PKCS8_PREFIX, ...seed]);
    p = crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
    keyCache.set(hex, p);
  }
  return p;
}

/** The three auth headers for one request. `pathWithQuery` exactly as sent. */
export async function dmarketHeaders(
  publicKey: string,
  secretKey: string,
  method: string,
  pathWithQuery: string,
  body: string,
  now = Date.now(),
): Promise<Record<string, string>> {
  const ts = String(Math.floor(now / 1000));
  const key = await importSecret(secretKey);
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(method.toUpperCase() + pathWithQuery + body + ts)));
  return {
    'X-Api-Key': publicKey.trim().toLowerCase(),
    'X-Sign-Date': ts,
    'X-Request-Sign': `dmar ed25519 ${bytesToHex(sig)}`,
  };
}
