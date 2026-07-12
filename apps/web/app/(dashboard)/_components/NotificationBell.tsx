"use client";

import { useState, useRef, useEffect } from "react";
import Link from "next/link";

interface Note {
  id: string;
  severity: string;
  subject: string | null;
  message: string;
}

const READ_KEY = "notif_read";

export default function NotificationBell({ items }: { items: Note[] }) {
  const [open, setOpen] = useState(false);
  const [readIds, setReadIds] = useState<Set<string>>(new Set());
  const [hydrated, setHydrated] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(READ_KEY) ?? "[]") as string[];
      setReadIds(new Set(stored));
    } catch {
      /* ignore */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Before hydration show the server count; after, subtract what's been seen.
  const unread = hydrated ? items.filter((i) => !readIds.has(i.id)).length : items.length;

  const onToggle = () => {
    setOpen((o) => {
      const next = !o;
      if (next) {
        // Opening = marking current notifications as read.
        const all = new Set(items.map((i) => i.id));
        setReadIds(all);
        try {
          localStorage.setItem(READ_KEY, JSON.stringify([...all]));
        } catch {
          /* ignore */
        }
      }
      return next;
    });
  };

  return (
    <div className="bell-wrap" ref={ref}>
      <button className="bell" onClick={onToggle} aria-label="Notifications">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {unread > 0 && <span className="bell-badge">{unread}</span>}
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
