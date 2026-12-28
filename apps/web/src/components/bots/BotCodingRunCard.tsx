import type { BotCodingRun, BotComputerCodingRunPhase } from "@t3tools/contracts/botComputers";
import { ExternalLinkIcon } from "lucide-react";
import { T, msg, useGT, useLocale, useMessages } from "gt-react";

import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { codingRunActive, codingRunTone, safePrUrl } from "./botComputer.logic";

const PHASE_LABELS = {
  queued: msg({ context: "coding run phase" })`Queued`,
  cloning: msg({ context: "coding run phase" })`Cloning`,
  running: msg({ context: "coding run phase" })`Working`,
  testing: msg({ context: "coding run phase" })`Testing`,
  opening_pr: msg({ context: "coding run phase" })`Opening pull request`,
  succeeded: msg({ context: "coding run phase" })`Done`,
  failed: msg({ context: "coding run phase" })`Failed`,
  cancelled: msg({ context: "coding run phase" })`Cancelled`,
  timed_out: msg({ context: "coding run phase" })`Timed out`,
} as const satisfies Record<BotComputerCodingRunPhase, unknown>;

/** A coding run the bot does on its computer, ending in a pull request. */
export function BotCodingRunCard({
  run,
  cancelling,
  onCancel,
}: {
  readonly run: BotCodingRun;
  readonly cancelling: boolean;
  /** Absent when this viewer may not cancel. */
  readonly onCancel?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const active = codingRunActive(run.phase);
  const prUrl = safePrUrl(run.prUrl);
  const timeout = new Date(run.timeoutAt).toLocaleTimeString(locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-card p-3 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-medium">{run.repo}</div>
          <div className="truncate text-muted-foreground text-xs">
            {gt({ context: "coding run base branch" })`From ${{ branch: run.baseBranch }}`}
          </div>
        </div>
        <div className="shrink-0">
          <Badge variant={codingRunTone(run.phase)}>
            {active && <Spinner size="xs" className="me-1" />}
            {messages(PHASE_LABELS[run.phase])}
          </Badge>
        </div>
      </div>
      {run.phase === "queued" && run.queuePosition !== undefined && (
        <p className="text-muted-foreground text-xs">
          {gt`Waiting for a free computer: number ${{ position: run.queuePosition }} in line.`}
        </p>
      )}
      {active && (
        <p className="text-muted-foreground text-xs">{gt`Stops at ${{ time: timeout }} if unfinished.`}</p>
      )}
      {run.error !== null && <p className="text-destructive-foreground text-xs">{run.error}</p>}
      {(prUrl !== null || (active && onCancel)) && (
        <div className="flex flex-wrap gap-2">
          {prUrl !== null && (
            <Button
              size="sm"
              variant="outline"
              render={<a href={prUrl} target="_blank" rel="noopener noreferrer" />}
            >
              <PullRequestGlyph.pullRequest />
              <T>Open pull request</T>
              <ExternalLinkIcon />
            </Button>
          )}
          {active && onCancel && (
            <Button size="sm" variant="ghost" disabled={cancelling} onClick={onCancel}>
              {cancelling && <Spinner size="sm" />}
              <T>Cancel run</T>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
