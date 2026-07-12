import { TYPE_LABEL } from "@/lib/format";
import type { Incident } from "@/lib/db";

export default function IncidentTable({ rows }: { rows: Incident[] }) {
  if (rows.length === 0) {
    return (
      <div className="table-wrap">
        <p className="empty">No incidents. Your Stripe events and ledger are in sync. 🎉</p>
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
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
