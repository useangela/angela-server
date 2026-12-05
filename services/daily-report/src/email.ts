import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getEnv, log, TransientError } from "@angela/shared";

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
    log.info("MOCK report (no RESEND_API_KEY)", { to: opts.to ?? null, path });
    return { via: "mock", path };
  }

  if (!opts.to) {
    log.info("no recipient — skipping send", { code: "report_no_recipient" });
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
    throw new TransientError("upstream_unavailable", `Resend failed ${res.status}`, {
      upstream: "resend",
      status: res.status,
      response: await res.text(),
    });
  }
  log.info("report emailed via Resend", { to: opts.to });
  return { via: "resend" };
}
