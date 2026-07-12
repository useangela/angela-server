"use client";

import { useState, useRef, useEffect } from "react";

interface WsOption {
  id: string;
  name: string;
  stripe_account_id: string | null;
}

export default function WorkspaceSwitcher({
  workspaces,
  activeId,
}: {
  workspaces: WsOption[];
  activeId: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const active = workspaces.find((w) => w.id === activeId) ?? workspaces[0];

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  if (!active) return null;

  return (
    <div className="switcher" ref={ref}>
      <button className="switcher-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="sw-avatar">{active.name.charAt(0).toUpperCase()}</span>
        <span className="sw-info">
          <span className="ws-name">{active.name}</span>
          <span className="ws-acct mono">{active.stripe_account_id ?? "no account"}</span>
        </span>
        <span className="caret">{open ? "▴" : "▾"}</span>
      </button>

      {open && (
        <div className="switcher-menu">
          <div className="switcher-head">Switch account</div>
          {workspaces.map((w) => (
            <a
              key={w.id}
              href={`/api/workspace/switch?id=${w.id}`}
              className={`switcher-item${w.id === active.id ? " active" : ""}`}
            >
              <span className="sw-avatar sm">{w.name.charAt(0).toUpperCase()}</span>
              <span className="sw-name">{w.name}</span>
              {w.id === active.id && <span className="chk">✓</span>}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
