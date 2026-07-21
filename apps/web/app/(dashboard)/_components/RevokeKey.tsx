"use client";

import { useState, useEffect } from "react";
import { revokeApiKey } from "../developers/actions";
import SubmitButton from "@/app/_components/SubmitButton";

// Revoking a key instantly breaks every integration using it, so it must never
// happen on a stray click — confirm first.
export default function RevokeKey({
  id,
  name,
  masked,
  kind,
}: {
  id: string;
  name: string;
  masked: string;
  kind: string;
}) {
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
        Revoke
      </button>

      {open && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label={`Revoke ${name}`}>
            <h3>Revoke this key?</h3>
            <p className="muted small">
              Any {kind === "publishable" ? "browser code" : "backend"} still using{" "}
              <span className="idcode">{masked}</span>
              {name ? <> (<b>{name}</b>)</> : null} will stop sending events immediately. This cannot
              be undone — you&apos;ll need to create a new key.
            </p>
            <div className="modal-actions">
              <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <form action={revokeApiKey}>
                <input type="hidden" name="id" value={id} />
                <SubmitButton className="btn-danger" pendingText="Revoking…">Revoke key</SubmitButton>
              </form>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
