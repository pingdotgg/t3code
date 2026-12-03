import { useGT } from "gt-react";
import { HistoryIcon, LayersIcon, PlugIcon } from "lucide-react";
import type { ComponentType } from "react";

import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { ConfluenceIcon, GitLabIcon, JiraIcon, SlackIcon } from "../../Icons";
import { Badge } from "../../ui/badge";
import type { CommandCallDetail, CommandCallToken } from "./commandRun.logic";
import { CommandSummaryFacts, type CommandSummaryText } from "./CommandSummaryLine";
import { formatCommandSeconds, type CommandSummaryRowModel } from "./commandSummary.logic";

type Gt = ReturnType<typeof useGT>;
type MarkIcon = ComponentType<{ className?: string }>;

const MARK_ICONS: Record<string, MarkIcon> = {
  Jira: JiraIcon,
  Slack: SlackIcon,
  Confluence: ConfluenceIcon,
  GitLab: GitLabIcon,
  glab: GitLabIcon,
  recall: HistoryIcon,
  dp: LayersIcon,
  "mcp-gateway": PlugIcon,
};

export function CommandRunMarkIcon({
  markKey,
  className,
}: {
  markKey: string;
  className?: string;
}) {
  const Icon = MARK_ICONS[markKey];
  return Icon ? (
    <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />
  ) : (
    <span aria-hidden className={cn("font-medium text-2xs leading-none", className)}>
      {markKey.charAt(0).toUpperCase()}
    </span>
  );
}

function tokenText(gt: Gt, token: CommandCallToken): string {
  switch (token.kind) {
    case "arg":
      return token.value;
    case "shaping":
      return token.flag;
    case "allRepos":
      return gt("every repo");
    case "since":
      return gt("since {value}", { value: token.value });
    case "repo":
      return gt("in {repo}", { repo: token.value });
    case "branch":
      return gt("on {branch}", { branch: token.value });
  }
}

function verbText(gt: Gt, verb: NonNullable<CommandCallDetail["verb"]>): string {
  switch (verb) {
    case "getIssue":
      return gt("Get issue");
    case "searchIssues":
      return gt("Search issues for");
    case "searchMessages":
      return gt("Search messages for");
    case "readChannel":
      return gt("Read channel");
    case "searchPages":
      return gt("Search pages for");
    case "readPage":
      return gt("Read page");
    case "listPipelineJobs":
      return gt("List jobs in pipeline");
    case "searchConversations":
      return gt("Search conversations for");
    case "findSessions":
      return gt("Find sessions for");
  }
}

/** A call inside a run: its verb, what it is about, and the rest of its arguments. */
export function CommandRunCallLabel({
  detail,
  fallback,
  running,
  rawCommand,
  expanded,
}: {
  detail: CommandCallDetail | null;
  fallback: CommandSummaryText;
  running: boolean;
  rawCommand: string;
  expanded: boolean;
}) {
  const gt = useGT();
  const verb = detail?.verb ? verbText(gt, detail.verb) : (detail?.tool ?? fallback.title);
  const subject = detail?.subject;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span
        ref={running ? observeVisibleAnimation : undefined}
        className={cn(
          "min-w-0 shrink-0 truncate",
          detail?.verb === undefined && detail?.tool !== undefined && "font-mono text-xs",
          running ? "live-tool-shine text-foreground" : "text-foreground/85",
        )}
      >
        {verb}
      </span>
      {subject ? (
        <span className="min-w-0 shrink truncate font-medium text-foreground">
          {detail?.quoted ? gt("“{query}”", { query: subject }) : subject}
        </span>
      ) : null}
      {detail && detail.tokens.length > 0 ? (
        <span className="flex min-w-0 shrink-[2] items-center gap-1 overflow-hidden">
          {detail.tokens.map((token, index) => (
            <span
              // oxlint-disable-next-line react/no-array-index-key -- a call's tokens never reorder
              key={index}
              className={cn(
                "min-w-0 shrink truncate font-mono text-2xs",
                token.kind === "arg"
                  ? "rounded-sm bg-foreground/6 px-1 text-foreground/85"
                  : "text-muted-foreground",
              )}
            >
              {token.kind === "arg" ? (
                <>
                  <span className="text-muted-foreground">{token.key}</span> {tokenText(gt, token)}
                </>
              ) : (
                tokenText(gt, token)
              )}
            </span>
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

/**
 * Elapsed time while the call runs, then its result. Both share one cell so the result can wipe
 * in over the fading timer; a call that is already settled when it mounts does not animate.
 */
export function CommandRunCallFacts({
  model,
  chips,
  startedAtMs,
  durationSeconds,
}: {
  model: CommandSummaryRowModel;
  chips: CommandSummaryText["chips"];
  startedAtMs: number | null;
  durationSeconds: number | null;
}) {
  const running = model.variant === "running";
  return (
    <span className="grid shrink-0 items-center justify-items-end *:[grid-area:1/1]">
      <span
        aria-hidden={!running}
        className={cn(
          "text-xs text-info-foreground tabular-nums transition-opacity duration-120 ease-out",
          !running && "opacity-0",
        )}
      >
        {startedAtMs === null ? null : (
          <span
            ref={tickTextContent(
              (nowMs) =>
                formatCommandSeconds(
                  running || durationSeconds === null
                    ? Math.max(0, nowMs - startedAtMs) / 1000
                    : durationSeconds,
                ),
              running,
            )}
          />
        )}
      </span>
      <span
        className={cn(
          "flex items-center gap-2 transition-[clip-path,opacity] ease-out motion-safe:duration-300 motion-reduce:duration-120 motion-reduce:transition-opacity",
          running ? "opacity-0 motion-safe:[clip-path:inset(0_0_0_100%)]" : "opacity-100",
        )}
      >
        {chips.map((chip) => (
          <Badge key={chip.text} variant={chip.variant}>
            {chip.text}
          </Badge>
        ))}
        {running ? null : (
          <CommandSummaryFacts
            model={model}
            startedAtMs={startedAtMs}
            durationSeconds={durationSeconds}
          />
        )}
      </span>
    </span>
  );
}
