import type {
  EnvironmentId,
  PluginInitiativeBoard,
  PluginInitiativeHeadline,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CloudOffIcon } from "lucide-react";

import { formatElapsedDurationLabel } from "~/timestampFormat";

import { useAgentModelCatalog } from "../agentModels.logic";
import { headlineWithoutDecisions, partTitle, spendView } from "./board.logic";
import { PartsBar, RunningNow, RunsSoFar } from "./InitiativeSummary";

export interface OpenDecisions {
  readonly count: number;
  readonly oldestPart: string | null;
}

function headlineText(
  board: PluginInitiativeBoard,
  headline: PluginInitiativeHeadline,
  decisions: OpenDecisions,
  gt: ReturnType<typeof useGT>,
): string {
  switch (headline.kind) {
    case "closed":
      return gt("This initiative is closed.");
    case "needs-you":
      if (decisions.count === 0) {
        return headlineText(board, headlineWithoutDecisions(board), decisions, gt);
      }
      return decisions.oldestPart === null
        ? gt(
            "{count, plural, =1 {A decision needs your answer.} other {# decisions need your answer.}}",
            { count: decisions.count },
          )
        : gt(
            "{count, plural, =1 {A decision from {part} needs your answer.} other {# decisions need your answer, the oldest from {part}.}}",
            { count: decisions.count, part: decisions.oldestPart },
          );
    case "failing": {
      const part = partTitle(board, headline.part);
      return headline.failedChecks === 0
        ? gt("{part} failed its gate.", { part })
        : gt(
            "{part} failed its gate with {count, plural, =1 {one failing check} other {# failing checks}}.",
            {
              part,
              count: headline.failedChecks,
            },
          );
    }
    case "gating":
      return gt("{part} is running its gate.", { part: partTitle(board, headline.part) });
    case "running": {
      const part = partTitle(board, headline.part);
      const running =
        headline.phase === null
          ? gt("{part} is running.", { part })
          : gt("{part} is on phase {index} of {total}.", {
              part,
              index: headline.phase.index,
              total: headline.phase.total,
            });
      return headline.nextPart === null
        ? running
        : gt("{running} {next} is next.", { running, next: partTitle(board, headline.nextPart) });
    }
    case "waiting":
      return headline.nextPart === null
        ? gt("Waiting for the next wave to open.")
        : gt("Waiting to start {part}.", { part: partTitle(board, headline.nextPart) });
    case "done":
      return gt("Every part is settled.");
  }
}

export function BoardHeader({
  environmentId,
  board,
  decisions,
  answered,
  now,
  paused,
}: {
  readonly environmentId: EnvironmentId;
  readonly board: PluginInitiativeBoard;
  readonly decisions: OpenDecisions;
  readonly answered: ReadonlySet<string>;
  readonly now: string;
  readonly paused: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const catalog = useAgentModelCatalog(environmentId);
  const nowMs = Date.parse(now);
  const started =
    board.startedAt === null ? "" : formatElapsedDurationLabel(board.startedAt, nowMs, m);
  const updated = formatElapsedDurationLabel(board.asOf, nowMs, m);
  const justNow = gt("just now");
  const waveCount = board.waves.length;
  const merged = board.waves.reduce(
    (count, { parts }) => count + parts.filter(({ status }) => status === "merged").length,
    0,
  );
  const spend = spendView(board.spend);
  const spendValue =
    spend.value === null
      ? gt("Spend unknown")
      : spend.ceiling === null
        ? spend.value
        : gt("{value} of {ceiling}", { value: spend.value, ceiling: spend.ceiling });
  const beforeSpend = [
    waveCount > 0
      ? gt("Wave {current} of {total}", { current: board.currentWave, total: waveCount })
      : null,
    gt("{merged} of {total} merged", { merged, total: board.parts.total }),
  ]
    .filter(Boolean)
    .join(" · ");
  const afterSpend = [
    started === ""
      ? null
      : started === justNow
        ? gt("started just now")
        : gt("started {age} ago", { age: started }),
    updated === ""
      ? null
      : updated === justNow
        ? gt("updated just now")
        : gt("updated {age} ago", { age: updated }),
  ]
    .filter(Boolean)
    .join(" · ");
  const agents = board.agents;

  return (
    <header className="flex flex-col gap-3 px-2.5">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm leading-relaxed font-medium text-foreground">
          {headlineText(board, board.headline, decisions, gt)}
        </h2>
        <p className="text-xs text-muted-foreground tabular-nums">
          {beforeSpend} ·{" "}
          <span
            className={
              spend.tone === "error"
                ? "text-error-foreground"
                : spend.tone === "warning"
                  ? "text-warning-foreground"
                  : undefined
            }
          >
            {spendValue}
          </span>
          {afterSpend === "" ? null : ` · ${afterSpend}`}
        </p>
        {paused ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CloudOffIcon aria-hidden className="size-3.5 shrink-0" />
            {updated === justNow
              ? gt("Updates paused: showing the board as of just now")
              : updated === ""
                ? gt("Updates paused: showing the last board")
                : gt("Updates paused: showing the board as of {age} ago", { age: updated })}
          </p>
        ) : null}
      </div>
      <div className="flex max-w-2xl flex-col gap-2.5 empty:hidden">
        <PartsBar board={board} answered={answered} paused={paused} />
        {agents ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <RunningNow running={agents.running} waves={board.waves} catalog={catalog} />
            {agents.soFar === null ? null : <RunsSoFar soFar={agents.soFar} catalog={catalog} />}
          </div>
        ) : null}
      </div>
    </header>
  );
}
