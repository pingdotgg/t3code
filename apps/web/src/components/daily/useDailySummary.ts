import { useEffect } from "react";

import { useQuietThreadShells } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { dailyUpdates } from "~/state/workSignals";

import type { SprintProject } from "../sidebar/mySprint.logic";
import { useAppPageNavigation } from "../sidebar/useAppPageNavigation";
import { parseDailySummary } from "./dailySummary.logic";
import { useDailyRefresh } from "./useDailyRefresh";

/**
 * The saved daily update for a day (the latest when `date` is null), rereading it when today's
 * daily thread finishes a run, with Refresh and opening an item it names.
 */
export function useDailySummary(project: SprintProject, date: string | null) {
  const pages = useAppPageNavigation();
  const daily = useDailyRefresh(project);
  const query = useEnvironmentQuery(
    dailyUpdates({
      environmentId: project.environmentId,
      input: date === null ? {} : { date },
    }),
  );
  const finishedAt =
    useQuietThreadShells().find(
      (thread) => thread.environmentId === project.environmentId && thread.id === daily.threadId,
    )?.latestRun?.completedAt ?? null;
  const reread = query.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the skill saves from the daily thread; a finished run means the folder changed
  useEffect(() => {
    if (finishedAt !== null) reread();
  }, [finishedAt, reread]);
  const data = query.data;
  const summary =
    data?.selected == null ? null : parseDailySummary(data.selected.markdown, data.selected.json);
  const openItem = (id: string) =>
    pages.openWorkItems({
      who: "assigned",
      status: "all",
      host: project.scope.host,
      selectedEnvironmentId: project.environmentId,
      selectedProjectId: project.projectId,
      selectedHost: project.scope.host,
      tracker: project.scope.tracker,
      scope: project.scope.scope,
      key: id,
    });
  return { data, error: query.error, summary, daily, openItem };
}
