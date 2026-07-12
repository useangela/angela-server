export const dynamic = "force-dynamic";

export default function InsightsPage() {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>AI Insights</h1>
          <div className="sub">Automated analysis of your reconciliation patterns</div>
        </div>
      </div>

      <div className="soon-hero">
        <div className="soon-badge-lg">Coming soon</div>
        <h2>Find the story behind your discrepancies</h2>
        <p className="muted">
          AI Insights will summarize recurring mismatch patterns, flag likely root causes, and
          suggest fixes — grounded in your own reconciliation history.
        </p>
        <ul className="soon-list">
          <li>Root-cause clustering across incidents</li>
          <li>Anomaly detection on payment volume &amp; refund rates</li>
          <li>Plain-language summaries of each daily run</li>
        </ul>
      </div>
    </>
  );
}
