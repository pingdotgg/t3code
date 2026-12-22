import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { DreamRunSummary, EnvironmentId } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, CircleAlertIcon, MoonStarIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { learningEnvironment } from "../../state/learnings";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

/** `no-model`: on, but every run fails until the user picks one. */
export type DreamingState = "off" | "no-model" | "on";

function DreamRunItem({ run }: { readonly run: DreamRunSummary }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const counts = run.changes;
  const changes = [
    counts.created > 0 &&
      gt({ context: "learnings a run added" })`${{ count: counts.created }} new`,
    counts.reinforced > 0 &&
      gt({ context: "learnings a run saw again" })`${{ count: counts.reinforced }} confirmed`,
    counts.superseded > 0 &&
      gt({
        context: "learnings a newer one took the place of",
      })`${{ count: counts.superseded }} replaced`,
    counts.recurred > 0 &&
      gt({
        context: "learnings rewritten because the user had to repeat a correction",
      })`${{ count: counts.recurred }} recurred`,
    counts.archived > 0 &&
      gt({
        context: "learnings put away because they went unused",
      })`${{ count: counts.archived }} archived`,
    run.rejectedCount > 0 &&
      gt({
        context: "proposed learnings dropped for lack of evidence",
      })`${{ count: run.rejectedCount }} rejected`,
  ].filter((part) => part !== false);
  return (
    <li className="space-y-0.5 py-2">
      <div className="flex flex-wrap items-center gap-x-3 text-foreground">
        <time dateTime={run.finishedAt}>
          {formatDateTimeTimestamp(run.finishedAt, timestampFormat)}
        </time>
        <span>
          {run.status === "failed"
            ? gt({ context: "outcome of a Dreaming run" })`Failed`
            : run.modelSelection === null
              ? run.skippedThreadCount > 0
                ? gt({ context: "outcome of a Dreaming run" })`Nothing reviewed`
                : gt({ context: "outcome of a Dreaming run" })`No new work to review`
              : changes.length === 0
                ? gt({ context: "outcome of a Dreaming run" })`Nothing learned`
                : changes.join(" · ")}
        </span>
      </div>
      {run.error === null ? null : <p className="wrap-anywhere">{run.error}</p>}
      <div className="flex flex-wrap items-center gap-x-3 text-muted-foreground">
        <span>
          {run.trigger === "manual"
            ? gt({ context: "how a Dreaming run started" })`Started by you`
            : gt({ context: "how a Dreaming run started" })`Scheduled`}
        </span>
        {run.modelSelection === null ? null : (
          <>
            <span>{run.modelSelection.model}</span>
            <span>{gt`Threads: ${{ count: run.threadCount }}`}</span>
            <span>{gt`Input: about ${{ count: formatTokens(run.estimatedInputTokens) }} tokens`}</span>
          </>
        )}
        {run.skippedThreadCount > 0 ? (
          <span>{gt`Threads left out: ${{ count: run.skippedThreadCount }}`}</span>
        ) : null}
        {run.clippedCount > 0 ? (
          <span>{gt`Messages and commands shortened: ${{ count: run.clippedCount }}`}</span>
        ) : null}
      </div>
    </li>
  );
}

/** What Dreaming is doing, when it runs next, and what recent runs changed. */
export function DreamingSummary({
  environmentId,
  state,
}: {
  readonly environmentId: EnvironmentId;
  readonly state: DreamingState;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const canRun = useAtomValue(learningEnvironment.runNow.permissionAtom(environmentId));
  const runNow = useAtomCommand(learningEnvironment.runNow, { reportFailure: false });
  const [starting, setStarting] = useState(false);
  const dreaming = useEnvironmentQuery(learningEnvironment.dreaming({ environmentId, input: {} }));
  const running = dreaming.data?.running === true;
  const nextRunAt = dreaming.data?.nextRunAt ?? null;
  const recentRuns = dreaming.data?.recentRuns ?? [];
  const lastRun = recentRuns[0];

  const start = async () => {
    setStarting(true);
    const result = await runNow({ environmentId, input: {} });
    setStarting(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Dreaming did not start`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    });
  };

  return (
    <section aria-label={gt`Dreaming`} className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="status" className="flex min-w-0 grow basis-56 items-center gap-2 text-sm">
          {running ? (
            <Spinner size="sm" tone="muted" />
          ) : (
            <MoonStarIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0">
            {running ? (
              <T>Reviewing your threads…</T>
            ) : state === "off" ? (
              <T>Dreaming is off, so agents get no learnings. The ones you have stay here.</T>
            ) : state === "no-model" ? (
              <T>Dreaming can't run until you choose its model.</T>
            ) : nextRunAt === null ? (
              <T>Dreaming is on.</T>
            ) : (
              gt`Next run: ${{
                when: formatUpcomingTimestamp(
                  nextRunAt,
                  timestampFormat,
                  Date.parse(`${nowMinute}:00.000Z`),
                  undefined,
                  m,
                ),
              }}`
            )}
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          render={<Link to="/settings/labs" search={{ machine: environmentId }} hash="dreaming" />}
        >
          <T>Dreaming settings</T>
        </Button>
        {canRun && state === "on" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={running || starting}
            onClick={() => void start()}
          >
            <T context="starts a Dreaming run at once">Run now</T>
          </Button>
        ) : null}
      </div>
      {dreaming.error === null ? null : (
        <Alert variant="error">
          <CircleAlertIcon />
          <AlertTitle>
            <T>Could not load recent runs</T>
          </AlertTitle>
          <AlertDescription>{dreaming.error}</AlertDescription>
        </Alert>
      )}
      {state !== "off" && !running && lastRun?.status === "failed" ? (
        <Alert variant="error">
          <CircleAlertIcon />
          <AlertTitle>
            <T>The last run failed. The next one reviews the same threads again.</T>
          </AlertTitle>
          <AlertDescription>{lastRun.error}</AlertDescription>
        </Alert>
      ) : null}
      {lastRun === undefined ? null : (
        <Collapsible>
          <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-hidden">
            <ChevronRightIcon aria-hidden className="size-3 group-data-panel-open:rotate-90" />
            <T>Recent runs</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul className="mt-1 divide-y divide-border/60 text-xs">
              {recentRuns.map((run) => (
                <DreamRunItem key={run.id} run={run} />
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </section>
  );
}
