"use client";

import { useRef } from "react";
import { setNotificationPref } from "../settings/actions";

// A real switch: submits the opposite of its current state to the server action.
export default function NotifyToggle({ kind, enabled }: { kind: string; enabled: boolean }) {
  const formRef = useRef<HTMLFormElement>(null);
  return (
    <form action={setNotificationPref} ref={formRef}>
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
