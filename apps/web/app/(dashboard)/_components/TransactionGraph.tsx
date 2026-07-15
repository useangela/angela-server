"use client";

// Interactive directed flow graph of one transaction's journey: Browser →
// Processor → Ledger → Payout. Nodes are draggable; edges follow. Dependency-free
// (pointer events + SVG), theme-aware via CSS vars.

import { useMemo, useRef, useState } from "react";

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

export interface FlowEdge {
  from: string;
  to: string;
}

const COL_W = 204;
const COL_GAP = 92;
const NODE_H = 80;
const NODE_GAP = 26;
const PAD = 18;
const HEADER_H = 30;

const KIND_COLOR: Record<FlowKind, string> = {
  client: "var(--accent)",
  processor: "var(--low)",
  ledger: "var(--ok)",
  payout: "var(--med)",
};
const SEV_COLOR: Record<string, string> = {
  critical: "var(--crit)",
  high: "var(--high)",
  medium: "var(--med)",
  low: "var(--low)",
};
const LAYER_LABEL = ["Browser", "Processor", "Ledger", "Payout"];

type XY = { x: number; y: number };

function layout(nodes: FlowNode[]) {
  const layers = Array.from(new Set(nodes.map((n) => n.layer))).sort((a, b) => a - b);
  const colOf = new Map(layers.map((l, i) => [l, i]));
  const byLayer = new Map<number, FlowNode[]>();
  for (const n of nodes) {
    const arr = byLayer.get(n.layer) ?? [];
    arr.push(n);
    byLayer.set(n.layer, arr);
  }
  for (const arr of byLayer.values()) arr.sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));

  const pos: Record<string, XY> = {};
  let maxRows = 1;
  const headers: { label: string; x: number }[] = [];
  for (const [lyr, arr] of byLayer) {
    const ci = colOf.get(lyr)!;
    const x = PAD + ci * (COL_W + COL_GAP);
    headers.push({ label: LAYER_LABEL[lyr] ?? `Stage ${lyr}`, x });
    arr.forEach((n, i) => {
      pos[n.id] = { x, y: PAD + HEADER_H + i * (NODE_H + NODE_GAP) };
    });
    maxRows = Math.max(maxRows, arr.length);
  }
  const width = PAD * 2 + layers.length * COL_W + (layers.length - 1) * COL_GAP;
  const height = PAD + HEADER_H + maxRows * (NODE_H + NODE_GAP);
  return { pos, headers, width, height };
}

export default function TransactionGraph({ nodes, edges }: { nodes: FlowNode[]; edges: FlowEdge[] }) {
  const base = useMemo(() => layout(nodes), [nodes]);
  const [pos, setPos] = useState<Record<string, XY>>(base.pos);
  const drag = useRef<{ id: string; dx: number; dy: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  if (nodes.length === 0) {
    return <div className="empty">No records found for this transaction yet.</div>;
  }

  const canvasW = Math.max(base.width + 60, 520);
  const canvasH = Math.max(base.height + 40, 340);

  function pointFromEvent(e: React.PointerEvent) {
    const rect = wrapRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left + wrapRef.current!.scrollLeft, y: e.clientY - rect.top + wrapRef.current!.scrollTop };
  }

  function onPointerDown(e: React.PointerEvent, id: string) {
    const p = pointFromEvent(e);
    const cur = pos[id]!;
    drag.current = { id, dx: p.x - cur.x, dy: p.y - cur.y };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d) return;
    const p = pointFromEvent(e);
    const x = Math.max(0, Math.min(p.x - d.dx, canvasW - COL_W));
    const y = Math.max(0, Math.min(p.y - d.dy, canvasH - NODE_H));
    setPos((prev) => ({ ...prev, [d.id]: { x, y } }));
  }
  function onPointerUp() {
    drag.current = null;
  }
  function reset() {
    setPos(base.pos);
  }

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
        <span className="small muted">Drag nodes to rearrange.</span>
        <button className="btn-cancel" style={{ padding: "5px 12px", fontSize: 12 }} onClick={reset} type="button">
          Reset layout
        </button>
      </div>
      <div
        ref={wrapRef}
        onPointerMove={onPointerMove}
        style={{ position: "relative", width: "100%", height: canvasH, overflow: "auto" }}
      >
        <div style={{ position: "relative", width: canvasW, height: canvasH }}>
          <svg width={canvasW} height={canvasH} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
            <defs>
              <marker id="fi-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" fill="var(--border-strong)" />
              </marker>
            </defs>
            {base.headers.map((h) => (
              <text key={h.label} x={h.x + 2} y={PAD + 4} fontSize="11" fontWeight="600" fill="var(--muted)" style={{ textTransform: "uppercase", letterSpacing: "0.05em" }}>
                {h.label}
              </text>
            ))}
            {edges.map((e, i) => {
              const a = pos[e.from];
              const b = pos[e.to];
              if (!a || !b) return null;
              const x1 = a.x + COL_W;
              const y1 = a.y + NODE_H / 2;
              const x2 = b.x;
              const y2 = b.y + NODE_H / 2;
              const mx = (x1 + x2) / 2;
              return <path key={i} d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2 - 2} ${y2}`} fill="none" stroke="var(--border-strong)" strokeWidth="1.5" markerEnd="url(#fi-arrow)" />;
            })}
          </svg>

          {nodes.map((n) => {
            const p = pos[n.id]!;
            const color = KIND_COLOR[n.kind];
            const sev = n.defect ? SEV_COLOR[n.defect.severity] : null;
            return (
              <div
                key={n.id}
                onPointerDown={(e) => onPointerDown(e, n.id)}
                onPointerUp={onPointerUp}
                style={{
                  position: "absolute",
                  left: p.x,
                  top: p.y,
                  width: COL_W,
                  height: NODE_H,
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
                  boxShadow: sev ? `0 0 0 3px color-mix(in srgb, ${sev} 22%, transparent)` : "0 1px 2px var(--shadow)",
                  cursor: "grab",
                  touchAction: "none",
                  userSelect: "none",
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
            );
          })}
        </div>
      </div>
    </>
  );
}
