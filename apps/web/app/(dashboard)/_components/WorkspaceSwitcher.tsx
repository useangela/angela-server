"use client";

import { useState, useRef, useEffect } from "react";
import { createWorkspace } from "../actions";
import SubmitButton from "@/app/_components/SubmitButton";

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
  const [creating, setCreating] = useState(false);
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

  useEffect(() => {
    if (!creating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCreating(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [creating]);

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
          <div className="switcher-head">Switch workspace</div>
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
          <button
            type="button"
            className="switcher-new"
            onClick={() => {
              setOpen(false);
              setCreating(true);
            }}
          >
            <span className="sw-avatar sm plus">+</span>
            <span className="sw-name">New workspace</span>
          </button>
        </div>
      )}

      {creating && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCreating(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label="Create a workspace">
            <h3>New workspace</h3>
            <p className="muted small">
              A separate workspace with its own events, ledger, incidents, and team. You&apos;ll be
              its owner and switch into it right away.
            </p>
            <form action={createWorkspace} className="modal-form">
              <label>
                Name
                <input className="modal-input" name="name" type="text" placeholder="Acme EU" autoFocus required />
              </label>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setCreating(false)}>
                  Cancel
                </button>
                <SubmitButton pendingText="Creating…">Create workspace</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
