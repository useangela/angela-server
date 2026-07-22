import { serviceClient } from "@/lib/supabase/service";
import { dismissSuspect } from "../releases/actions";
import SubmitButton from "@/app/_components/SubmitButton";

interface Suspect {
  id: string; incident_type: string; before_rate: number; after_rate: number;
  incident_count: number; impact: { currency: string; minor: string }[]; detected_at: string;
  deploys: { release: string } | null;
}

export async function getOpenSuspects(workspaceId: string, environment: string): Promise<Suspect[]> {
  const svc = serviceClient();
  const { data } = await svc
    .from("suspect_deploys")
    .select("id,incident_type,before_rate,after_rate,incident_count,impact,detected_at,deploys(release)")
    .eq("workspace_id", workspaceId).eq("environment", environment).eq("status", "open")
    .order("detected_at", { ascending: false });
  return (data ?? []) as unknown as Suspect[];
}

function money(impact: { currency: string; minor: string }[]): string {
  if (!impact.length) return "—";
  return impact.map((i) => `${i.currency.toUpperCase()} ${(Number(i.minor) / 100).toFixed(2)}`).join(", ");
}

export default function SuspectCallouts({ suspects, canManage }: { suspects: Suspect[]; canManage: boolean }) {
  if (suspects.length === 0) return null;
  return (
    <div className="suspect-list">
      {suspects.map((s) => (
        <div className="suspect-card" key={s.id}>
          <div className="suspect-body">
            <div className="suspect-title">🚀 Suspect deploy: <span className="idcode">{s.deploys?.release ?? "unknown"}</span></div>
            <div className="small">
              <b>{s.incident_type.replace(/_/g, " ")}</b> jumped {(s.before_rate * 100).toFixed(1)}% → {(s.after_rate * 100).toFixed(1)}%
              {" "}— {s.incident_count} incident{s.incident_count === 1 ? "" : "s"}, <b>{money(s.impact)}</b>
            </div>
          </div>
          {canManage && (
            <form action={dismissSuspect}>
              <input type="hidden" name="id" value={s.id} />
              <SubmitButton className="btn-cancel" pendingText="…">Dismiss</SubmitButton>
            </form>
          )}
        </div>
      ))}
    </div>
  );
}
