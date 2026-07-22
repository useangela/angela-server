"use client";

import { useState, useRef, useEffect } from "react";

export interface DropdownOption {
  value: string;
  label: string;
}

/**
 * Accessible custom dropdown that replaces the native <select> — its open menu
 * is a real element we position BELOW the trigger, so it never overlaps the
 * control the way the native macOS popup does.
 *
 * Two modes:
 *  - Controlled (filters): pass `value` + `onChange`.
 *  - Form field: pass `name` (+ optional `defaultValue`) — it renders a hidden
 *    input so the selected value submits with the surrounding <form>.
 */
export default function Dropdown({
  options,
  value,
  onChange,
  name,
  defaultValue,
  wide = false,
  ariaLabel,
  autoFocus = false,
}: {
  options: DropdownOption[];
  value?: string;
  onChange?: (value: string) => void;
  name?: string;
  defaultValue?: string;
  wide?: boolean;
  ariaLabel?: string;
  autoFocus?: boolean;
}) {
  const [internal, setInternal] = useState(defaultValue ?? options[0]?.value ?? "");
  const selected = value !== undefined ? value : internal;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const currentLabel = options.find((o) => o.value === selected)?.label ?? options[0]?.label ?? "";
  const selectedIndex = Math.max(0, options.findIndex((o) => o.value === selected));

  useEffect(() => {
    if (!open) return;
    setActive(selectedIndex);
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function choose(v: string) {
    if (value === undefined) setInternal(v);
    onChange?.(v);
    setOpen(false);
    btnRef.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "Escape" || e.key === "Tab") {
      setOpen(false);
      if (e.key === "Escape") btnRef.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(options.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(options.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const o = options[active];
      if (o) choose(o.value);
    }
  }

  return (
    <div className={`dropdown${wide ? " wide" : ""}`} ref={ref}>
      {name && <input type="hidden" name={name} value={selected} />}
      <button
        ref={btnRef}
        type="button"
        className="dropdown-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        autoFocus={autoFocus}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onKeyDown}
      >
        <span className="dd-label">{currentLabel}</span>
        <svg className="dd-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open && (
        <ul className="dropdown-menu" role="listbox" tabIndex={-1}>
          {options.map((o, i) => (
            <li
              key={o.value}
              role="option"
              aria-selected={o.value === selected}
              className={`dropdown-option${i === active ? " active" : ""}${o.value === selected ? " selected" : ""}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(o.value)}
            >
              <span>{o.label}</span>
              {o.value === selected && <span className="dd-check">✓</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
