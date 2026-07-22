"use client";

import { useRouter, useSearchParams, usePathname } from "next/navigation";
import Dropdown from "@/app/(dashboard)/_components/Dropdown";
import { multi } from "@/lib/filters";

// Env scope selector — lists the environments actually seen across customers
// (auto-discovered), plus "All". Defaults to All. Preserves other query params.
export default function EnvScope({ envs }: { envs: string[] }) {
  const router = useRouter();
  const sp = useSearchParams();
  const path = usePathname();
  return (
    <Dropdown
      multiple
      ariaLabel="Environment scope"
      values={multi(sp.get("env"))}
      onValuesChange={(vs) => {
        const p = new URLSearchParams(sp.toString());
        if (vs.length) p.set("env", vs.join(","));
        else p.delete("env");
        router.push(`${path}?${p.toString()}`);
      }}
      options={[{ value: "", label: "All environments" }, ...envs.map((slug) => ({ value: slug, label: slug }))]}
    />
  );
}
