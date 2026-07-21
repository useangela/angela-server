"use client";

import { useState, useEffect } from "react";
import { useFormStatus } from "react-dom";
import { useSearchParams } from "next/navigation";
import { createApiKey } from "../developers/actions";

// Disabled + "Creating…" while the action runs, so a second click can't create a
// second key (useFormStatus reads the enclosing form's pending state).
function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn-primary" disabled={pending}>
      {pending ? "Creating…" : "Create key"}
    </button>
  );
}

export default function CreateKey({
  envs,
  activeEnv,
}: {
  envs: { slug: string; name: string }[];
  activeEnv: string;
}) {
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
                <select className="modal-input" name="kind" defaultValue="secret">
                  <option value="secret">Secret — backend, ingests events</option>
                  <option value="publishable">Publishable — browser, breadcrumbs only</option>
                </select>
              </label>
              <label>
                Environment
                <select className="modal-input" name="env_slug" defaultValue={activeEnv}>
                  {envs.map((e) => (
                    <option key={e.slug} value={e.slug}>{e.name}</option>
                  ))}
                </select>
              </label>
              <p className="muted small" style={{ margin: 0 }}>
                Everything this key sends is stamped with that environment — a test key can never
                write to production.
              </p>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>Cancel</button>
                <SubmitButton />
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
