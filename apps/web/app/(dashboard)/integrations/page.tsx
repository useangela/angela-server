import Link from "next/link";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import SourceHealth from "../_components/SourceHealth";

export const dynamic = "force-dynamic";

type Item = { slug: string; name: string; desc: string; status: "connected" | "soon"; note?: string };

const PROVIDERS: Item[] = [
  { slug: "stripe", name: "Stripe", desc: "Payments & refunds", status: "connected" },
  { slug: "paypal", name: "PayPal", desc: "Payments", status: "soon" },
  { slug: "adyen", name: "Adyen", desc: "Payments", status: "soon" },
  { slug: "braintree", name: "Braintree", desc: "Payments", status: "soon" },
];

const DESTINATIONS: Item[] = [
  { slug: "postgres", name: "Postgres", desc: "Relational database", status: "connected" },
  { slug: "supabase", name: "Supabase", desc: "Postgres + storage", status: "connected" },
  { slug: "mysql", name: "MySQL", desc: "Relational database", status: "soon" },
  { slug: "dynamodb", name: "DynamoDB", desc: "AWS key-value store", status: "soon" },
  { slug: "mongodb", name: "MongoDB", desc: "Document database", status: "soon" },
  { slug: "bigquery", name: "BigQuery", desc: "Analytics warehouse", status: "soon" },
  { slug: "snowflake", name: "Snowflake", desc: "Data warehouse", status: "soon" },
];

function Card({ item, note }: { item: Item; note?: string }) {
  const connected = item.status === "connected";
  return (
    <div className={`int-card${connected ? " on" : ""}`}>
      <div className="int-top">
        <div className="int-logo">{item.name.charAt(0)}</div>
        {connected ? (
          <span className="int-status connected">Connected</span>
        ) : (
          <span className="int-status soon">Coming soon</span>
        )}
      </div>
      <div className="int-name">{item.name}</div>
      <div className="int-desc">{note ?? item.desc}</div>
      <div className="int-foot">
        {connected ? (
          <Link href={`/integrations/${item.slug}`} className="int-link">Manage →</Link>
        ) : (
          <span className="int-link dim">Connect</span>
        )}
      </div>
    </div>
  );
}

export default async function IntegrationsPage() {
  const ws = await getActiveWorkspace();
  const environment = ws ? await getActiveEnvironment(ws.id) : "production";
  return (
    <>
      {ws && <SourceHealth workspaceId={ws.id} environment={environment} />}
      <div className="page-head">
        <div>
          <h1>Integrations</h1>
          <div className="sub">Connect payment providers and data destinations</div>
        </div>
      </div>

      <div className="section-title">Providers</div>
      <div className="int-grid">
        {PROVIDERS.map((p) => (
          <Card key={p.name} item={p} note={p.name === "Stripe" ? (ws?.stripe_account_id ?? undefined) : undefined} />
        ))}
      </div>

      <div className="section-title">Destinations</div>
      <div className="int-grid">
        {DESTINATIONS.map((d) => (
          <Card key={d.name} item={d} note={d.name === "Postgres" || d.name === "Supabase" ? "This workspace" : undefined} />
        ))}
      </div>
    </>
  );
}
