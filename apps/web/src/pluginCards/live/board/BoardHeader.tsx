import type { PluginInitiativeBoard, PluginInitiativeHeadline } from "@t3tools/contracts";
import { useGT, plural, part as gtPart } from "gt-react";
import { CloudOffIcon } from "lucide-react";

import { UsageRow } from "~/components/chat/ThreadDetailsUsage";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import {
  headlineWithoutDecisions,
  partTitle,
  runningParts,
  settledFill,
  spendView,
} from "./board.logic";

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
      return gt`This initiative is closed.`;
    case "needs-you":
      if (decisions.count === 0) {
        return headlineText(board, headlineWithoutDecisions(board), decisions, gt);
      }
      return decisions.oldestPart === null
        ? gt`${plural({ count: decisions.count }, { "=1": "A decision needs your answer.", other: gtPart`${{ count: decisions.count }} decisions need your answer.` })}`
        : gt`${plural({ count: decisions.count }, { "=1": gtPart`A decision from ${{ part: decisions.oldestPart }} needs your answer.`, other: gtPart`${{ count: decisions.count }} decisions need your answer, the oldest from ${{ part: decisions.oldestPart }}.` })}`;
    case "failing": {
      const part = partTitle(board, headline.part);
      return headline.failedChecks === 0
        ? gt`${{ part }} failed its gate.`
        : gt`${{ part }} failed its gate with ${plural({ count: headline.failedChecks }, { "=1": "one failing check", other: gtPart`${{ count: headline.failedChecks }} failing checks` })}.`;
    }
    case "gating":
      return gt`${{ part: partTitle(board, headline.part) }} is running its gate.`;
    case "running": {
      const part = partTitle(board, headline.part);
      const running =
        headline.phase === null
          ? gt`${{ part }} is running.`
          : gt`${{ part }} is on phase ${{ index: headline.phase.index }} of ${{ total: headline.phase.total }}.`;
      return headline.nextPart === null
        ? running
        : gt`${{ running }} ${{ next: partTitle(board, headline.nextPart) }} is next.`;
    }
    case "waiting":
      return headline.nextPart === null
        ? gt`Waiting for the next wave to open.`
        : gt`Waiting to start ${{ part: partTitle(board, headline.nextPart) }}.`;
    case "done":
      return gt`Every part is settled.`;
  }
}

export function BoardHeader({
  board,
  decisions,
  now,
  paused,
}: {
  readonly board: PluginInitiativeBoard;
  readonly decisions: OpenDecisions;
  readonly now: string;
  readonly paused: boolean;
}) {
  const gt = useGT();
  const nowMs = Date.parse(now);
  const started =
    board.startedAt === null ? "" : formatElapsedDurationLabel(board.startedAt, nowMs);
  const updated = formatElapsedDurationLabel(board.asOf, nowMs);
  const waveCount = board.waves.length;
  const { settled, total } = board.parts;
  const spend = spendView(board.spend);
  const partsValue = gt`${{ settled }} of ${{ total }}`;
  const spendValue =
    spend.value === null
      ? gt`Unknown`
      : spend.ceiling === null
        ? spend.value
        : gt`${{ value: spend.value }} of ${{ ceiling: spend.ceiling }}`;
  const spendState = {
    exact: gt`Exact`,
    estimated: gt`Estimated`,
    incomplete: gt`Incomplete`,
    unknown: gt`Unknown`,
  }[board.spend.state];
  const runningTitles = runningParts(board).map(({ title, id }) => title || id);
  const [firstRunning] = runningTitles;
  const runningValue =
    firstRunning === undefined
      ? gt`Nothing`
      : runningTitles.length === 1
        ? firstRunning
        : gt`${{ title: firstRunning }} and ${plural({ count: runningTitles.length - 1 }, { one: gtPart`${{ count: runningTitles.length - 1 }} more part`, other: gtPart`${{ count: runningTitles.length - 1 }} more parts` })}`;

  return (
    <header className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 px-2.5">
        <h2 className="text-sm leading-relaxed font-medium text-foreground">
          {headlineText(board, board.headline, decisions, gt)}
        </h2>
        <p className="text-xs text-muted-foreground">
          {gt`${plural({ parts: total }, { one: gtPart`${{ parts: total }} part`, other: gtPart`${{ parts: total }} parts` })} in ${plural({ waves: waveCount }, { one: gtPart`${{ waves: waveCount }} wave`, other: gtPart`${{ waves: waveCount }} waves` })}`}
          {started === ""
            ? null
            : started === "just now"
              ? gt` · started just now`
              : gt` · started ${{ age: started }} ago`}
          {updated === ""
            ? null
            : updated === "just now"
              ? gt` · updated just now`
              : gt` · updated ${{ age: updated }} ago`}
        </p>
        {paused ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CloudOffIcon aria-hidden className="size-3.5 shrink-0" />
            {updated === "just now"
              ? gt`Updates paused: showing the board as of just now`
              : gt`Updates paused: showing the board as of ${{ age: updated }} ago`}
          </p>
        ) : null}
      </div>
      <div className="grid max-w-md grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt`Parts settled`}
          fill={settledFill(board.parts)}
          tone={null}
          value={partsValue}
          tooltip={gt`${{ settled }} of ${plural({ total }, { one: gtPart`${{ total }} part`, other: gtPart`${{ total }} parts` })} settled`}
        />
        <UsageRow
          label={gt`Spend`}
          fill={spend.fill}
          tone={spend.tone}
          value={spendValue}
          tooltip={spendState}
        />
        <UsageRow
          label={gt`Running`}
          fill={null}
          tone={null}
          value={runningValue}
          ariaValue={runningTitles.join(", ") || runningValue}
          tooltip={runningTitles.join(", ") || runningValue}
        />
      </div>
    </header>
  );
}
