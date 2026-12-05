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

export type KeyKind = "secret" | "publishable";

/** Generate a `ag_{sk|pk}_{env}_…` key. Secret keys ingest processor/ledger
 *  events; publishable keys are safe in the browser and only write client
 *  breadcrumbs — so they are shown in full rather than masked. */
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
  const prefix = key.slice(0, 18);
  const hash = createHash("sha256").update(key).digest("hex");
  const masked = kind === "publishable" ? key : `${prefix}${"•".repeat(8)}`;
  return { key, prefix, hash, masked };
}
