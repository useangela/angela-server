import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace } from "@/lib/workspace";
import { fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

type Kind = "provider" | "destination";
const CATALOG: Record<string, { name: string; kind: Kind; blurb: string }> = {
  stripe: {
    name: "Stripe",
    kind: "provider",
    blurb: "Payments and refunds are ingested from this provider and reconciled against your ledger.",
  },
  postgres: {
    name: "Postgres",
    kind: "destination",
    blurb: "The primary store for this workspace's events, ledger entries, and incidents.",
  },
  supabase: {
    name: "Supabase",
    kind: "destination",
    blurb: "Managed Postgres, storage, and auth backing this workspace.",
  },
};

export default async function ManageIntegration({ params }: { params: { slug: string } }) {
  const meta = CATALOG[params.slug];
  if (!meta) notFound();

  const ws = await getActiveWorkspace();
  if (!ws) return null;

  const supabase = createClient();
  const { data: conns } =
    meta.kind === "provider"
      ? await supabase
          .from("stripe_connections")
          .select("stripe_account_id,scope,status,livemode,connected_at")
          .eq("workspace_id", ws.id)
      : { data: null };
  const conn = conns?.[0] ?? null;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="small muted" style={{ marginBottom: 6 }}>
            <Link href="/integrations">← Integrations</Link>
          </div>
          <h1>{meta.name}</h1>
          <div className="sub">{meta.blurb}</div>
        </div>
        <div className="run-pill"><span className="dot" />Connected</div>
      </div>

      <div className="section-title">Connection</div>
      <div className="rows">
        <div className="row">
          <span className="label">{meta.kind === "provider" ? "Payment provider" : "Destination"}</span>
          <span>{meta.name}</span>
        </div>
        {meta.kind === "provider" ? (
          <>
            <div className="row">
              <span className="label">Account</span>
              <span className="idcode">{conn?.stripe_account_id ?? ws.stripe_account_id ?? "—"}</span>
            </div>
            <div className="row">
              <span className="label">Access</span>
              <span className="chip">{conn?.scope ?? "read_only"} · {conn?.livemode ? "live" : "test"}</span>
            </div>
            <div className="row">
              <span className="label">Connected</span>
              <span className="muted mono small">{fmtDate(conn?.connected_at ?? null)}</span>
            </div>
          </>
        ) : (
          <>
            <div className="row">
              <span className="label">Scope</span>
              <span>This workspace</span>
            </div>
            <div className="row">
              <span className="label">Status</span>
              <span className="status status-resolved">active</span>
            </div>
          </>
        )}
      </div>

      {meta.kind === "provider" && (
        <>
          <div className="section-title">Actions</div>
          <div className="rows">
            <div className="row">
              <div>
                <div>Reconnect {meta.name}</div>
                <div className="small muted">Re-run the authorization flow if access was revoked or scopes changed.</div>
              </div>
              <a className="btn-primary" href="/api/stripe/connect/start">Reconnect</a>
            </div>
          </div>
        </>
      )}
    </>
  );
}
