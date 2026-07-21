import { redirect } from "next/navigation";
import { getUser, getWorkspace } from "@/lib/workspace";
import { createWorkspace } from "./actions";
import SubmitButton from "@/app/_components/SubmitButton";

export const dynamic = "force-dynamic";

export default async function Onboarding({ searchParams }: { searchParams: { error?: string } }) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getWorkspace();

  // Step 1 — create the merchant workspace.
  if (!ws) {
    return (
      <main className="authwrap">
        <div className="card-auth">
          <div className="steps"><span className="on">1 Workspace</span><span>2 Connect Stripe</span></div>
          <h1>Welcome 👋</h1>
          <p className="muted">Set up your merchant workspace to get started.</p>
          {searchParams.error && <p className="error">{searchParams.error}</p>}
          <form action={createWorkspace}>
            <label>Company / merchant name<input name="name" required autoFocus /></label>
            <SubmitButton pendingText="Creating…">Create workspace</SubmitButton>
          </form>
        </div>
      </main>
    );
  }

  // Step 2 — connect Stripe.
  if (ws.onboarding_status !== "active") {
    return (
      <main className="authwrap">
        <div className="card-auth">
          <div className="steps"><span className="done">1 Workspace</span><span className="on">2 Connect Stripe</span></div>
          <h1>Connect Stripe</h1>
          <p className="muted">Connect <strong>{ws.name}</strong>&apos;s Stripe account so we can ingest your payments and refunds to reconcile against your ledger.</p>
          {searchParams.error && <p className="error">{searchParams.error}</p>}
          <a className="btn-primary btn-stripe" href="/api/stripe/connect/start">Connect with Stripe</a>
          <p className="muted small">Read-only access. You can disconnect anytime.</p>
        </div>
      </main>
    );
  }

  redirect("/");
}
