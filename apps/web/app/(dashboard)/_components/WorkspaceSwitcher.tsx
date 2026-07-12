"use client";

import { useState } from "react";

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
  const active = workspaces.find((w) => w.id === activeId) ?? workspaces[0];
  if (!active) return null;

  return (
    <div className="switcher">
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
