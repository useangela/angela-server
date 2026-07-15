"use client";

import { useRef } from "react";
import { changeRole } from "../team/actions";

// Inline role change. No Owner option — there is exactly one owner per
// workspace, fixed at creation (and 0014 enforces it in the database).
export default function RoleSelect({
  userId,
  role,
  disabled = false,
}: {
  userId: string;
  role: string;
  disabled?: boolean;
}) {
  const formRef = useRef<HTMLFormElement>(null);

  // An owner's role is immutable — render it as plain text, not a control.
  if (role === "owner" || disabled) {
    return <span style={{ textTransform: "capitalize" }}>{role}</span>;
  }

  return (
    <form action={changeRole} ref={formRef}>
      <input type="hidden" name="user_id" value={userId} />
      <select
        name="role"
        defaultValue={role}
        className="filter-select"
        style={{ padding: "5px 9px", fontSize: 12.5 }}
        onChange={() => formRef.current?.requestSubmit()}
        aria-label="Change role"
      >
        <option value="viewer">Viewer</option>
        <option value="member">Member</option>
        <option value="admin">Admin</option>
      </select>
    </form>
  );
}
