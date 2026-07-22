"use client";

import { useState, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { uploadLedger } from "../ledger/actions";
import SubmitButton from "@/app/_components/SubmitButton";

export default function UploadLedger({ environment }: { environment: string }) {
  const [open, setOpen] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const uploaded = useSearchParams().get("uploaded");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // The action redirects with a fresh ?uploaded=<ts> on success; close the modal.
  useEffect(() => {
    if (uploaded) {
      setOpen(false);
      setFileName(null);
    }
  }, [uploaded]);

  return (
    <>
      <div className="head-actions">
        <button type="button" className="btn-primary" onClick={() => setOpen(true)}>
          Upload CSV
        </button>
      </div>

      {open && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label="Upload a ledger CSV">
            <h3>Upload ledger CSV</h3>
            <p className="muted small">
              Entries import into the <strong>{environment}</strong> environment — the one you&apos;re
              viewing. Expected columns: <code>external_ref</code>, <code>entry_type</code>,{" "}
              <code>amount_minor</code>, <code>currency</code>, <code>occurred_at</code>.
            </p>
            <form action={uploadLedger} className="modal-form">
              <label className="file-field">
                <input
                  type="file"
                  name="file"
                  accept=".csv,text/csv"
                  required
                  onChange={(e) => setFileName(e.target.files?.[0]?.name ?? null)}
                />
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14 3v4a1 1 0 0 0 1 1h4" />
                  <path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2z" />
                  <path d="M12 18v-6M9 15l3-3 3 3" />
                </svg>
                <span className={`file-name${fileName ? "" : " empty"}`}>
                  {fileName ?? "Choose a .csv file…"}
                </span>
              </label>
              <p className="muted small" style={{ margin: 0 }}>
                Re-uploading a file with the same name replaces the rows from its earlier import.
                Importing runs in the background — entries appear here shortly after.
              </p>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <SubmitButton pendingText="Uploading…">Upload</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
