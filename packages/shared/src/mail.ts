import { getEnv } from "./env.js";
import { log } from "./logger.js";
import { TransientError } from "./errors.js";

export interface MailResult {
  via: "resend" | "mock";
}

/**
 * Send a plain HTML email via Resend. With no RESEND_API_KEY we log instead of
 * sending — the same mock behaviour the daily report uses, so local runs never
 * try to email real people.
 */
export async function sendMail(opts: { to: string; subject: string; html: string }): Promise<MailResult> {
  const env = getEnv();

  if (!env.RESEND_API_KEY) {
    log.info("MOCK email (no RESEND_API_KEY)", { to: opts.to, subject: opts.subject });
    return { via: "mock" };
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.REPORT_FROM,
      to: [opts.to],
      subject: opts.subject,
      html: opts.html,
    }),
  });
  if (!res.ok) {
    // An email provider having a bad minute is transient by nature.
    throw new TransientError("upstream_unavailable", `Resend failed ${res.status}`, {
      upstream: "resend",
      status: res.status,
      response: await res.text(),
    });
  }
  return { via: "resend" };
}
