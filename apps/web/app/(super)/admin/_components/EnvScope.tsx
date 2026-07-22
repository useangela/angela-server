"use client";

import { useRouter, useSearchParams, usePathname } from "next/navigation";
import Dropdown from "@/app/(dashboard)/_components/Dropdown";

// Env scope selector — lists the environments actually seen across customers
// (auto-discovered), plus "All". Defaults to All. Preserves other query params.
export default function EnvScope({ envs }: { envs: string[] }) {
  const router = useRouter();
  const sp = useSearchParams();
  const path = usePathname();
  return (
    <Dropdown
      ariaLabel="Environment scope"
      value={sp.get("env") ?? "all"}
      onChange={(v) => {
        const p = new URLSearchParams(sp.toString());
        p.set("env", v);
        router.push(`${path}?${p.toString()}`);
      }}
      options={[{ value: "all", label: "All environments" }, ...envs.map((slug) => ({ value: slug, label: slug }))]}
    />
  );
}
