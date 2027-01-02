import { SIDEBAR_USAGE_PROVIDER_DRIVERS } from "@t3tools/client-runtime/state/sidebar-usage";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { useState } from "react";

import type { SidebarUsageProviderRow } from "@t3tools/client-runtime/state/sidebar-usage";
import { Button } from "../ui/button";

const PROVIDER_LABELS: Record<(typeof SIDEBAR_USAGE_PROVIDER_DRIVERS)[number], string | Msg> = {
  codex: msg("OpenAI Codex"),
  claudeAgent: msg("Claude Code"),
  grok: msg("Grok Build"),
  antigravity: msg("Google Antigravity"),
  opencode: msg("OpenCode Go"),
  muse: msg("Meta Muse Code"),
};

export function SidebarUsageWidget(props: {
  readonly rows: readonly SidebarUsageProviderRow[];
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(true);
  if (props.rows.length === 0) return null;

  return (
    <div className="mb-2 min-w-0 px-1">
      <div className="bg-sidebar rounded-md border border-sidebar-border px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 min-w-0 flex-1 justify-start"
            onClick={props.onOpen}
          >
            {props.rows.some((row) => row.driver === "codex") && props.rows.length === 1
              ? gt`Codex Usage`
              : gt`Usage`}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label={expanded ? gt`Hide usage bars` : gt`Show usage bars`}
            aria-expanded={expanded}
            aria-controls="sidebar-provider-usage-bars"
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
          </Button>
        </div>
        {expanded ? (
          <div id="sidebar-provider-usage-bars" className="px-1 pb-1">
            {props.rows.map((row) => (
              <div key={row.key} className="mt-1.5 first:mt-1">
                <button
                  type="button"
                  onClick={props.onOpen}
                  className="text-left text-xs font-medium hover:underline"
                >
                  {m(PROVIDER_LABELS[row.driver])}
                  <span className="text-muted-foreground font-normal">{` · ${row.environmentLabel}`}</span>
                </button>
                <QuotaProgress label={gt`5-hour`} window={row.session} />
                <QuotaProgress label={gt`Weekly`} window={row.weekly} />
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function QuotaProgress({
  label,
  window,
}: {
  readonly label: string;
  readonly window: SidebarUsageProviderRow["session"];
}) {
  const gt = useGT();
  if (window === null) return null;
  const used = Math.max(0, Math.min(100, window.usedPercent));
  const remaining = 100 - used;
  return (
    <div className="mt-1.5">
      <div className="text-muted-foreground flex items-center justify-between gap-2 text-2xs tabular-nums">
        <span>{label}</span>
        <span>{gt`${Math.round(used)}% used · ${Math.round(remaining)}% left`}</span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(used)}
        className="mt-1 h-1.5 overflow-hidden rounded-full"
        style={{
          background: `linear-gradient(to right, #38b99a 0%, #38b99a ${remaining}%, #e16a63 ${remaining}%, #e16a63 100%)`,
        }}
      />
    </div>
  );
}
