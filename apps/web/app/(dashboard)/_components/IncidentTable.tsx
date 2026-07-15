import Link from "next/link";
import { TYPE_LABEL } from "@/lib/format";
import type { Incident } from "@/lib/db";
import { setDisposition } from "../incidents/actions";

const DISPO_LABEL: Record<string, string> = {
  true_positive: "Real",
  false_positive: "False positive",
  duplicate: "Duplicate",
  wont_fix: "Won't fix",
};

export default function IncidentTable({
  rows,
  showDisposition = false,
  filtered = false,
}: {
  rows: Incident[];
  showDisposition?: boolean;
  filtered?: boolean;
}) {
  if (rows.length === 0) {
    // Celebrating "in sync" while a filter is applied would be a lie — the books
    // may be full of incidents that simply don't match these filters.
    return (
      <div className="table-wrap">
        <p className="empty">
          {filtered ? (
            <>
              No incidents match these filters. <Link href="/incidents">Clear filters</Link>
            </>
          ) : (
            "No incidents. Your payments and ledger are in sync. 🎉"
          )}
        </p>
      </div>
    );
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Severity</th>
            <th>Type</th>
            <th>Subject</th>
            <th>Status</th>
            <th>Detail</th>
            {showDisposition && <th>Disposition</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((inc) => (
            <tr key={inc.id}>
              <td className={`spine spine-${inc.severity}`}>
                <span className={`sev sev-${inc.severity}`}>{inc.severity}</span>
              </td>
              <td>{TYPE_LABEL[inc.type] ?? inc.type}</td>
              <td><span className="idcode">{inc.subject_external_id ?? "—"}</span></td>
              <td><span className={`status status-${inc.status}`}>{inc.status}</span></td>
              <td>
                <details>
                  <summary>{inc.evidence?.message ?? "view"}</summary>
                  <pre>{JSON.stringify(inc.evidence, null, 2)}</pre>
                </details>
              </td>
              {showDisposition && (
                <td>
                  <form action={setDisposition} className="dispo">
                    <input type="hidden" name="id" value={inc.id} />
                    <button
                      name="disposition"
                      value="true_positive"
                      title="Real incident"
                      className={`dispo-btn${inc.disposition === "true_positive" ? " on tp" : ""}`}
                    >
                      👍
                    </button>
                    <button
                      name="disposition"
                      value="false_positive"
                      title="False positive"
                      className={`dispo-btn${inc.disposition === "false_positive" ? " on fp" : ""}`}
                    >
                      👎
                    </button>
                    <button
                      name="disposition"
                      value="duplicate"
                      title="Duplicate of another incident"
                      className={`dispo-btn${inc.disposition === "duplicate" ? " on" : ""}`}
                    >
                      ⧉
                    </button>
                    {inc.disposition !== "unreviewed" && (
                      <span className="dispo-label">{DISPO_LABEL[inc.disposition]}</span>
                    )}
                  </form>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
