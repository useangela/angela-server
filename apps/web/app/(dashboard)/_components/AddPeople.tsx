"use client";

import { useState, useEffect } from "react";
import { inviteTeammate, createUser } from "../team/actions";
import SubmitButton from "@/app/_components/SubmitButton";
import Dropdown from "./Dropdown";

type Which = null | "invite" | "create";

export default function AddPeople() {
  const [open, setOpen] = useState<Which>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const close = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) setOpen(null);
  };

  return (
    <>
      <div className="head-actions">
        <button type="button" className="btn-cancel" onClick={() => setOpen("invite")}>
          Invite by email
        </button>
        <button type="button" className="btn-primary" onClick={() => setOpen("create")}>
          Create user
        </button>
      </div>

      {open === "invite" && (
        <div className="modal-overlay" onClick={close}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Invite by email">
            <h3>Invite by email</h3>
            <p className="muted small">
              They&apos;ll get an email and set their own password — the safer default, and it proves
              they own the address.
            </p>
            <form action={inviteTeammate} className="modal-form">
              <label>
                Email
                <input className="modal-input" name="email" type="email" placeholder="teammate@company.com" required autoFocus />
              </label>
              <label>
                Role
                <Dropdown
                  wide
                  name="role"
                  defaultValue="member"
                  ariaLabel="Role"
                  options={[
                    { value: "viewer", label: "Viewer — read only" },
                    { value: "member", label: "Member — can triage incidents" },
                    { value: "admin", label: "Admin — can manage keys and people" },
                  ]}
                />
              </label>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setOpen(null)}>Cancel</button>
                <SubmitButton pendingText="Sending…">Send invite</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}

      {open === "create" && (
        <div className="modal-overlay" onClick={close}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Create a user">
            <h3>Create a user</h3>
            <p className="muted small">
              Creates the account immediately with the password you set, email pre-confirmed. You
              will know their password and their address is never verified — prefer an invite unless
              you&apos;re provisioning deliberately.
            </p>
            <form action={createUser} className="modal-form">
              <label>
                Full name
                <input className="modal-input" name="name" type="text" placeholder="Casey Reviewer" autoFocus />
              </label>
              <label>
                Email
                <input className="modal-input" name="email" type="email" placeholder="person@company.com" required />
              </label>
              <label>
                Temporary password
                <input className="modal-input" name="password" type="password" required minLength={8} autoComplete="new-password" />
              </label>
              <label>
                Role
                <Dropdown
                  wide
                  name="role"
                  defaultValue="member"
                  ariaLabel="Role"
                  options={[
                    { value: "viewer", label: "Viewer — read only" },
                    { value: "member", label: "Member — can triage incidents" },
                    { value: "admin", label: "Admin — can manage keys and people" },
                  ]}
                />
              </label>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setOpen(null)}>Cancel</button>
                <SubmitButton pendingText="Creating…">Create user</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
