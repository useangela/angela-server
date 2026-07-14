// Directed flow graph of one transaction's journey: Browser → Processor →
// Ledger → Payout. Pure SVG, no dependencies, theme-aware via CSS vars.

export type FlowKind = "client" | "processor" | "ledger" | "payout";

export interface FlowNode {
  id: string;
  layer: number; // 0 browser, 1 processor, 2 ledger, 3 payout
  kind: FlowKind;
  title: string;
  subtitle?: string;
  meta?: string;
  ts?: string;
  /** Set when an incident touches this record — highlights the node. */
  defect?: { severity: "low" | "medium" | "high" | "critical"; label: string };
}

const SEV_COLOR: Record<string, string> = {
  critical: "var(--crit)",
  high: "var(--high)",
  medium: "var(--med)",
  low: "var(--low)",
};

export interface FlowEdge {
  from: string;
  to: string;
}

const COL_W = 210;
const COL_GAP = 84;
const NODE_H = 76;
const NODE_GAP = 22;
const PAD = 20;
const HEADER_H = 30;

const KIND_COLOR: Record<FlowKind, string> = {
  client: "var(--accent)",
  processor: "var(--low)",
  ledger: "var(--ok)",
  payout: "var(--med)",
};
const LAYER_LABEL = ["Browser", "Processor", "Ledger", "Payout"];

export default function TransactionGraph({ nodes, edges }: { nodes: FlowNode[]; edges: FlowEdge[] }) {
  if (nodes.length === 0) {
    return <div className="empty">No records found for this transaction yet.</div>;
  }

  // Columns = the layers actually present, left to right.
  const layers = Array.from(new Set(nodes.map((n) => n.layer))).sort((a, b) => a - b);
  const colOf = new Map(layers.map((l, i) => [l, i]));
  const byLayer = new Map<number, FlowNode[]>();
  for (const n of nodes) {
    const arr = byLayer.get(n.layer) ?? [];
    arr.push(n);
    byLayer.set(n.layer, arr);
  }
  for (const arr of byLayer.values()) arr.sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));

  const pos = new Map<string, { x: number; y: number }>();
  let maxRows = 1;
  for (const [layer, arr] of byLayer) {
    const ci = colOf.get(layer)!;
    const x = PAD + ci * (COL_W + COL_GAP);
    arr.forEach((n, i) => {
      pos.set(n.id, { x, y: PAD + HEADER_H + i * (NODE_H + NODE_GAP) });
    });
    maxRows = Math.max(maxRows, arr.length);
  }

  const width = PAD * 2 + layers.length * COL_W + (layers.length - 1) * COL_GAP;
  const height = PAD + HEADER_H + maxRows * (NODE_H + NODE_GAP);

  return (
    <div style={{ overflowX: "auto" }}>
      <svg width={width} height={height} style={{ display: "block", minWidth: "100%" }} role="img" aria-label="Transaction flow">
        <defs>
          <marker id="fi-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="var(--border-strong)" />
          </marker>
        </defs>

        {/* column headers */}
        {layers.map((layer) => {
          const ci = colOf.get(layer)!;
          const x = PAD + ci * (COL_W + COL_GAP);
          return (
            <text key={`h-${layer}`} x={x + 2} y={PAD + 12} fontSize="11" fontWeight="600" fill="var(--muted)" style={{ textTransform: "uppercase", letterSpacing: "0.05em" }}>
              {LAYER_LABEL[layer] ?? `Stage ${layer}`}
            </text>
          );
        })}

        {/* edges */}
        {edges.map((e, i) => {
          const a = pos.get(e.from);
          const b = pos.get(e.to);
          if (!a || !b) return null;
          const x1 = a.x + COL_W;
          const y1 = a.y + NODE_H / 2;
          const x2 = b.x;
          const y2 = b.y + NODE_H / 2;
          const mx = (x1 + x2) / 2;
          return (
            <path
              key={`e-${i}`}
              d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2 - 2} ${y2}`}
              fill="none"
              stroke="var(--border-strong)"
              strokeWidth="1.5"
              markerEnd="url(#fi-arrow)"
            />
          );
        })}

        {/* nodes */}
        {nodes.map((n) => {
          const p = pos.get(n.id)!;
          const color = KIND_COLOR[n.kind];
          const sev = n.defect ? SEV_COLOR[n.defect.severity] : null;
          return (
            <foreignObject key={n.id} x={p.x} y={p.y} width={COL_W} height={NODE_H}>
              <div
                style={{
                  position: "relative",
                  height: "100%",
                  boxSizing: "border-box",
                  background: "var(--surface)",
                  border: sev ? `1.5px solid ${sev}` : "1px solid var(--border)",
                  borderLeft: `3px solid ${sev ?? color}`,
                  borderRadius: 10,
                  padding: "9px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                  overflow: "hidden",
                  boxShadow: sev ? `0 0 0 3px color-mix(in srgb, ${sev} 22%, transparent)` : "none",
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 600, textTransform: "capitalize" }}>{n.title}</div>
                {n.subtitle && (
                  <div style={{ fontFamily: "var(--mono)", fontSize: 11.5, color: "var(--ink-2)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {n.subtitle}
                  </div>
                )}
                {n.defect ? (
                  <div style={{ fontSize: 11, fontWeight: 600, color: sev! }}>⚠ {n.defect.label}</div>
                ) : (
                  n.meta && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{n.meta}</div>
                )}
              </div>
            </foreignObject>
          );
        })}
      </svg>
    </div>
  );
}
