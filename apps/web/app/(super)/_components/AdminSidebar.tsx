"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOut } from "@/app/auth-actions";
import SubmitButton from "@/app/_components/SubmitButton";

function Icon({ name }: { name: string }) {
  const p: Record<string, React.ReactNode> = {
    overview: <><rect x="3" y="3" width="7" height="9" rx="1" /><rect x="14" y="3" width="7" height="5" rx="1" /><rect x="14" y="12" width="7" height="9" rx="1" /><rect x="3" y="16" width="7" height="5" rx="1" /></>,
    customers: <><circle cx="9" cy="8" r="3" /><path d="M3 20a6 6 0 0 1 12 0" /><path d="M16 5a3 3 0 0 1 0 6M21 20a6 6 0 0 0-4-5.65" /></>,
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {p[name]}
    </svg>
  );
}

const NAV = [
  { href: "/admin", label: "Overview", icon: "overview" },
  { href: "/admin/customers", label: "Customers", icon: "customers" },
];

export default function AdminSidebar({ email }: { email: string }) {
  const path = usePathname();
  const isActive = (href: string) => (href === "/admin" ? path === "/admin" : path.startsWith(href));

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark">◈</span>
        <span className="brand-name">fin<span className="dot">·</span>integrity</span>
      </div>
      {/* Distinguish the operator surface from the customer app at a glance. */}
      <div className="run-pill" style={{ margin: "0 0 14px", justifyContent: "center" }}>operator console</div>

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
          <SubmitButton className="signout" pendingText="Signing out…">Sign out</SubmitButton>
        </form>
      </div>
    </aside>
  );
}
