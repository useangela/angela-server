import { cookies } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getEnvironments, getActiveEnvironment, getMyRole, canManageKeys } from "@/lib/workspace";
import { fmtDate } from "@/lib/format";
import { createApiKey, dismissNewKey } from "./actions";
import RevokeKey from "../_components/RevokeKey";

export const dynamic = "force-dynamic";

interface ApiKeyRow {
  id: string;
  name: string | null;
  environment: string;
  env_slug: string;
  kind: string;
  masked_display: string;
  status: string;
  created_at: string;
  last_used_at: string | null;
}

const INSTALL = `npm install @fin-integrity/node stripe`;

const QUICKSTART = `import Stripe from "stripe";
import { init, instrumentStripe } from "@fin-integrity/node";

const fi = init({ apiKey: process.env.FIN_INTEGRITY_KEY });

// 1) auto-capture the processor side by wrapping your Stripe client
const stripe = instrumentStripe(new Stripe(process.env.STRIPE_KEY), fi);
await stripe.charges.create({
  amount: 4999, currency: "usd", metadata: { reference: "order_10432" },
});

// 2) report the ledger side where you write to your own books
fi.ledger.record({
  type: "payment",
  reference: "order_10432",        // the shared key both sides agree on
  external_id: journalEntry.id,
  amount: { minor: 4999, currency: "usd" },
});

await fi.flush(); // in serverless, drain before the function returns`;

const GENERIC = `// Any processor works — capture the processor side explicitly:
fi.processor.record({
  type: "payment",
  source: "adyen",
  reference: "order_10432",
  external_id: "8536214598321",
  amount: { minor: 4999, currency: "usd" },
});`;

export default async function DevelopersPage({
  searchParams,
}: {
  searchParams: { created?: string; error?: string };
}) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;

  const envs = await getEnvironments(ws.id);
  const activeEnv = await getActiveEnvironment(ws.id);
  // UI hint only — createApiKey/revokeApiKey re-check server-side, and RLS hides
  // the keys themselves from anyone below admin.
  const manage = canManageKeys(await getMyRole(ws.id));

  const supabase = createClient();
  const { data } = await supabase
    .from("api_keys")
    .select("id,name,environment,env_slug,kind,masked_display,status,created_at,last_used_at")
    .eq("workspace_id", ws.id)
    .order("created_at", { ascending: false });
  const rows = (data ?? []) as ApiKeyRow[];
  const newKey = cookies().get("fi_new_key")?.value;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Developers</h1>
          <div className="sub">API keys and the fin·integrity SDK — reconciliation-as-you-code</div>
        </div>
      </div>

      {newKey && (
        <div className="reveal-box">
          <div className="reveal-title">Your new API key — copy it now, you won&apos;t see it again</div>
          <pre className="codeblock key">{newKey}</pre>
          <form action={dismissNewKey}>
            <button className="btn-primary" type="submit">I&apos;ve saved it</button>
          </form>
        </div>
      )}
      {searchParams.error && <p className="error" style={{ marginBottom: 12 }}>{searchParams.error}</p>}

      <div className="section-title">API keys</div>
      {!manage && (
        <p className="muted small" style={{ margin: "0 2px 12px" }}>
          Only owners and admins can view or manage API keys.
        </p>
      )}
      {manage && (
      <div className="invite-card">
        <form action={createApiKey} className="invite-bar">
          <input name="name" type="text" placeholder="Key name (e.g. prod backend)" />
          <select name="kind" defaultValue="secret">
            <option value="secret">Secret — backend</option>
            <option value="publishable">Publishable — browser</option>
          </select>
          <select name="env_slug" defaultValue={activeEnv}>
            {envs.map((e) => (
              <option key={e.slug} value={e.slug}>{e.name}</option>
            ))}
          </select>
          <button type="submit" className="btn-primary">Create key</button>
        </form>
        <p className="muted small" style={{ margin: "10px 2px 0" }}>
          <b>Secret</b> keys (<code className="idcode">fi_sk_…</code>) ingest processor &amp; ledger events from your
          backend — never expose them. <b>Publishable</b> keys (<code className="idcode">fi_pk_…</code>) are safe in
          browser code and can only write client breadcrumbs for the{" "}
          <a href="https://github.com/HatemSaadallah/fin-integrity-browser" target="_blank" rel="noreferrer">browser SDK</a>.
        </p>
      </div>
      )}

      <div className="table-wrap">
        {rows.length === 0 ? (
          <p className="empty">No keys yet. Create one to start sending events.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Name</th><th>Kind</th><th>Env</th><th>Key</th><th>Last used</th><th>Status</th><th></th></tr>
            </thead>
            <tbody>
              {rows.map((k) => (
                <tr key={k.id}>
                  <td>{k.name ?? "—"}</td>
                  <td><span className="chip">{k.kind === "publishable" ? "publishable" : "secret"}</span></td>
                  <td><span className="chip">{k.env_slug ?? k.environment}</span></td>
                  <td><span className="idcode">{k.masked_display}</span></td>
                  <td className="muted mono small">{fmtDate(k.last_used_at)}</td>
                  <td>
                    <span className={`status ${k.status === "active" ? "status-resolved" : "status-ignored"}`}>{k.status}</span>
                  </td>
                  <td style={{ textAlign: "right" }}>
                    {k.status === "active" && (
                      <RevokeKey id={k.id} name={k.name ?? ""} masked={k.masked_display} kind={k.kind} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="section-title">Integration</div>
      <div className="guide">
        <div className="guide-step"><span className="guide-n">1</span> Install the SDK</div>
        <pre className="codeblock">{INSTALL}</pre>

        <div className="guide-step"><span className="guide-n">2</span> Initialize and capture both sides</div>
        <pre className="codeblock">{QUICKSTART}</pre>

        <div className="guide-step"><span className="guide-n">3</span> Any processor, not just Stripe</div>
        <pre className="codeblock">{GENERIC}</pre>

        <p className="muted small" style={{ marginTop: 14 }}>
          Set <code className="idcode">FIN_INTEGRITY_KEY</code> to a key above.
          Point <code className="idcode">endpoint</code> at your ingest URL
          (locally <code className="idcode">http://localhost:3005</code>). Full docs &amp; source:{" "}
          <a href="https://github.com/HatemSaadallah/fin-integrity-node" target="_blank" rel="noreferrer">github.com/HatemSaadallah/fin-integrity-node</a>.
        </p>
      </div>
    </>
  );
}
