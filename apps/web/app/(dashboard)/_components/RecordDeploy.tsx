"use client";

import { useState, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { recordDeploy } from "../releases/actions";
import SubmitButton from "@/app/_components/SubmitButton";

export default function RecordDeploy({ environment }: { environment: string }) {
  const [open, setOpen] = useState(false);
  const recorded = useSearchParams().get("recorded");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => { if (recorded) setOpen(false); }, [recorded]);

  return (
    <>
      <div className="head-actions">
        <button type="button" className="btn-primary" onClick={() => setOpen(true)}>Record a deploy</button>
      </div>
      {open && (
        <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Record a deploy">
            <h3>Record a deploy</h3>
            <p className="muted small">
              Marks a release deployed to <strong>{environment}</strong> now. Reconciliation attributes any
              discrepancy spike after it to this release.
            </p>
            <form action={recordDeploy} className="modal-form">
              <label>Release<input className="modal-input" name="release" placeholder="v2.3.0 or a git SHA" autoFocus required /></label>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>Cancel</button>
                <SubmitButton pendingText="Recording…">Record deploy</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
