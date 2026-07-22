"use client";

import { useState, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { createApiKey } from "../developers/actions";
import SubmitButton from "@/app/_components/SubmitButton";
import Dropdown from "./Dropdown";

export default function CreateKey() {
  const [open, setOpen] = useState(false);
  const created = useSearchParams().get("created");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // The create action redirects with a fresh ?created=<ts>; when that changes,
  // creation succeeded — close the modal so the revealed key isn't hidden behind it.
  useEffect(() => {
    if (created) setOpen(false);
  }, [created]);

  return (
    <>
      <div className="head-actions">
        <button type="button" className="btn-primary" onClick={() => setOpen(true)}>
          Create key
        </button>
      </div>

      {open && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label="Create an API key">
            <h3>Create an API key</h3>
            <p className="muted small">
              The key is shown once, right after it&apos;s created — copy it then.
            </p>
            <form action={createApiKey} className="modal-form">
              <label>
                Name
                <input className="modal-input" name="name" type="text" placeholder="prod backend" autoFocus />
              </label>
              <label>
                Type
                <Dropdown
                  wide
                  name="kind"
                  defaultValue="secret"
                  ariaLabel="Key type"
                  options={[
                    { value: "secret", label: "Secret — backend, ingests events" },
                    { value: "publishable", label: "Publishable — browser, breadcrumbs only" },
                  ]}
                />
              </label>
              <p className="muted small" style={{ margin: 0 }}>
                Environments are set per event by your code (the SDK&apos;s <code>environment</code>{" "}
                tag) and show up here automatically — keys aren&apos;t tied to one.
              </p>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>Cancel</button>
                <SubmitButton pendingText="Creating…">Create key</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
