"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOut } from "@/app/auth-actions";
import WorkspaceSwitcher from "./WorkspaceSwitcher";
import SubmitButton from "@/app/_components/SubmitButton";

function Icon({ name }: { name: string }) {
  const p: Record<string, React.ReactNode> = {
    overview: <><rect x="3" y="3" width="7" height="9" rx="1" /><rect x="14" y="3" width="7" height="5" rx="1" /><rect x="14" y="12" width="7" height="9" rx="1" /><rect x="3" y="16" width="7" height="5" rx="1" /></>,
    incidents: <><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4" /><path d="M12 17h.01" /></>,
    events: <><path d="M3 12h4l2 6 4-14 2 8h6" /></>,
    ledger: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></>,
    releases: <><path d="M4 13l6-6 5 5-6 6H4v-5z" /><circle cx="14" cy="8" r="1.5" /></>,
    subscriptions: <><path d="M21 12a9 9 0 1 1-3-6.7" /><path d="M21 4v5h-5" /><path d="M12 8v4l3 2" /></>,
    integrations: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><path d="M10 6.5h4a3 3 0 0 1 3 3V14" /></>,
    ai: <><path d="M12 3v3M12 18v3M3 12h3M18 12h3" /><rect x="7" y="7" width="10" height="10" rx="3" /><path d="M10 11h.01M14 11h.01" /></>,
    team: <><circle cx="9" cy="8" r="3" /><path d="M3 20a6 6 0 0 1 12 0" /><path d="M16 5a3 3 0 0 1 0 6M21 20a6 6 0 0 0-4-5.65" /></>,
    code: <><path d="M8 6 3 12l5 6M16 6l5 6-5 6M13 4l-2 16" /></>,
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
  { href: "/releases", label: "Releases", icon: "releases" },
  { href: "/subscriptions", label: "Subscriptions", icon: "subscriptions" },
  { href: "/integrations", label: "Integrations", icon: "integrations" },
  { href: "/insights", label: "AI Insights", icon: "ai", soon: true },
  { href: "/team", label: "Team", icon: "team" },
  { href: "/developers", label: "Developers", icon: "code" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

interface WsOption { id: string; name: string; stripe_account_id: string | null }

export default function Sidebar({
  workspaces,
  activeId,
  email,
}: {
  workspaces: WsOption[];
  activeId: string;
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

      <WorkspaceSwitcher workspaces={workspaces} activeId={activeId} />

      <nav className="nav">
        {NAV.map((n) => (
          <Link key={n.href} href={n.href} className={`nav-link${isActive(n.href) ? " active" : ""}`}>
            <Icon name={n.icon} />
            {n.label}
            {n.soon && <span className="soon">soon</span>}
          </Link>
        ))}
      </nav>

      <div className="side-foot">
        <div className="email mono">{email}</div>
        <form action={signOut}>
          <SubmitButton className="signout" pendingText="Signing out…">Sign out</SubmitButton>
        </form>
      </div>
    </aside>
  );
}
