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
 * Modes:
 *  - Single (default): `value` + `onChange`, or `name` (+`defaultValue`) for a
 *    form field (renders a hidden input so it submits with the surrounding form).
 *  - Multi (`multiple`): `values` + `onValuesChange`. The option with value ""
 *    acts as "clear / all" (selecting it empties the selection); the menu stays
 *    open as you toggle, and an empty selection means "no filter".
 */
export default function Dropdown({
  options,
  value,
  onChange,
  name,
  defaultValue,
  multiple = false,
  values,
  onValuesChange,
  wide = false,
  ariaLabel,
  autoFocus = false,
}: {
  options: DropdownOption[];
  value?: string;
  onChange?: (value: string) => void;
  name?: string;
  defaultValue?: string;
  multiple?: boolean;
  values?: string[];
  onValuesChange?: (values: string[]) => void;
  wide?: boolean;
  ariaLabel?: string;
  autoFocus?: boolean;
}) {
  const [internal, setInternal] = useState(defaultValue ?? options[0]?.value ?? "");
  const selected = value !== undefined ? value : internal;
  const picked = values ?? [];
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const isSelected = (v: string) => (multiple ? (v === "" ? picked.length === 0 : picked.includes(v)) : v === selected);

  const triggerLabel = multiple
    ? picked.length === 0
      ? options.find((o) => o.value === "")?.label ?? ariaLabel ?? "All"
      : picked.length === 1
        ? options.find((o) => o.value === picked[0])?.label ?? picked[0]!
        : `${picked.length} selected`
    : options.find((o) => o.value === selected)?.label ?? options[0]?.label ?? "";

  const selectedIndex = Math.max(0, options.findIndex((o) => isSelected(o.value)));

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
    if (multiple) {
      if (v === "") {
        onValuesChange?.([]); // the "all" row clears the selection
      } else {
        const set = new Set(picked);
        if (set.has(v)) set.delete(v);
        else set.add(v);
        onValuesChange?.([...set]);
      }
      // stay open so several can be toggled in one go
      return;
    }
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
      {name && !multiple && <input type="hidden" name={name} value={selected} />}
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
        <span className="dd-label">{triggerLabel}</span>
        <svg className="dd-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open && (
        <ul className="dropdown-menu" role="listbox" aria-multiselectable={multiple || undefined} tabIndex={-1}>
          {options.map((o, i) => {
            const on = isSelected(o.value);
            return (
              <li
                key={o.value}
                role="option"
                aria-selected={on}
                className={`dropdown-option${i === active ? " active" : ""}${on ? " selected" : ""}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(o.value)}
              >
                {multiple && o.value !== "" && (
                  <span className={`dd-box${on ? " on" : ""}`} aria-hidden="true">
                    {on ? "✓" : ""}
                  </span>
                )}
                <span className="dd-opt-label">{o.label}</span>
                {(!multiple || o.value === "") && on && <span className="dd-check">✓</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
