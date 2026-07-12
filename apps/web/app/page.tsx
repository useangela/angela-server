import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getUser, getWorkspace } from "@/lib/workspace";
import { signOut } from "@/app/auth-actions";
import type { Incident, ReconciliationRun } from "@/lib/db";

export const dynamic = "force-dynamic";

const TYPE_LABEL: Record<string, string> = {
  payment_missing_ledger: "Payment missing from ledger",
  duplicate_ledger: "Duplicate ledger entry",
  missing_refund: "Missing refund",
  amount_mismatch: "Amount mismatch",
  currency_mismatch: "Currency mismatch",
};

function fmt(ts: string | null): string {
  if (!ts) return "—";
  return new Date(ts).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

export default async function Page() {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getWorkspace();
  if (!ws) redirect("/onboarding");
  if (ws.onboarding_status !== "active") redirect("/onboarding");

  const supabase = createClient(); // queries run as the user -> RLS scopes to their workspace
  const [{ data: incidents, error: incErr }, { data: runs }] = await Promise.all([
    supabase.from("incidents").select("*").order("created_at", { ascending: false }),
    supabase.from("reconciliation_runs").select("*").order("started_at", { ascending: false }).limit(1),
  ]);

  const rows = (incidents ?? []) as Incident[];
  const run = (runs?.[0] ?? null) as ReconciliationRun | null;
  const open = rows.filter((r) => r.status === "open" || r.status === "reopened");

  return (
    <main className="wrap">
      <header className="topbar">
        <div>
          <h1>{ws.name}</h1>
          <p className="sub">Stripe ↔ ledger reconciliation{ws.stripe_account_id ? ` · ${ws.stripe_account_id}` : ""}</p>
        </div>
        <div className="account">
          <span className="muted small">{user.email}</span>
          <form action={signOut}><button className="linkbtn" type="submit">Sign out</button></form>
        </div>
      </header>

      <section className="stats">
        <div className="stat"><span className="num">{open.length}</span><span className="lbl">open</span></div>
        <div className="stat"><span className="num">{rows.length}</span><span className="lbl">total</span></div>
        <div className="stat"><span className="num">{run ? run.status : "—"}</span><span className="lbl">last run</span></div>
        {run && (
          <div className="runinfo">
            scanned {run.financial_events_scanned} events / {run.ledger_entries_scanned} ledger rows ·
            +{run.incidents_created} new · {fmt(run.finished_at ?? run.started_at)}
          </div>
        )}
      </section>

      {incErr ? (
        <p className="error">Failed to load: {incErr.message}</p>
      ) : rows.length === 0 ? (
        <p className="empty">No incidents yet. Once your Stripe events and ledger are reconciled, they&apos;ll appear here. 🎉</p>
      ) : (
        <table>
          <thead>
            <tr><th>Severity</th><th>Type</th><th>Subject</th><th>Status</th><th>Detail</th></tr>
          </thead>
          <tbody>
            {rows.map((inc) => (
              <tr key={inc.id}>
                <td><span className={`sev sev-${inc.severity}`}>{inc.severity}</span></td>
                <td>{TYPE_LABEL[inc.type] ?? inc.type}</td>
                <td><code>{inc.subject_external_id ?? "—"}</code></td>
                <td><span className={`status status-${inc.status}`}>{inc.status}</span></td>
                <td>
                  <details>
                    <summary>{inc.evidence?.message ?? "view"}</summary>
                    <pre>{JSON.stringify(inc.evidence, null, 2)}</pre>
                  </details>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
