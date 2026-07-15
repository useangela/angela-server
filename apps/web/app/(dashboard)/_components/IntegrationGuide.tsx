"use client";

import { useState } from "react";

export interface StackSnippets {
  id: string;
  label: string;
  installHtml: string;
  codeHtml: string;
}

// All stacks are highlighted server-side and passed in, so switching tabs is
// instant and costs no client-side highlighting.
export default function IntegrationGuide({ stacks }: { stacks: StackSnippets[] }) {
  const [active, setActive] = useState(stacks[0]?.id ?? "node");
  const cur = stacks.find((s) => s.id === active) ?? stacks[0];
  if (!cur) return null;

  return (
    <>
      <div className="stack-tabs" role="tablist" aria-label="Choose your stack">
        {stacks.map((s) => (
          <button
            key={s.id}
            role="tab"
            type="button"
            aria-selected={s.id === active}
            className={`stack-tab${s.id === active ? " on" : ""}`}
            onClick={() => setActive(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>

      <div className="guide-step"><span className="guide-n">1</span> Install the SDK</div>
      <div className="codeblock" dangerouslySetInnerHTML={{ __html: cur.installHtml }} />

      <div className="guide-step"><span className="guide-n">2</span> Capture both sides</div>
      <div className="codeblock" dangerouslySetInnerHTML={{ __html: cur.codeHtml }} />
    </>
  );
}
