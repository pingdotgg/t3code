import { useAtomValue } from "@effect/atom-react";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import type { Bot, BotRun, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useLocale, useMessages } from "gt-react";

import { Button } from "../components/ui/button";
import { useQuietThreadShell } from "../state/entities";
import { botEnvironment, closeBotDialog } from "./state";
import { botsMessages, runStatusMessages } from "./messages";

export function BotRunList({ bot, environmentId }: { bot: Bot; environmentId: EnvironmentId }) {
  const m = useMessages();
  const locale = useLocale();
  const runs = useAtomValue(
    botEnvironment.runs({ environmentId, input: { botId: bot.id, page: { limit: 50 } } }),
  );
  if (runs._tag !== "Success" || runs.value.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {m(
          runs._tag === "Failure"
            ? botsMessages.loadRunsFailed
            : runs._tag === "Initial"
              ? botsMessages.loading
              : botsMessages.noRuns,
        )}
      </p>
    );
  }
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full text-start text-xs">
        <thead className="text-muted-foreground">
          <tr className="border-b border-border">
            {[
              botsMessages.runStartedAt,
              botsMessages.runStatus,
              botsMessages.runDuration,
              botsMessages.runOutputs,
              botsMessages.runThread,
              botsMessages.runDetails,
            ].map((heading) => (
              <th key={heading} scope="col" className="p-2 text-start font-medium">
                {m(heading)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {runs.value.map((run) => (
            <RunRow key={run.id} run={run} environmentId={environmentId} formatter={formatter} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RunRow({
  run,
  environmentId,
  formatter,
}: {
  run: BotRun;
  environmentId: EnvironmentId;
  formatter: Intl.DateTimeFormat;
}) {
  const m = useMessages();
  const thread =
    run.threadState === "opened" && run.threadId ? { environmentId, threadId: run.threadId } : null;
  const shell = useQuietThreadShell(thread);
  const { outcome } = run;
  const details =
    outcome.status === "errored"
      ? outcome.reason
      : outcome.status === "succeeded"
        ? outcome.summary
        : null;
  return (
    <tr data-bot-run={run.id}>
      <td className="p-2">
        <time dateTime={run.startedAt}>{formatter.format(new Date(run.startedAt))}</time>
      </td>
      <td className="p-2">{m(runStatusMessages[outcome.status])}</td>
      <td className="p-2 tabular-nums">
        {run.endedAt === null
          ? null
          : formatDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt), m)}
      </td>
      <td className="p-2 tabular-nums">{run.outputCount}</td>
      <td className="p-2">
        {thread ? (
          <>
            {shell?.title && <p className="mb-1 wrap-anywhere">{shell.title}</p>}
            <Button
              size="xs"
              variant="outline"
              render={
                <Link to="/$environmentId/$threadId" params={thread} onClick={closeBotDialog} />
              }
            >
              {m(botsMessages.openRunThread)}
            </Button>
          </>
        ) : (
          <span className="text-muted-foreground">
            {m(
              run.threadState === "deleted"
                ? botsMessages.runThreadDeleted
                : botsMessages.runThreadNotStarted,
            )}
          </span>
        )}
      </td>
      <td className="max-w-48 p-2 wrap-anywhere text-muted-foreground">{details}</td>
    </tr>
  );
}
