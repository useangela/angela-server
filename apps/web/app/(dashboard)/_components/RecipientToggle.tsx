"use client";

import { setWorkspaceRecipient } from "../settings/actions";

// An admin switch: subscribes/unsubscribes ONE team member from ONE notification
// kind. Submits the opposite of its current state to the admin server action.
export default function RecipientToggle({
  userId,
  kind,
  enabled,
}: {
  userId: string;
  kind: string;
  enabled: boolean;
}) {
  return (
    <form action={setWorkspaceRecipient}>
      <input type="hidden" name="user_id" value={userId} />
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="enabled" value={enabled ? "false" : "true"} />
      <button
        type="submit"
        role="switch"
        aria-checked={enabled}
        aria-label={enabled ? "Turn off" : "Turn on"}
        className={`switch${enabled ? " on" : ""}`}
      />
    </form>
  );
}
