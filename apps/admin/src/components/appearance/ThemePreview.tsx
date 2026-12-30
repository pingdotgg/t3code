import { ArrowUpIcon, FolderIcon } from "lucide-react";
import { useState } from "react";

import type { ThemeColors } from "../../lib/sharedThemes";

const THREADS = ["Fix the login redirect", "Add usage charts", "Upgrade the toolchain"];

/** CabriCode in miniature, in the colors being chosen. The threads and the composer respond. */
export function ThemePreview({ colors: c }: { readonly colors: ThemeColors }) {
  const [selected, setSelected] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);
  return (
    <div
      role="group"
      aria-label="Theme preview"
      className="flex h-72 overflow-hidden rounded-lg border text-xs"
      style={{ backgroundColor: c.canvas, borderColor: c.border, color: c.text }}
    >
      <div
        className="flex w-2/5 max-w-44 shrink-0 flex-col gap-0.5 border-r p-2"
        style={{ backgroundColor: c.sidebar, borderColor: c.sidebarBorder }}
      >
        <span
          className="flex items-center gap-1.5 px-1.5 py-1 font-medium"
          style={{ color: c.sidebarMutedForeground }}
        >
          <FolderIcon aria-hidden className="size-3" /> acme/web
        </span>
        {THREADS.map((title, index) => (
          <button
            key={title}
            type="button"
            aria-pressed={index === selected}
            onClick={() => setSelected(index)}
            onPointerEnter={() => setHovered(index)}
            onPointerLeave={() => setHovered(null)}
            className="cursor-pointer truncate rounded-md px-1.5 py-1.5 text-left outline-none focus-visible:ring-2"
            style={{
              color: c.sidebarForeground,
              backgroundColor:
                index === selected
                  ? c.sidebarRowSelected
                  : index === hovered
                    ? c.sidebarRowHover
                    : "transparent",
              ["--tw-ring-color" as string]: c.focus,
            }}
          >
            {title}
          </button>
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          className="truncate border-b px-3 py-2 font-medium"
          style={{
            backgroundColor: c.toolbar,
            borderColor: c.toolbarBorder,
            color: c.toolbarForeground,
          }}
        >
          {THREADS[selected]}
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-3">
          <span
            className="self-end rounded-lg px-2.5 py-1.5"
            style={{ backgroundColor: c.messageSurface, color: c.messageForeground }}
          >
            Can you take a look?
          </span>
          <span>Done. The tests pass.</span>
          <span style={{ color: c.textMuted }}>Edited 2 files</span>
          <code
            className="truncate rounded-md px-2 py-1.5 font-mono"
            style={{ backgroundColor: c.codeBackground, color: c.codeForeground }}
          >
            return redirect(&quot;/home&quot;);
          </code>
          <span className="flex flex-wrap gap-1.5">
            <span
              className="rounded-sm px-1.5 py-0.5"
              style={{ backgroundColor: c.warningSurface, color: c.warningForeground }}
            >
              Needs review
            </span>
            <span
              className="rounded-sm px-1.5 py-0.5"
              style={{ backgroundColor: c.accent, color: c.accentForeground }}
            >
              Accent
            </span>
          </span>
        </div>
        <div
          className="m-2 mt-0 flex items-center gap-2 rounded-lg border py-1.5 pr-1.5 pl-2.5"
          style={{ backgroundColor: c.surface, borderColor: c.input }}
        >
          <span className="min-w-0 flex-1 truncate" style={{ color: c.placeholder }}>
            Ask for a change…
          </span>
          <span
            className="flex size-6 shrink-0 items-center justify-center rounded-md"
            style={{ backgroundColor: c.messageAction, color: c.messageActionForeground }}
          >
            <ArrowUpIcon aria-hidden className="size-3.5" />
          </span>
        </div>
      </div>
    </div>
  );
}
