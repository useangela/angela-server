"use client";

import { useRouter, useSearchParams, usePathname } from "next/navigation";

// Env scope selector — lists the environments actually seen across customers
// (auto-discovered), plus "All". Defaults to All. Preserves other query params.
export default function EnvScope({ envs }: { envs: string[] }) {
  const router = useRouter();
  const sp = useSearchParams();
  const path = usePathname();
  return (
    <select
      className="filter-select"
      value={sp.get("env") ?? "all"}
      onChange={(e) => {
        const p = new URLSearchParams(sp.toString());
        p.set("env", e.target.value);
        router.push(`${path}?${p.toString()}`);
      }}
    >
      <option value="all">All environments</option>
      {envs.map((slug) => (
        <option key={slug} value={slug}>{slug}</option>
      ))}
    </select>
  );
}
