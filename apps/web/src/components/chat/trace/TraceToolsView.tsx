import {
  formatCompactDuration,
  type ThreadTraceSummary,
  type TraceFailedItemEntry,
} from "@t3tools/client-runtime/state/thread-trace";
import type { OrchestrationV2TraceItemAction } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { AlertCircleIcon, BookOpenIcon, PlugIcon, TerminalIcon, WrenchIcon } from "lucide-react";

import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { TRACE_ACTION_VISUALS } from "./tracePresentation";

export function TraceToolsView(props: {
  readonly summary: ThreadTraceSummary;
  readonly onSelectFailedItem: (item: TraceFailedItemEntry) => void;
  readonly onSelectActionFilter?: (action: OrchestrationV2TraceItemAction) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { actionInsights, commandInsights, mcpInsights, skillInsights, failedItems } =
    props.summary;

  const maxActionCount = actionInsights[0]?.count ?? 1;
  const maxCommandCount = commandInsights[0]?.count ?? 1;

  if (
    actionInsights.length === 0 &&
    commandInsights.length === 0 &&
    mcpInsights.length === 0 &&
    skillInsights.length === 0 &&
    failedItems.length === 0
  ) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <WrenchIcon aria-hidden className="size-6 text-muted-foreground/50" />
        <p className="text-sm font-medium text-foreground">
          <T>No tool activity yet</T>
        </p>
        <p className="max-w-xs text-xs text-muted-foreground">
          <T>Calls by kind, commands by program, skills, and failures will appear here.</T>
        </p>
      </div>
    );
  }

  return (
    <ScrollArea scrollFade className="min-h-0 flex-1">
      <div className="flex flex-col gap-5 p-3">
        {/* Failures elevated first when present so regressions are unmistakable */}
        {failedItems.length > 0 ? (
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="flex items-center gap-1.5 text-2xs font-semibold text-destructive">
                <AlertCircleIcon aria-hidden className="size-3.5" />
                <T>Failures</T>
              </h4>
              <span className="font-mono text-3xs text-destructive/80 tabular-nums">
                {failedItems.length}
              </span>
            </div>
            <div className="flex flex-col gap-1">
              {failedItems.slice(0, 25).map((item) => (
                <button
                  key={`${item.threadId}:${item.id}`}
                  type="button"
                  onClick={() => props.onSelectFailedItem(item)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-destructive/25 bg-destructive/6 px-2.5 py-1.5 text-left text-2xs transition-colors hover:bg-destructive/12 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate font-medium text-foreground">{item.title}</span>
                    <span className="truncate text-3xs text-muted-foreground">
                      {item.exitCode !== undefined
                        ? gt`${{ agent: item.agentTitle }} · exit ${{ code: item.exitCode }}`
                        : item.agentTitle}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-3xs text-destructive tabular-nums">
                    {formatCompactDuration(item.durationMs)}
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {/* Calls by kind — interactive filter jump */}
        {actionInsights.length > 0 ? (
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-2xs font-semibold text-foreground">
                <T>Calls by kind</T>
              </h4>
              {props.onSelectActionFilter ? (
                <span className="text-3xs text-muted-foreground">
                  <T>Click to filter timeline</T>
                </span>
              ) : null}
            </div>
            <div className="flex flex-col gap-0.5">
              {actionInsights.map((insight) => {
                const visual = TRACE_ACTION_VISUALS[insight.action];
                const Icon = visual.icon;
                const barWidth = Math.max(4, Math.round((insight.count / maxActionCount) * 100));
                const rowContent = (
                  <>
                    <span className="flex items-center gap-1.5 truncate text-foreground">
                      <Icon aria-hidden className={cn("size-3 shrink-0", visual.textClass)} />
                      <span className="truncate">{messages(visual.label)}</span>
                    </span>
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted/75">
                      <div
                        className={cn("h-full rounded-full", visual.barClass)}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                    <span className="flex items-center justify-end gap-1.5 font-mono text-3xs text-muted-foreground tabular-nums">
                      <span className="font-medium text-foreground">{insight.count}</span>
                      <span>{formatCompactDuration(insight.totalDurationMs)}</span>
                      {insight.failures > 0 ? (
                        <span className="inline-flex items-center gap-0.5 font-medium text-destructive">
                          <AlertCircleIcon aria-hidden className="size-2.5" />
                          {insight.failures}
                        </span>
                      ) : null}
                    </span>
                  </>
                );
                return props.onSelectActionFilter ? (
                  <button
                    key={insight.action}
                    type="button"
                    onClick={() => props.onSelectActionFilter?.(insight.action)}
                    className="grid w-full cursor-pointer grid-cols-[6rem_1fr_7.5rem] items-center gap-2 rounded-sm px-1.5 py-1 text-left text-xs transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                  >
                    {rowContent}
                  </button>
                ) : (
                  <div
                    key={insight.action}
                    className="grid grid-cols-[6rem_1fr_7.5rem] items-center gap-2 px-1.5 py-1 text-xs"
                  >
                    {rowContent}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Commands by program */}
        {commandInsights.length > 0 ? (
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="flex items-center gap-1.5 text-2xs font-semibold text-foreground">
                <TerminalIcon aria-hidden className="size-3.5 text-success-foreground" />
                <T>Commands by program</T>
              </h4>
              <span className="text-3xs text-muted-foreground">
                <T>grep/rg exit 1 = no match</T>
              </span>
            </div>
            <div className="flex flex-col gap-1">
              {commandInsights.slice(0, 16).map((cmd) => {
                const barWidth = Math.max(4, Math.round((cmd.count / maxCommandCount) * 100));
                return (
                  <div
                    key={cmd.program}
                    className="grid grid-cols-[6rem_1fr_9rem] items-center gap-2 px-1.5 py-0.5 text-xs"
                  >
                    <span className="truncate font-mono text-2xs text-foreground">
                      {cmd.program}
                    </span>
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted/75">
                      <div
                        className="h-full rounded-full bg-success/80"
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                    <span className="flex items-center justify-end gap-1.5 font-mono text-3xs text-muted-foreground tabular-nums">
                      <span className="font-medium text-foreground">{cmd.count}</span>
                      <span>{formatCompactDuration(cmd.totalDurationMs)}</span>
                      {cmd.noMatches > 0 ? (
                        <span className="rounded-sm bg-trace-search/12 px-1 font-sans text-4xs text-trace-search-foreground">
                          {gt`${{ count: cmd.noMatches }} empty`}
                        </span>
                      ) : null}
                      {cmd.failures > 0 ? (
                        <span className="inline-flex items-center gap-0.5 font-medium text-destructive">
                          <AlertCircleIcon aria-hidden className="size-2.5" />
                          {cmd.failures}
                        </span>
                      ) : null}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Skills */}
        {skillInsights.length > 0 ? (
          <section className="flex flex-col gap-1.5">
            <h4 className="flex items-center gap-1.5 text-2xs font-semibold text-foreground">
              <BookOpenIcon aria-hidden className="size-3.5 text-guest-foreground" />
              <T>Skills invoked</T>
            </h4>
            <div className="flex flex-wrap gap-1.5">
              {skillInsights.map((skill) => (
                <span
                  key={skill.name}
                  className="inline-flex items-center gap-1.5 rounded-md border border-guest/25 bg-guest/10 px-2 py-0.5 text-2xs text-foreground tabular-nums"
                >
                  <span className="font-medium">{skill.name}</span>
                  <span className="font-mono text-3xs text-muted-foreground">×{skill.count}</span>
                </span>
              ))}
            </div>
          </section>
        ) : null}

        {/* MCP tools */}
        {mcpInsights.length > 0 ? (
          <section className="flex flex-col gap-1.5">
            <h4 className="flex items-center gap-1.5 text-2xs font-semibold text-foreground">
              <PlugIcon aria-hidden className="size-3.5 text-trace-mcp-foreground" />
              <T>MCP tools</T>
            </h4>
            <div className="flex flex-col gap-1">
              {mcpInsights.slice(0, 12).map((tool) => (
                <div
                  key={tool.name}
                  className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-muted/20 px-2 py-1 text-2xs"
                >
                  <span className="min-w-0 truncate font-mono text-foreground">{tool.name}</span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-3xs text-muted-foreground tabular-nums">
                    {tool.sourceName ? (
                      <span className="font-sans text-muted-foreground/85">{tool.sourceName}</span>
                    ) : null}
                    <span className="font-medium text-foreground">×{tool.count}</span>
                    <span>{formatCompactDuration(tool.totalDurationMs)}</span>
                    {tool.failures > 0 ? (
                      <span className="inline-flex items-center gap-0.5 font-medium text-destructive">
                        <AlertCircleIcon aria-hidden className="size-2.5" />
                        {tool.failures}
                      </span>
                    ) : null}
                  </span>
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </ScrollArea>
  );
}
