import type { OrchestrationV2CommandSummaryChip } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";

import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { Badge } from "../../ui/badge";
import { COMMAND_MARK_ICONS } from "./commandMark";
import {
  formatCommandSeconds,
  type CommandRowVariant,
  type CommandSummaryRowModel,
} from "./commandSummary.logic";

type Gt = ReturnType<typeof useGT>;
type BadgeVariant = NonNullable<ComponentProps<typeof Badge>["variant"]>;

export interface CommandSummaryText {
  readonly title: string;
  readonly chips: ReadonlyArray<{ readonly text: string; readonly variant: BadgeVariant }>;
  /** Title plus chip texts, for the row's accessible name. */
  readonly label: string;
}

function recallTitle(gt: Gt, tense: CommandSummaryRowModel["title"]["tense"], query?: string) {
  switch (tense) {
    case "present":
      return query
        ? gt("Searching past sessions for “{query}”…", { query })
        : gt("Searching past sessions…");
    case "past":
      return query
        ? gt("Searched past sessions for “{query}”", { query })
        : gt("Searched past sessions");
    case "failed":
      return query
        ? gt("Couldn't search past sessions for “{query}”", { query })
        : gt("Couldn't search past sessions");
  }
}

function reviewTitle(gt: Gt, tense: CommandSummaryRowModel["title"]["tense"], ref?: string) {
  switch (tense) {
    case "present":
      return ref ? gt("Reading review on {ref}…", { ref }) : gt("Reading review…");
    case "past":
      return ref ? gt("Read review on {ref}", { ref }) : gt("Read review");
    case "failed":
      return ref ? gt("Couldn't read review on {ref}", { ref }) : gt("Couldn't read review");
  }
}

function pipelineTitle(gt: Gt, tense: CommandSummaryRowModel["title"]["tense"], ref?: string) {
  switch (tense) {
    case "present":
      return ref ? gt("Checking pipeline {ref}…", { ref }) : gt("Checking pipeline…");
    case "past":
      return ref ? gt("Checked pipeline {ref}", { ref }) : gt("Checked pipeline");
    case "failed":
      return ref ? gt("Couldn't check pipeline {ref}", { ref }) : gt("Couldn't check the pipeline");
  }
}

function initiativeTitle(gt: Gt, tense: CommandSummaryRowModel["title"]["tense"], ref?: string) {
  switch (tense) {
    case "present":
      return ref ? gt("Checking initiative {ref}…", { ref }) : gt("Checking initiative…");
    case "past":
      return ref ? gt("Checked initiative {ref}", { ref }) : gt("Checked initiative");
    case "failed":
      return ref
        ? gt("Couldn't check initiative {ref}", { ref })
        : gt("Couldn't check the initiative");
  }
}

function runTitle(gt: Gt, tense: CommandSummaryRowModel["title"]["tense"], ref?: string) {
  switch (tense) {
    case "present":
      return ref ? gt("Checking run {ref}…", { ref }) : gt("Checking run…");
    case "past":
      return ref ? gt("Checked run {ref}", { ref }) : gt("Checked run");
    case "failed":
      return ref ? gt("Couldn't check run {ref}", { ref }) : gt("Couldn't check the run");
  }
}

function gatewayTitle(
  gt: Gt,
  tense: CommandSummaryRowModel["title"]["tense"],
  tool?: string,
  service?: string,
) {
  switch (tense) {
    case "present":
      return tool && service
        ? gt("Calling {tool} in {service}…", { tool, service })
        : tool
          ? gt("Calling {tool}…", { tool })
          : service
            ? gt("Calling {service}…", { service })
            : gt("Calling a tool…");
    case "past":
      return tool && service
        ? gt("Called {tool} in {service}", { tool, service })
        : tool
          ? gt("Called {tool}", { tool })
          : service
            ? gt("Called {service}", { service })
            : gt("Called a tool");
    case "failed":
      return tool && service
        ? gt("Couldn't call {tool} in {service}", { tool, service })
        : tool
          ? gt("Couldn't call {tool}", { tool })
          : service
            ? gt("Couldn't call {service}", { service })
            : gt("Couldn't call the tool");
  }
}

/** @public */
export function commandTitleText(gt: Gt, title: CommandSummaryRowModel["title"]): string {
  const { view, tense, subject, service } = title;
  switch (view) {
    case "recall.turns":
    case "recall.find":
      return recallTitle(gt, tense, subject);
    case "glab.mr.view":
      return reviewTitle(gt, tense, subject);
    case "glab.ci.get":
    case "glab.ci.status":
      return pipelineTitle(gt, tense, subject);
    case "dp.initiative.show":
      return initiativeTitle(gt, tense, subject);
    case "dp.pair.digest":
      return runTitle(gt, tense, subject);
    case "mcp-gateway.call":
      return gatewayTitle(gt, tense, subject, service);
  }
}

/**
 * @public
 * Null when the chip lacks the numbers or text its wording needs; such a chip is left out.
 */
export function commandChipText(gt: Gt, chip: OrchestrationV2CommandSummaryChip): string | null {
  const { count, total, value } = chip;
  switch (chip.fact) {
    case "status":
    case "flag":
    case "issueType":
    case "priority":
    case "error":
      return value ? value : null;
    case "passages":
      return count === undefined
        ? null
        : gt("{count, plural, one {# passage} other {# passages}}", { count });
    case "sessions":
      return count === undefined
        ? null
        : gt("{count, plural, one {# session} other {# sessions}}", { count });
    case "messages":
      return count === undefined
        ? null
        : gt("{count, plural, one {# message} other {# messages}}", { count });
    case "channels":
      return count === undefined
        ? null
        : gt("{count, plural, one {# channel} other {# channels}}", { count });
    case "results":
      return count === undefined
        ? null
        : gt("{count, plural, one {# result} other {# results}}", { count });
    case "jobs":
      return count === undefined
        ? null
        : gt("{count, plural, one {# job} other {# jobs}}", { count });
    case "parts":
      return count === undefined
        ? null
        : gt("{count, plural, one {# part} other {# parts}}", { count });
    case "flags":
      return count === undefined
        ? null
        : gt("{count, plural, one {# flag} other {# flags}}", { count });
    case "failedJobs":
      return count === undefined ? null : gt("{count} failed", { count });
    case "unresolvedThreads":
      return count === undefined ? null : gt("{count} unresolved", { count });
    case "stages":
      return count === undefined
        ? null
        : total === undefined
          ? gt("{count, plural, one {# stage} other {# stages}}", { count })
          : gt("{count} of {total} stages", { count, total });
    case "approvals":
      return count === undefined
        ? null
        : total === undefined
          ? gt("{count, plural, one {# approval} other {# approvals}}", { count })
          : gt("{count} of {total} approvals", { count, total });
    case "mergedParts":
      return count === undefined
        ? null
        : total === undefined
          ? gt("{count} merged", { count })
          : gt("{count} of {total} merged", { count, total });
    case "wave":
      return count === undefined
        ? null
        : total === undefined
          ? gt("Wave {count}", { count })
          : gt("Wave {count} of {total}", { count, total });
    case "spendUsd":
      return count === undefined
        ? null
        : total === undefined
          ? `$${count}`
          : gt("{spent} of {budget}", { spent: `$${count}`, budget: `$${total}` });
  }
}

/** Called with null on rows that have no summary, so the hook order never changes. */
export function useCommandSummaryText(
  model: CommandSummaryRowModel | null,
): CommandSummaryText | null {
  const gt = useGT();
  if (model === null) return null;
  const title = commandTitleText(gt, model.title);
  const chips = model.chips.flatMap((chip) => {
    const text = commandChipText(gt, chip);
    return text === null ? [] : [{ text, variant: chip.tone ?? ("secondary" as const) }];
  });
  return { title, chips, label: [title, ...chips.map((chip) => chip.text)].join(", ") };
}

const MARK_TINT: Record<CommandRowVariant, string> = {
  running: "bg-info/8 text-info-foreground dark:bg-info/16",
  ran: "bg-muted text-muted-foreground",
  failed: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
};

export function CommandSummaryMark({ model }: { model: CommandSummaryRowModel }) {
  const { mark, variant } = model;
  const Icon = mark.kind === "icon" ? COMMAND_MARK_ICONS[mark.icon] : null;
  return (
    <span
      aria-hidden
      className={cn("flex size-6 items-center justify-center rounded-md", MARK_TINT[variant])}
    >
      {Icon ? (
        <Icon className="size-3.5 shrink-0" />
      ) : (
        <span className="font-medium text-2xs leading-none">
          {mark.kind === "initial" ? mark.initial : null}
        </span>
      )}
    </span>
  );
}

/** Title, result chips and the raw command, which shows on row hover or keyboard focus. */
export function CommandSummaryLine({
  text,
  rawCommand,
  expanded,
}: {
  text: CommandSummaryText;
  rawCommand: string;
  expanded: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 shrink truncate text-foreground">{text.title}</span>
      {text.chips.length > 0 ? (
        <span className="flex shrink-0 items-center gap-1">
          {text.chips.map((chip) => (
            <Badge key={chip.text} variant={chip.variant}>
              {chip.text}
            </Badge>
          ))}
        </span>
      ) : null}
      <span
        aria-hidden
        className={cn(
          "min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground/70 opacity-0 transition-opacity duration-150 ease-out",
          !expanded &&
            "group-hover/timeline-row:opacity-100 group-focus-visible/timeline-row:opacity-100",
        )}
      >
        {rawCommand}
      </span>
    </span>
  );
}

/** Elapsed ticks through the DOM, as in AgentElapsed, so a running row never re-renders each second. */
export function CommandSummaryFacts({
  model,
  startedAtMs,
  durationSeconds,
}: {
  model: CommandSummaryRowModel;
  startedAtMs: number | null;
  durationSeconds: number | null;
}) {
  const gt = useGT();
  const { trailing } = model;
  const duration =
    durationSeconds === null ? null : (
      <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
        {formatCommandSeconds(durationSeconds)}
      </span>
    );
  switch (trailing.kind) {
    case "elapsed":
      return startedAtMs === null ? null : (
        <span
          ref={tickTextContent(
            (nowMs) => formatCommandSeconds(Math.max(0, nowMs - startedAtMs) / 1000),
            true,
          )}
          className="shrink-0 text-info-foreground text-xs tabular-nums"
        />
      );
    case "duration":
      return duration;
    case "failure":
      return (
        <>
          {trailing.exitCode === null ? null : (
            <span className="shrink-0 font-mono text-destructive-foreground text-xs">
              {gt("exit {code}", { code: trailing.exitCode })}
            </span>
          )}
          {duration}
        </>
      );
  }
}
