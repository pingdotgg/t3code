import { summarizeSubagentStatuses } from "@t3tools/client-runtime/state/subagent-display";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { OrchestrationV2TurnItemStatus } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { ArrowUpRight, Bot, Square } from "lucide";

import type { LineageRow } from "../../domain/thread/detailsData.ts";
import { LucideIcon, Spinner, Tooltip } from "../../ui/index.ts";
import { AgentElapsed } from "../thread/AgentElapsed.ts";

/** client-runtime's `SideThreadOpenIntent`: a plain click, a modified one, or a named place. */
type OpenIntent = "primary" | "alternate" | "main";

const isTurnItemStatus = Schema.is(OrchestrationV2TurnItemStatus);

const ACTIVE = new Set(["pending", "queued", "running", "in_progress", "waiting", "starting"]);

/** The thread's subagents, running ones first, as apps/web's Subagents panel lists them. */
export const subagentRows = (lineage: ReadonlyArray<LineageRow>): ReadonlyArray<LineageRow> => {
  const subagents = lineage.filter((row) => row.kind === "subagent" && row.group !== "sideChats");
  return [
    ...subagents.filter((row) => row.group === "active"),
    ...subagents.filter((row) => row.group !== "active"),
  ];
};

export const subagentsRunning = (lineage: ReadonlyArray<LineageRow>) =>
  subagentRows(lineage).some((row) => row.status !== null && ACTIVE.has(row.status));

/** apps/web threadRelationshipStatusLabel. */
function statusLabel(status: string | null, m: M) {
  switch (status) {
    case "preparing":
    case "starting":
      return m(msg({ context: "agent status" })`Starting`);
    case "running":
    case "in_progress":
      return m(msg({ context: "agent status" })`Running`);
    case "pending":
    case "queued":
      return m(msg({ context: "agent status" })`Queued`);
    case "waiting":
    case "blocked":
      return m(msg({ context: "agent status" })`Waiting`);
    case "completed":
      return m(msg({ context: "agent status" })`Done`);
    case "failed":
    case "error":
      return m(msg({ context: "agent status" })`Failed`);
    case "cancelled":
    case "interrupted":
      return m(msg({ context: "agent status" })`Stopped`);
    case "idle":
      return m(msg({ context: "agent status" })`Idle`);
    default:
      return m(msg({ context: "agent status" })`Unknown`);
  }
}

const ACTION =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-50";

/**
 * apps/web ThreadSubagentsPanel: the thread's subagents as a right-panel tab, each with its status
 * and run time. A row opens its thread where "Open subagents and side chats in" says, a modified
 * or middle click in the other place; a running one can be stopped from its row.
 */
export const SubagentsPanel = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly m: M;
    readonly lineage: ReadonlyArray<LineageRow>;
    /** The row whose Stop is in flight. */
    readonly stopping: string | null;
    readonly onOpen: (row: LineageRow, intent: OpenIntent) => Msg;
    readonly onStop: (row: LineageRow) => Msg;
  },
) => {
  const { m } = options;
  const rows = subagentRows(options.lineage);
  if (rows.length === 0) {
    return h.div
      .attr("data-testid", "thread-subagents-panel")
      .class("flex h-full flex-col items-center justify-center gap-2 p-6 text-center")
      .children(
        LucideIcon(h, Bot, { size: 24 }).attr("class", "size-6 text-muted-foreground/60"),
        h.p.class("text-sm font-medium").children(m(msg("No subagents yet"))),
      );
  }
  const row = (entry: LineageRow) => {
    const title = entry.title ?? m(msg("Subagent"));
    const failed = entry.status === "failed" || entry.status === "error";
    const active = entry.status !== null && ACTIVE.has(entry.status);
    const elapsed =
      entry.agent !== null && deriveSubagentElapsedMs(entry.agent, 0) !== null ? entry.agent : null;
    const stop = entry.workflow?.stop ?? entry.stop;
    const opensInPlace = entry.remote === null;
    return h.li
      .key(entry.threadId)
      .attr("data-subagent-panel-row", entry.threadId)
      .class(
        "group/subagent-row relative flex min-h-11 items-center gap-2.5 rounded-md px-2 hover:bg-accent/50",
      )
      .children(
        h.button
          .attr("type", "button")
          .attr("title", title)
          .class(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
          )
          .on("click", ({ meta, ctrl, shift }) =>
            options.onOpen(entry, meta || ctrl || shift ? "alternate" : "primary"),
          )
          .on("mouseup", ({ button }) =>
            button === 1 && opensInPlace ? options.onOpen(entry, "main") : undefined,
          )
          .children(
            h.span
              .class("relative inline-flex size-5 shrink-0 items-center justify-center")
              .children(
                LucideIcon(h, Bot, { size: 16 }).attr("class", "size-4 text-muted-foreground"),
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "absolute -right-0.5 -bottom-0.5 size-2 rounded-full border-2 border-background",
                    active ? "bg-info" : failed ? "bg-destructive" : "bg-muted-foreground/45",
                  ),
              ),
            h.span.class("min-w-0 flex-1").children(
              h.span.class("flex min-w-0 items-center gap-1.5").children(
                h.span
                  .class("min-w-0 truncate text-sm font-medium text-foreground")
                  .children(title),
                h.span
                  .class(
                    "ml-auto flex shrink-0 items-center gap-1 text-2xs tabular-nums group-hover/subagent-row:opacity-0 group-focus-within/subagent-row:opacity-0",
                    active ? "text-info" : failed ? "text-destructive" : "text-muted-foreground",
                  )
                  .children(
                    (active || failed || elapsed === null) &&
                      h.span.children(statusLabel(entry.status, m)),
                    elapsed !== null &&
                      (active || failed) &&
                      h.span.attr("aria-hidden", "true").children("·"),
                    elapsed !== null &&
                      h.span.class("text-muted-foreground").children(
                        AgentElapsed(h, {
                          key: "elapsed",
                          props: { ...elapsed, compact: true },
                        }),
                      ),
                  ),
              ),
              entry.remote !== null &&
                h.span
                  .class("block truncate text-2xs text-muted-foreground")
                  .children(m(msg`on ${{ label: entry.remote.label }}`)),
            ),
          ),
        h.span
          .class(
            "pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-background/90 p-0.5 opacity-0 group-hover/subagent-row:pointer-events-auto group-hover/subagent-row:opacity-100 has-focus-visible:pointer-events-auto has-focus-visible:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
          )
          .children(
            stop !== null &&
              Tooltip.Trigger(h, {
                key: `stop:${entry.threadId}`,
                label:
                  entry.workflow?.stop != null
                    ? m(msg("Stop entire workflow"))
                    : m(msg("Stop subagent")),
                side: "left",
                render: (trigger) =>
                  trigger(h.button)
                    .attr("type", "button")
                    .attr(
                      "aria-label",
                      entry.workflow?.stop != null
                        ? m(msg("Stop entire workflow"))
                        : m(msg`Stop subagent ${{ threadTitle: title }}`),
                    )
                    .attr("disabled", options.stopping !== null ? "" : undefined)
                    .class(ACTION, "text-destructive")
                    .on("click", options.onStop(entry))
                    .children(
                      options.stopping === entry.threadId
                        ? Spinner(h, { size: 12 })
                        : LucideIcon(h, Square, { size: 12 }).attr("class", "size-3 fill-current"),
                    ),
              }),
            opensInPlace &&
              Tooltip.Trigger(h, {
                key: `main:${entry.threadId}`,
                label: m(msg("Open in main view")),
                side: "left",
                render: (trigger) =>
                  trigger(h.button)
                    .attr("type", "button")
                    .attr("aria-label", m(msg("Open in main view")))
                    .class(ACTION)
                    .on("click", options.onOpen(entry, "main"))
                    .children(LucideIcon(h, ArrowUpRight, { size: 14 }).attr("class", "size-3.5")),
              }),
          ),
      );
  };
  const statuses = rows.flatMap((entry) => {
    const status = entry.agent?.status ?? entry.status;
    return isTurnItemStatus(status) ? [status] : [];
  });
  return h.div
    .attr("data-testid", "thread-subagents-panel")
    .class("flex h-full min-h-0 flex-col")
    .children(
      h.div.class("min-h-0 flex-1 overflow-y-auto p-1.5").children(
        h.ul
          .attr("aria-label", m(msg("Subagents")))
          .class("m-0 flex list-none flex-col p-0")
          .children(rows.map(row)),
      ),
      h.footer
        .class(
          "flex items-center justify-between border-t border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground",
        )
        .children(
          h.span.class("min-w-0 truncate tabular-nums").children(
            [
              summarizeSubagentStatuses(statuses, m),
              m(
                msg`${plural(
                  { count: rows.length },
                  {
                    one: part`${{ count: rows.length }} subagent`,
                    other: part`${{ count: rows.length }} subagents`,
                  },
                )}`,
              ),
            ]
              .filter((text) => text.length > 0)
              .join(" · "),
          ),
        ),
    );
};
