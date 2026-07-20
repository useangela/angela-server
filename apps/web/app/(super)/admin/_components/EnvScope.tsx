"use client";

import { useRouter, useSearchParams, usePathname } from "next/navigation";

// Env scope selector — defaults to production (test activity is noise for
// oversight). Preserves any other query params (search/sort/status).
export default function EnvScope() {
  const router = useRouter();
  const sp = useSearchParams();
  const path = usePathname();
  return (
    <select
      className="filter-select"
      value={sp.get("env") ?? "production"}
      onChange={(e) => {
        const p = new URLSearchParams(sp.toString());
        p.set("env", e.target.value);
        router.push(`${path}?${p.toString()}`);
      }}
    >
      <option value="production">Production</option>
      <option value="test">Test</option>
      <option value="all">All environments</option>
    </select>
  );
}
