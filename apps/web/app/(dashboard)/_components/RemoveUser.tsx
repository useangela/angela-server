"use client";

import { useState, useEffect } from "react";
import { removeUser } from "../team/actions";

// Removing someone's access is destructive and instant — confirm first.
export default function RemoveUser({ userId, email, role }: { userId: string; email: string; role: string }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <button className="linkbtn" type="button" onClick={() => setOpen(true)}>
        Remove
      </button>

      {open && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label={`Remove ${email}`}>
            <h3>Remove access?</h3>
            <p className="muted small">
              <span className="idcode">{email}</span> ({role}) loses access to this workspace
              immediately. Their account and any other workspaces are untouched — you can invite them
              back later.
            </p>
            <div className="modal-actions">
              <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <form action={removeUser}>
                <input type="hidden" name="user_id" value={userId} />
                <button type="submit" className="btn-danger">
                  Remove access
                </button>
              </form>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
