"use client";

import { useState, useEffect } from "react";
import { useFormState, useFormStatus } from "react-dom";
import { useSearchParams } from "next/navigation";
import { changePassword, type PasswordState } from "../settings/actions";

const MIN_PASSWORD = 8;

/** Separate so useFormStatus can see the enclosing form's pending state. */
function SubmitButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn-primary" disabled={disabled || pending}>
      {pending ? "Changing…" : "Change password"}
    </button>
  );
}

/**
 * Changing a password signs out every other session, so it is not something to
 * land on by accident — it opens in a modal and asks for the current password,
 * which is also what stops a borrowed session from taking the account.
 */
export default function ChangePassword() {
  const [open, setOpen] = useState(false);
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [state, formAction] = useFormState<PasswordState, FormData>(changePassword, {});
  const changed = useSearchParams().get("passwordchanged");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // Success redirects, which is a soft navigation — the dialog would otherwise
  // sit there looking untouched, with its own overlay hiding the confirmation.
  useEffect(() => {
    if (changed) {
      setOpen(false);
      setNext("");
      setConfirm("");
    }
  }, [changed]);

  function close() {
    setOpen(false);
    // Never leave what was typed sitting in memory behind a closed dialog.
    setNext("");
    setConfirm("");
  }

  // Checked here only to answer while typing; the server re-checks all of it,
  // because anything decided in the browser is a suggestion, not a rule.
  const tooShort = next.length > 0 && next.length < MIN_PASSWORD;
  const mismatch = confirm.length > 0 && next !== confirm;

  return (
    <>
      <button className="btn-cancel" type="button" onClick={() => setOpen(true)}>
        Change password
      </button>

      {open && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) close();
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label="Change your password">
            <h3>Change your password</h3>
            <p className="muted small">
              Enter your current password to confirm it&apos;s you. Your other devices will be
              signed out; this one stays signed in.
            </p>
            {/* Inside the dialog: a banner on the page behind would be covered by
                this modal's own overlay.
                Optional chaining is load-bearing — the success path redirects, which
                throws past the return, so this re-renders once with no state at all. */}
            {state?.error && <p className="error" style={{ marginBottom: 12 }}>{state.error}</p>}
            <form action={formAction} className="modal-form">
              <label>
                Current password
                <input
                  className="modal-input"
                  name="current_password"
                  type="password"
                  autoComplete="current-password"
                  required
                  autoFocus
                />
              </label>
              <label>
                New password
                <input
                  className="modal-input"
                  name="new_password"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={MIN_PASSWORD}
                  value={next}
                  onChange={(e) => setNext(e.target.value)}
                />
                {tooShort && <span className="field-error">At least {MIN_PASSWORD} characters.</span>}
              </label>
              <label>
                Confirm new password
                <input
                  className="modal-input"
                  name="confirm_password"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
                {mismatch && <span className="field-error">These don&apos;t match.</span>}
              </label>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={close}>Cancel</button>
                <SubmitButton disabled={tooShort || mismatch || !next} />
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
