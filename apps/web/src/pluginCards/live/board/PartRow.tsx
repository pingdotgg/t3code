import type { PluginInitiativePart } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import {
  failedCheckCount,
  failedPhase,
  formatCost,
  mergeRequestLabel,
  phaseNameWithoutNumber,
  phaseSummary,
} from "./board.logic";
import { PART_STATUS_LOOK, PHASE_SEGMENT_CLASS, PHASE_STATE_LOOK } from "./boardLook";

export function usePartStatusText(): (part: PluginInitiativePart) => string {
  const gt = useGT();
  return (part) => {
    switch (part.status) {
      case "planned":
        return gt("Planned");
      case "briefed":
        return gt("Briefed");
      case "specced":
        return part.phases.length === 0
          ? gt("Spec written")
          : gt("Spec written · {count, plural, one {# phase} other {# phases}}", {
              count: part.phases.length,
            });
      case "queued":
        return gt("Up next");
      case "running": {
        const { current, total } = phaseSummary(part.phases);
        if (current === null) return gt("Running");
        const name = phaseNameWithoutNumber(current.phase.name, current.index);
        const where =
          name === ""
            ? gt("Phase {index} of {total}", { index: current.index, total })
            : gt("Phase {index} of {total} · {name}", { index: current.index, total, name });
        const failed = failedPhase(part.phases);
        if (failed === null) return where;
        return failed.index === current.index
          ? gt("{where} failed", { where })
          : gt("{where} · phase {failed} failed", { where, failed: failed.index });
      }
      case "gating":
        return gt("Running the gate");
      case "gate-fail": {
        const count = failedCheckCount(part.gate);
        const attempt = phaseSummary(part.phases).attempt;
        const failure =
          count === 0
            ? gt("Gate failed")
            : gt("{count, plural, =1 {One gate check failing} other {# gate checks failing}}", {
                count,
              });
        return attempt !== null && attempt >= 2
          ? gt("{failure} · attempt {attempt}", { failure, attempt })
          : failure;
      }
      case "gate-pass":
        return gt("Gate passed");
      case "mr-open":
        return gt("MR open");
      case "merged":
        return gt("Merged");
    }
  };
}

function PartMergeRequest({ part }: { readonly part: PluginInitiativePart }) {
  const gt = useGT();
  const { mergeRequest, status } = part;
  if (mergeRequest !== null) {
    const label = mergeRequestLabel(mergeRequest);
    return mergeRequest.url ? (
      <a
        href={mergeRequest.url}
        target="_blank"
        rel="noreferrer"
        className="relative truncate text-xs text-info-foreground hover:underline"
      >
        {label}
      </a>
    ) : (
      <span className="truncate text-xs text-muted-foreground group-hover/part-row:text-foreground/80">
        {label}
      </span>
    );
  }
  return (
    <span className="truncate text-xs text-muted-foreground group-hover/part-row:text-foreground/80">
      {status === "running" || status === "gating" || status === "gate-fail"
        ? gt("MR after gate")
        : null}
    </span>
  );
}

export function PartRow({
  part,
  now,
  onOpen,
}: {
  readonly part: PluginInitiativePart;
  readonly now: string;
  readonly onOpen: (partId: string) => void;
}) {
  const gt = useGT();
  const status = usePartStatusText()(part);
  const [mountedStatus] = useState(part.status);
  const [statusChanged, setStatusChanged] = useState(false);
  const animate = statusChanged || part.status !== mountedStatus;
  if (animate && !statusChanged) setStatusChanged(true);

  const title = part.title || part.id;
  const { done, total } = phaseSummary(part.phases);
  const phaseFailed = failedPhase(part.phases) !== null;
  const failing = part.status === "gate-fail" || phaseFailed;
  const { icon: StatusIcon, className: iconColor } =
    part.status === "running" && phaseFailed
      ? PHASE_STATE_LOOK.failed
      : PART_STATUS_LOOK[part.status];
  const cost = formatCost(part.cost);
  const age =
    part.lastEventAt === null ? "" : formatElapsedDurationLabel(part.lastEventAt, Date.parse(now));
  const ageText = age === "just now" ? gt("just now") : age;

  return (
    <div
      role="group"
      aria-label={gt("{part}, {status}", { part: title, status })}
      className="group/part-row relative isolate grid h-9 grid-cols-[16px_minmax(0,1fr)_minmax(0,1.15fr)_64px_84px_88px] items-center gap-x-2.5 rounded-md px-2.5 hover:bg-accent max-sm:grid-cols-[16px_minmax(0,1fr)_64px_72px]"
    >
      <StatusIcon
        key={part.status}
        aria-hidden
        className={cn(
          "size-4",
          iconColor,
          animate &&
            "transition-[opacity,scale] duration-150 ease-out motion-safe:starting:opacity-0 motion-safe:starting:scale-50 motion-reduce:transition-none",
        )}
      />
      <button
        type="button"
        aria-label={gt("{title}, {status}. Open details", { title, status })}
        className="flex min-w-0 items-center gap-1.5 text-start text-sm text-foreground/90 outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        onClick={(event) => {
          // Safari does not focus buttons on click, so the sheet needs an explicit return target.
          event.currentTarget.focus({ preventScroll: true });
          onOpen(part.id);
        }}
      >
        <span className="truncate">{title}</span>
        {failing ? (
          <span className="shrink-0 text-xs text-destructive-foreground sm:hidden">
            {gt("Failed")}
          </span>
        ) : null}
      </button>
      {failing ? (
        <Badge
          variant="error"
          className="pointer-events-none max-w-full justify-self-start max-sm:hidden"
        >
          <span className="truncate">{status}</span>
        </Badge>
      ) : (
        <span className="truncate text-xs text-muted-foreground group-hover/part-row:text-foreground/80 max-sm:hidden">
          {status}
        </span>
      )}
      {total === 0 ? (
        <span aria-hidden />
      ) : (
        <div
          role="img"
          aria-label={gt("{done} of {total} phases done", { done, total })}
          className="flex items-center gap-1.5"
        >
          <div className="flex w-16 min-w-0 gap-0.5">
            {part.phases.map(({ id, state }) => (
              <span
                key={id}
                className={cn(
                  "h-1 max-w-[9px] min-w-0 flex-1 rounded-full transition-colors duration-300 ease-out motion-reduce:transition-none",
                  PHASE_SEGMENT_CLASS[state],
                )}
              />
            ))}
          </div>
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground group-hover/part-row:text-foreground/80">
            {gt("{done}/{total}", { done, total })}
          </span>
        </div>
      )}
      <PartMergeRequest part={part} />
      <span className="truncate text-end text-xs tabular-nums text-muted-foreground group-hover/part-row:text-foreground/80 max-sm:hidden">
        {cost && ageText ? gt("{cost} · {age}", { cost, age: ageText }) : cost || ageText}
      </span>
      {animate ? (
        <span
          key={`tint-${part.status}`}
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 rounded-md bg-accent opacity-0 transition-opacity duration-1000 ease-out starting:opacity-100 motion-reduce:hidden"
        />
      ) : null}
    </div>
  );
}
