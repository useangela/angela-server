// Seed demo merchants (auth users + workspace + Stripe connection + sample data
// + reconciliation incidents) for local testing. Idempotent: re-running resets
// each merchant's data. Usage: pnpm tsx scripts/seed-demo.ts
import { getDb, loadDotenv } from "@angela/shared";
import { handler as reconcile } from "../services/reconcile/src/handler.js";

loadDotenv();
const db = getDb();

const PASSWORD = "demo1234";

interface EventSpec {
  external_id: string;
  event_type: "payment" | "refund";
  amount_minor: number;
  currency: string;
  occurred_at: string;
  parent_external_id?: string;
}
interface LedgerSpec {
  external_ref: string;
  entry_type: "payment" | "refund";
  amount_minor: number;
  currency: string;
  occurred_at: string;
}
interface Merchant {
  slug: string;
  name: string;
  email: string;
  events: EventSpec[];
  ledgers: LedgerSpec[];
}

const D1 = "2024-07-10T10:00:00Z"; // events
const L1 = "2024-07-11T00:00:00Z"; // ledger
const L2 = "2024-07-12T00:00:00Z"; // ledger coverage watermark

const MERCHANTS: Merchant[] = [
  {
    slug: "acme",
    name: "Acme Payments",
    email: "acme@demo.test",
    events: [
      { external_id: "ch_acme_ok", event_type: "payment", amount_minor: 2000, currency: "usd", occurred_at: D1 },
      { external_id: "ch_acme_amt", event_type: "payment", amount_minor: 10000, currency: "usd", occurred_at: D1 },
      { external_id: "ch_acme_ccy", event_type: "payment", amount_minor: 5000, currency: "eur", occurred_at: D1 },
      { external_id: "ch_acme_missing", event_type: "payment", amount_minor: 3000, currency: "usd", occurred_at: D1 },
      { external_id: "re_acme_ok", event_type: "refund", amount_minor: 500, currency: "usd", occurred_at: D1, parent_external_id: "ch_acme_ok" },
    ],
    ledgers: [
      { external_ref: "ch_acme_ok", entry_type: "payment", amount_minor: 2000, currency: "usd", occurred_at: L1 },
      { external_ref: "ch_acme_amt", entry_type: "payment", amount_minor: 9000, currency: "usd", occurred_at: L1 },
      { external_ref: "ch_acme_ccy", entry_type: "payment", amount_minor: 5000, currency: "usd", occurred_at: L1 },
      { external_ref: "ch_acme_dup", entry_type: "payment", amount_minor: 4000, currency: "usd", occurred_at: L1 },
      { external_ref: "ch_acme_dup", entry_type: "payment", amount_minor: 4000, currency: "usd", occurred_at: L1 },
      { external_ref: "re_acme_ok", entry_type: "refund", amount_minor: 500, currency: "usd", occurred_at: L2 },
    ],
  },
  {
    slug: "globex",
    name: "Globex Retail",
    email: "globex@demo.test",
    events: [
      { external_id: "ch_glx_ok", event_type: "payment", amount_minor: 1500, currency: "usd", occurred_at: D1 },
      { external_id: "ch_glx_amt", event_type: "payment", amount_minor: 8000, currency: "usd", occurred_at: D1 },
    ],
    ledgers: [
      { external_ref: "ch_glx_ok", entry_type: "payment", amount_minor: 1500, currency: "usd", occurred_at: L1 },
      { external_ref: "ch_glx_amt", entry_type: "payment", amount_minor: 8500, currency: "usd", occurred_at: L1 },
    ],
  },
];

async function getOrCreateUser(email: string): Promise<string> {
  const { data: list, error } = await db.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw error;
  const existing = list.users.find((u) => u.email === email);
  if (existing) return existing.id;
  const { data, error: cErr } = await db.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
  });
  if (cErr || !data.user) throw cErr ?? new Error("createUser returned no user");
  return data.user.id;
}

async function getOrCreateWorkspace(userId: string, m: Merchant): Promise<string> {
  const acct = `acct_demo_${m.slug}`;
  const existing = await db
    .from("workspaces")
    .select("id")
    .eq("owner_user_id", userId)
    .limit(1)
    .maybeSingle();

  let wsId: string;
  if (existing.data) {
    wsId = existing.data.id as string;
    await db.from("workspaces").update({ name: m.name, onboarding_status: "active", stripe_account_id: acct }).eq("id", wsId);
  } else {
    const ins = await db
      .from("workspaces")
      .insert({ name: m.name, owner_user_id: userId, onboarding_status: "active", stripe_account_id: acct })
      .select("id")
      .single();
    if (ins.error) throw ins.error;
    wsId = ins.data.id as string;
  }

  await db.from("workspace_members").upsert(
    { workspace_id: wsId, user_id: userId, role: "owner" },
    { onConflict: "workspace_id,user_id" },
  );
  await db.from("stripe_connections").upsert(
    { workspace_id: wsId, stripe_account_id: acct, scope: "read_only", livemode: false, status: "connected" },
    { onConflict: "workspace_id,stripe_account_id" },
  );
  return wsId;
}

async function resetWorkspaceData(wsId: string): Promise<void> {
  // FK-safe order: incidents reference events/ledgers/runs.
  await db.from("incidents").delete().eq("workspace_id", wsId);
  await db.from("reconciliation_runs").delete().eq("workspace_id", wsId);
  await db.from("financial_events").delete().eq("workspace_id", wsId);
  await db.from("ledger_entries").delete().eq("workspace_id", wsId);
}

async function seedMerchant(m: Merchant): Promise<{ slug: string; userId: string; wsId: string }> {
  const userId = await getOrCreateUser(m.email);
  const wsId = await getOrCreateWorkspace(userId, m);
  await resetWorkspaceData(wsId);

  const fe = await db.from("financial_events").insert(
    m.events.map((e) => ({
      workspace_id: wsId,
      source: "stripe",
      event_type: e.event_type,
      external_id: e.external_id,
      parent_external_id: e.parent_external_id ?? null,
      amount_minor: e.amount_minor,
      currency: e.currency,
      status: e.event_type === "refund" ? "succeeded" : "succeeded",
      occurred_at: e.occurred_at,
    })),
  );
  if (fe.error) throw fe.error;

  const le = await db.from("ledger_entries").insert(
    m.ledgers.map((l, i) => ({
      workspace_id: wsId,
      external_ref: l.external_ref,
      entry_type: l.entry_type,
      amount_minor: l.amount_minor,
      currency: l.currency,
      occurred_at: l.occurred_at,
      source_filename: "seed.csv",
      source_row_num: i + 2,
    })),
  );
  if (le.error) throw le.error;

  const result = await reconcile({ workspaceId: wsId, triggerKey: `seed-${wsId}` });
  console.log(
    `  ${m.name.padEnd(16)} ${m.email.padEnd(20)} pw=${PASSWORD}  ->  incidents: ${result?.created ?? 0}`,
  );
  return { slug: m.slug, userId, wsId };
}

console.log("Seeding demo merchants...\n");
const seeded: Record<string, { userId: string; wsId: string }> = {};
for (const m of MERCHANTS) {
  const r = await seedMerchant(m);
  seeded[r.slug] = { userId: r.userId, wsId: r.wsId };
}

// Cross-membership so the account switcher and Team page show multiple entries.
if (seeded.acme && seeded.globex) {
  await db.from("workspace_members").upsert(
    { workspace_id: seeded.globex.wsId, user_id: seeded.acme.userId, role: "admin" },
    { onConflict: "workspace_id,user_id" },
  );
  await db.from("workspace_members").upsert(
    { workspace_id: seeded.acme.wsId, user_id: seeded.globex.userId, role: "member" },
    { onConflict: "workspace_id,user_id" },
  );
  console.log("\n  acme@demo.test is also a member of Globex; globex@demo.test of Acme");
}
console.log("\nDone. Log in at http://localhost:3002/login");
