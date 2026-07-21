"use client";

import { useState, useEffect } from "react";
import { deleteWorkspace } from "@/app/workspace-actions";
import SubmitButton from "@/app/_components/SubmitButton";

export default function DeleteWorkspace({ workspaceName }: { workspaceName: string }) {
  const [open, setOpen] = useState(false);
  const [val, setVal] = useState("");
  const match = val.trim() === workspaceName;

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
      <button
        className="btn-danger"
        type="button"
        onClick={() => {
          setVal("");
          setOpen(true);
        }}
      >
        Delete workspace
      </button>

      {open && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label={`Delete ${workspaceName}`}>
            <h3>Delete {workspaceName}?</h3>
            <p className="muted small">
              This permanently removes the workspace and all of its events, ledger entries, and
              incidents. This cannot be undone.
            </p>
            <label className="modal-label">
              Type <b>{workspaceName}</b> to confirm
            </label>
            <input
              className="modal-input"
              value={val}
              onChange={(e) => setVal(e.target.value)}
              placeholder={workspaceName}
              autoFocus
              autoComplete="off"
            />
            <div className="modal-actions">
              <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <form action={deleteWorkspace}>
                <input type="hidden" name="confirm" value={val} />
                <SubmitButton className="btn-danger" disabled={!match} pendingText="Deleting…">Delete workspace</SubmitButton>
              </form>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
