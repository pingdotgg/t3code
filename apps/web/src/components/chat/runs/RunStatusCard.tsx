import type { RunStatus } from "@t3tools/client-runtime/runs/presentation";
import type { EnvironmentId, PluginLiveState, PluginRun } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CornerDownRightIcon, FlagIcon, HandIcon } from "lucide-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp, formatRelativeTimeLabel } from "~/timestampFormat";

import { Button } from "../../ui/button";
import { THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS } from "../threadDetailsPanelStyles";
import { RunStatusIcon, runStatusBadgeVariant } from "./RunHeaderBar";
import { RunHistory } from "./RunHistory";
import { useRunFlagText, useRunStatusLabel } from "./runCopy";
import { statusCardLines } from "./runView.logic";

const STATUS_TONES = {
  info: "text-info-foreground",
  warning: "text-warning-foreground",
  success: "text-success-foreground",
  error: "text-destructive-foreground",
  secondary: "text-muted-foreground",
} as const satisfies Record<ReturnType<typeof runStatusBadgeVariant>, string>;

/** @public */
export function RunStatusCard(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
  readonly live: PluginLiveState;
  readonly status: RunStatus;
  readonly environmentLabel: string;
  readonly onReply: (question: string) => void;
}) {
  const { environmentId, run, live, status, environmentLabel, onReply } = props;
  const gt = useGT();
  const statusLabel = useRunStatusLabel(status, environmentLabel);
  const flagText = useRunFlagText();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const lines = statusCardLines(run, live, status);

  return (
    <div
      className="dropdown-glass isolate flex w-70 flex-col overflow-hidden rounded-2xl"
      data-run-status-card
    >
      <section
        aria-label={gt("Pair status")}
        className={cn("flex flex-col px-2 py-2", status.stale && "opacity-60")}
      >
        {lines.map((line) => {
          switch (line.kind) {
            case "status":
              return (
                <div
                  key="status"
                  className={cn(THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, "flex items-center")}
                >
                  <RunStatusIcon
                    kind={status.kind}
                    className={cn("size-4 shrink-0", STATUS_TONES[runStatusBadgeVariant(status)])}
                  />
                  <span className="min-w-0 truncate">{statusLabel}</span>
                </div>
              );
            case "flag": {
              const text = flagText(line.flag);
              return (
                <div
                  key={`flag:${line.flag.kind}:${line.flag.raw}`}
                  className={cn(
                    THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
                    "flex items-center font-normal",
                  )}
                >
                  {line.flag.kind === "needs-person" ? (
                    <HandIcon aria-hidden className={flagIconClass(status)} />
                  ) : (
                    <FlagIcon aria-hidden className={flagIconClass(status)} />
                  )}
                  <span className="min-w-0 truncate">{text}</span>
                </div>
              );
            }
            case "decision":
              return (
                <div key={line.cardId} className="flex flex-col items-start gap-2 px-2.5 py-2">
                  <span className="text-xs text-muted-foreground">
                    {gt("Supervisor asks · {time}", {
                      time: formatDayAwareTimestamp(line.raisedAt, timestampFormat, now),
                    })}
                  </span>
                  <p className="text-sm text-foreground">{line.question}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={status.stale}
                    onClick={() => onReply(line.question)}
                  >
                    <CornerDownRightIcon aria-hidden />
                    {gt("Reply")}
                  </Button>
                </div>
              );
            case "check-in": {
              const sentence = gt("Last check-in {ago}: {text}", {
                ago: formatRelativeTimeLabel(line.at, now),
                text: line.text,
              });
              const note =
                line.note === "rate-limited"
                  ? gt(
                      "Claude's usage window on {environment} is spent; the run can't answer until the window resets.",
                      { environment: environmentLabel },
                    )
                  : line.note === "offline"
                    ? gt("Last known state; it may have moved on.")
                    : line.note === "reconnecting"
                      ? gt("Retrying.")
                      : null;
              return (
                <p key="check-in" className="px-2.5 py-1.5 text-xs/4 text-muted-foreground">
                  {note === null ? sentence : `${sentence} ${note}`}
                </p>
              );
            }
            case "history":
              return null;
          }
        })}
      </section>
      <RunHistory environmentId={environmentId} run={run} />
    </div>
  );
}

function flagIconClass(status: RunStatus) {
  return cn(
    "size-3.5 shrink-0",
    status.stale ? "text-muted-foreground" : "text-warning-foreground",
  );
}
