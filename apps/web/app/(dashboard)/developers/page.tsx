import { cookies } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getEnvironments, getActiveEnvironment, getMyRole, canManageKeys } from "@/lib/workspace";
import { fmtDate } from "@/lib/format";
import { dismissNewKey } from "./actions";
import RevokeKey from "../_components/RevokeKey";
import CreateKey from "../_components/CreateKey";
import SubmitButton from "@/app/_components/SubmitButton";
import IntegrationGuide from "../_components/IntegrationGuide";
import { STACKS } from "@/lib/snippets";
import { highlight } from "@/lib/highlight";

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

  // Highlight every stack server-side once; the tabs then switch instantly.
  const stacks = await Promise.all(
    STACKS.map(async (s) => ({
      id: s.id,
      label: s.label,
      installHtml: await highlight(s.install, "bash"),
      codeHtml: await highlight(s.code, s.lang),
    })),
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Developers</h1>
          <div className="sub">API keys and the fin·integrity SDK — reconciliation-as-you-code</div>
        </div>
        {manage && <CreateKey envs={envs.map((e) => ({ slug: e.slug, name: e.name }))} activeEnv={activeEnv} />}
      </div>

      {newKey && (
        <div className="reveal-box">
          <div className="reveal-title">Your new API key — copy it now, you won&apos;t see it again</div>
          <pre className="codeblock key">{newKey}</pre>
          <form action={dismissNewKey}>
            <SubmitButton className="btn-primary">I&apos;ve saved it</SubmitButton>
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
        <IntegrationGuide stacks={stacks} />

        <p className="muted small" style={{ marginTop: 14 }}>
          Set <code className="idcode">FIN_INTEGRITY_KEY</code> to a key above.
          Point <code className="idcode">endpoint</code> at your ingest URL
          (locally <code className="idcode">http://localhost:3005</code>). Full docs:{" "}
          <a href="https://hatemsaadallah.github.io/fin-integrity-docs/" target="_blank" rel="noreferrer">fin-integrity docs</a>.
        </p>
      </div>
    </>
  );
}
