import { createHash, randomBytes } from "node:crypto";

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function base62(buf: Buffer): string {
  let n = BigInt("0x" + buf.toString("hex"));
  if (n === 0n) return "0";
  let out = "";
  while (n > 0n) {
    out = B62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out;
}

function crc32Base62(str: string): string {
  let crc = ~0;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i);
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  let n = BigInt((~crc) >>> 0);
  let out = "";
  while (n > 0n) {
    out = B62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(6, "0").slice(0, 6);
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export type KeyKind = "secret" | "publishable";

/** Generate a `ag_{sk|pk}_{env}_<base62><crc32>` key. Secret keys ingest processor/
 *  ledger events; publishable keys are safe in the browser and only write client
 *  breadcrumbs. Returns the plaintext (show once), a prefix for indexed lookup, the
 *  SHA-256 hash to store, and a masked display value. */
export function generateApiKey(
  environment: "live" | "test",
  kind: KeyKind = "secret",
): {
  key: string;
  prefix: string;
  hash: string;
  masked: string;
} {
  const tag = kind === "publishable" ? "pk" : "sk";
  const body = base62(randomBytes(24));
  const key = `ag_${tag}_${environment}_${body}${crc32Base62(body)}`;
  const prefix = key.slice(0, 18); // ag_sk_live_ / ag_pk_live_ + 7 chars
  // Publishable keys are public by design — no need to mask them.
  const masked = kind === "publishable" ? key : `${prefix}${"•".repeat(8)}`;
  return { key, prefix, hash: hashApiKey(key), masked };
}

/** Which kind of key is this? Determined by the `sk`/`pk` tag in the prefix. */
export function keyKind(key: string): KeyKind {
  return key.startsWith("ag_pk_") ? "publishable" : "secret";
}

/** Parse the indexed lookup prefix from a presented key. */
export function keyPrefix(key: string): string {
  return key.slice(0, 18);
}
