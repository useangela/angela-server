"use client";

import { useState, useRef, useEffect } from "react";
import Link from "next/link";

interface Note {
  id: string;
  severity: string;
  subject: string | null;
  message: string;
}

export default function NotificationBell({ items }: { items: Note[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <div className="bell-wrap" ref={ref}>
      <button className="bell" onClick={() => setOpen((o) => !o)} aria-label="Notifications">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {items.length > 0 && <span className="bell-badge">{items.length}</span>}
      </button>

      {open && (
        <div className="bell-menu">
          <div className="bell-head">
            <span>Notifications</span>
            <Link href="/incidents" onClick={() => setOpen(false)}>View all</Link>
          </div>
          {items.length === 0 ? (
            <div className="bell-empty">You&apos;re all caught up 🎉</div>
          ) : (
            items.map((n) => (
              <Link key={n.id} href="/incidents" className="bell-item" onClick={() => setOpen(false)}>
                <span className={`sev-dot sev-dot-${n.severity}`} />
                <span className="bell-text">
                  <span className="bell-msg">{n.message}</span>
                  <span className="bell-sub mono">{n.subject}</span>
                </span>
              </Link>
            ))
          )}
        </div>
      )}
    </div>
  );
}
