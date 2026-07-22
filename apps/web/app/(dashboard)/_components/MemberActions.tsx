"use client";

import { useState, useEffect, useRef } from "react";
import { changeRole, removeUser } from "../team/actions";
import SubmitButton from "@/app/_components/SubmitButton";
import Dropdown from "./Dropdown";

/**
 * Row actions behind a ⋯ menu. Changing someone's role and revoking their access
 * are both consequential, so neither is ever one click away — the menu opens a
 * modal, and the modal is what submits.
 */
export default function MemberActions({
  userId,
  email,
  role,
  canChangeRole,
  canRemove,
}: {
  userId: string;
  email: string;
  role: string;
  canChangeRole: boolean;
  canRemove: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const [modal, setModal] = useState<null | "role" | "remove">(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  // The table wrapper clips overflow (rounded corners), so an absolutely
  // positioned menu gets cut off. Position it against the viewport instead.
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setMenu(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  useEffect(() => {
    if (!modal) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setModal(null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [modal]);

  if (!canChangeRole && !canRemove) return null;

  const open = (which: "role" | "remove") => {
    setMenu(false);
    setModal(which);
  };
  const closeOverlay = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) setModal(null);
  };

  return (
    <div className="row-actions" ref={wrapRef}>
      <button
        type="button"
        ref={btnRef}
        className="kebab"
        aria-label="Member actions"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => {
          if (!menu && btnRef.current) {
            const r = btnRef.current.getBoundingClientRect();
            setPos({ top: r.bottom + 6, right: window.innerWidth - r.right });
          }
          setMenu((v) => !v);
        }}
      >
        ⋯
      </button>

      {menu && pos && (
        <div className="row-menu" role="menu" style={{ top: pos.top, right: pos.right }}>
          {canChangeRole && (
            <button type="button" role="menuitem" onClick={() => open("role")}>Change role…</button>
          )}
          {canRemove && (
            <button type="button" role="menuitem" className="danger" onClick={() => open("remove")}>Remove access…</button>
          )}
        </div>
      )}

      {modal === "role" && (
        <div className="modal-overlay" onClick={closeOverlay}>
          <div className="modal" role="dialog" aria-modal="true" aria-label={`Change role for ${email}`}>
            <h3>Change role</h3>
            <p className="muted small">
              <span className="idcode">{email}</span> is currently <b>{role}</b>. This changes what
              they can see and do immediately.
            </p>
            <form action={changeRole} className="modal-form">
              <input type="hidden" name="user_id" value={userId} />
              <label>
                New role
                <Dropdown
                  wide
                  autoFocus
                  name="role"
                  defaultValue={role}
                  ariaLabel="New role"
                  options={[
                    { value: "viewer", label: "Viewer — read only" },
                    { value: "member", label: "Member — can triage incidents" },
                    { value: "admin", label: "Admin — can manage keys and people" },
                  ]}
                />
              </label>
              <p className="muted small" style={{ margin: 0 }}>
                There is exactly one owner per workspace, so nobody can be promoted to owner.
              </p>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setModal(null)}>Cancel</button>
                <SubmitButton pendingText="Saving…">Save role</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}

      {modal === "remove" && (
        <div className="modal-overlay" onClick={closeOverlay}>
          <div className="modal" role="dialog" aria-modal="true" aria-label={`Remove ${email}`}>
            <h3>Remove access?</h3>
            <p className="muted small">
              <span className="idcode">{email}</span> ({role}) loses access to this workspace
              immediately. Their account and any other workspaces are untouched — you can invite them
              back later.
            </p>
            <div className="modal-actions">
              <button type="button" className="btn-cancel" onClick={() => setModal(null)}>Cancel</button>
              <form action={removeUser}>
                <input type="hidden" name="user_id" value={userId} />
                <SubmitButton className="btn-danger" pendingText="Removing…">Remove access</SubmitButton>
              </form>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
