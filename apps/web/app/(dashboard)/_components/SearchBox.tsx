"use client";

import { useRouter } from "next/navigation";

// The query input on the search page itself.
export default function SearchBox({ initial }: { initial: string }) {
  const router = useRouter();
  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const q = String(new FormData(e.currentTarget).get("q") ?? "").trim();
    router.push(q ? `/search?q=${encodeURIComponent(q)}` : "/search");
  }
  return (
    <form onSubmit={onSubmit} style={{ marginBottom: 16 }}>
      <input
        name="q"
        defaultValue={initial}
        className="filter-input"
        style={{ fontFamily: "var(--mono)", fontSize: 13 }}
        placeholder="type:payment amount:>5000 after:2026-07-01"
        autoFocus
        autoComplete="off"
        spellCheck={false}
      />
    </form>
  );
}
