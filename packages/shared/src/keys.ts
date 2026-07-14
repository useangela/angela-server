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

/** Generate a `fi_sk_{env}_<base62><crc32>` key. Returns the plaintext (show once), a
 *  prefix for indexed lookup, the SHA-256 hash to store, and a masked display value. */
export function generateApiKey(environment: "live" | "test"): {
  key: string;
  prefix: string;
  hash: string;
  masked: string;
} {
  const body = base62(randomBytes(24));
  const key = `fi_sk_${environment}_${body}${crc32Base62(body)}`;
  const prefix = key.slice(0, 18); // fi_sk_live_ + 7 chars — indexed lookup fragment
  return { key, prefix, hash: hashApiKey(key), masked: `${prefix}${"•".repeat(8)}` };
}

/** Parse the indexed lookup prefix from a presented key. */
export function keyPrefix(key: string): string {
  return key.slice(0, 18);
}
