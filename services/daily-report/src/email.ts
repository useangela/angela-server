import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getEnv } from "@fin/shared";

export interface SendResult {
  via: "resend" | "mock" | "skipped";
  path?: string;
}

// Email the report via Resend, or (no RESEND_API_KEY) write the PDF locally and log.
export async function sendReport(opts: {
  to: string | null;
  subject: string;
  html: string;
  pdf: Buffer;
  filename: string;
}): Promise<SendResult> {
  const env = getEnv();

  if (!env.RESEND_API_KEY) {
    await mkdir(env.REPORT_OUT_DIR, { recursive: true });
    const path = join(env.REPORT_OUT_DIR, opts.filename);
    await writeFile(path, opts.pdf);
    console.log(`[daily-report] MOCK (no RESEND_API_KEY) → would email ${opts.to ?? "(no recipient)"}; wrote ${path}`);
    return { via: "mock", path };
  }

  if (!opts.to) {
    console.log("[daily-report] no recipient — skipping send");
    return { via: "skipped" };
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.REPORT_FROM,
      to: [opts.to],
      subject: opts.subject,
      html: opts.html,
      attachments: [{ filename: opts.filename, content: opts.pdf.toString("base64") }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Resend failed ${res.status}: ${await res.text()}`);
  }
  console.log(`[daily-report] emailed ${opts.to} via Resend`);
  return { via: "resend" };
}
