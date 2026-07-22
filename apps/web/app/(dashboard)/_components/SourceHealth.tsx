import { createClient } from "@/lib/supabase/server";

interface Row {
  source: string;
  side: string;
  last_event_at: string | null;
  typical_gap_seconds: number | null;
  status: string;
}

function humanizeGap(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "learning…";
  if (seconds < 90 * 60) return `~every ${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 36 * 3600) return `~every ${Math.round(seconds / 3600)}h`;
  return `~every ${Math.round(seconds / 86400)}d`;
}
function ago(iso: string | null): string {
  if (!iso) return "never";
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return "just now";
  if (min < 90) return `${min}m ago`;
  if (min < 36 * 60) return `${Math.round(min / 60)}h ago`;
  return `${Math.round(min / 1440)}d ago`;
}

export async function getSilentSources(workspaceId: string, environment: string): Promise<string[]> {
  const supabase = createClient();
  const { data } = await supabase
    .from("source_health")
    .select("source")
    .eq("workspace_id", workspaceId)
    .eq("environment", environment)
    .eq("status", "silent");
  return ((data ?? []) as { source: string }[]).map((r) => r.source);
}

export default async function SourceHealth({ workspaceId, environment }: { workspaceId: string; environment: string }) {
  const supabase = createClient();
  const { data } = await supabase
    .from("source_health")
    .select("source,side,last_event_at,typical_gap_seconds,status")
    .eq("workspace_id", workspaceId)
    .eq("environment", environment)
    .order("status", { ascending: true }) // 'healthy' < 'silent' — silent sorts last; we reverse below
    .order("source");
  const rows = ((data ?? []) as Row[]).sort((a, b) => (a.status === "silent" ? -1 : b.status === "silent" ? 1 : 0));

  return (
    <>
      <div className="section-title">Source health</div>
      {rows.length === 0 ? (
        <p className="empty">No sources seen yet in {environment}. Health appears once data starts flowing.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Source</th><th>Side</th><th>Last event</th><th>Cadence</th><th>Status</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.source}>
                  <td><span className="idcode">{r.source}</span></td>
                  <td className="muted small">{r.side}</td>
                  <td className="muted mono small">{ago(r.last_event_at)}</td>
                  <td className="muted small">{humanizeGap(r.typical_gap_seconds)}</td>
                  <td>
                    <span className={`status ${r.status === "silent" ? "status-ignored" : "status-resolved"}`}>
                      {r.status === "silent" ? "silent" : "healthy"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
