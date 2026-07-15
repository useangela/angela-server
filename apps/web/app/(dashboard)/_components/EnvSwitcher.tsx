"use client";

import { usePathname } from "next/navigation";
import type { WorkspaceEnvironment } from "@/lib/workspace";

// Environment tabs. Production is visually distinct so you always know when
// you're looking at real money.
export default function EnvSwitcher({
  envs,
  active,
}: {
  envs: WorkspaceEnvironment[];
  active: string;
}) {
  const pathname = usePathname() || "/";
  if (envs.length <= 1) return null;

  return (
    <div className="env-switch" role="group" aria-label="Environment">
      {envs.map((e) => {
        const on = e.slug === active;
        const isProd = e.slug === "production";
        return (
          <a
            key={e.slug}
            href={`/api/environment/switch?slug=${encodeURIComponent(e.slug)}&back=${encodeURIComponent(pathname)}`}
            className={`env-chip${on ? " on" : ""}${isProd ? " prod" : ""}`}
            aria-current={on ? "true" : undefined}
            title={`Switch to ${e.name}`}
          >
            {e.name}
          </a>
        );
      })}
    </div>
  );
}
