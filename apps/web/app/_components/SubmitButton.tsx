"use client";

import { useFormStatus } from "react-dom";

/**
 * Submit button that disables itself and shows a pending label while its form's
 * server action runs — one place for the "no double-submit / show processing"
 * behaviour every action form needs. `useFormStatus` reads the enclosing form's
 * pending state, so this must live inside a `<form>`.
 *
 *   <form action={doThing}><SubmitButton pendingText="Saving…">Save</SubmitButton></form>
 */
export default function SubmitButton({
  children,
  pendingText = "Processing…",
  className = "btn-primary",
  disabled,
  ...rest
}: {
  children: React.ReactNode;
  /** Label shown while submitting. Defaults to "Processing…". */
  pendingText?: React.ReactNode;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const { pending } = useFormStatus();
  return (
    <button
      {...rest}
      type="submit"
      className={className}
      disabled={pending || disabled}
      aria-busy={pending || undefined}
    >
      {pending ? pendingText : children}
    </button>
  );
}
