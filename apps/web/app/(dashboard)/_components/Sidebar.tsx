"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOut } from "@/app/auth-actions";

function Icon({ name }: { name: string }) {
  const p: Record<string, React.ReactNode> = {
    overview: <><rect x="3" y="3" width="7" height="9" rx="1" /><rect x="14" y="3" width="7" height="5" rx="1" /><rect x="14" y="12" width="7" height="9" rx="1" /><rect x="3" y="16" width="7" height="5" rx="1" /></>,
    incidents: <><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4" /><path d="M12 17h.01" /></>,
    events: <><path d="M3 12h4l2 6 4-14 2 8h6" /></>,
    ledger: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" /></>,
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {p[name]}
    </svg>
  );
}

const NAV = [
  { href: "/", label: "Overview", icon: "overview" },
  { href: "/incidents", label: "Incidents", icon: "incidents" },
  { href: "/events", label: "Events", icon: "events" },
  { href: "/ledger", label: "Ledger", icon: "ledger" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

export default function Sidebar({
  workspaceName,
  stripeAccount,
  email,
}: {
  workspaceName: string;
  stripeAccount: string | null;
  email: string;
}) {
  const path = usePathname();
  const isActive = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark">◈</span>
        <span className="brand-name">fin<span className="dot">·</span>integrity</span>
      </div>

      <div className="ws">
        <div className="ws-name">{workspaceName}</div>
        <div className="ws-acct mono">{stripeAccount ?? "no account"}</div>
      </div>

      <nav className="nav">
        {NAV.map((n) => (
          <Link key={n.href} href={n.href} className={`nav-link${isActive(n.href) ? " active" : ""}`}>
            <Icon name={n.icon} />
            {n.label}
          </Link>
        ))}
      </nav>

      <div className="side-foot">
        <div className="email mono">{email}</div>
        <form action={signOut}>
          <button className="signout" type="submit">Sign out</button>
        </form>
      </div>
    </aside>
  );
}
