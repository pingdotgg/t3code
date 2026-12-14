import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  connectionMayStillAnswer,
  connectionStatusTitle,
} from "@t3tools/client-runtime/connection";
import { AsyncResult } from "effect/reactivity";
import { PlusIcon } from "lucide-react";
import { useContext } from "react";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";

import { t } from "~/i18n";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import {
  scheduledTaskListItemCopies,
  type ScheduledTaskListItem,
} from "@t3tools/client-runtime/scheduled-task-groups";
import { groupSharedTasksAcrossMachines } from "@t3tools/client-runtime/scheduled-task-sharing";
import {
  isFailingScheduledTask,
  sortTasksForAttention,
} from "@t3tools/client-runtime/scheduled-task-attention";
import {
  pickLinkedMachineTasks,
  type LinkedMachineTasks,
} from "@t3tools/client-runtime/linked-scheduled-tasks";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsGroup } from "./SettingsGroup";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { hasScheduledTaskGroups, ScheduledTaskGroupSections } from "./ScheduledTaskGroups";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import {
  ScheduledTasksTable,
  ScheduledTasksTableSkeleton,
  type ScheduledTaskActions,
} from "./ScheduledTasksTable";

export const scheduledTasksListAtom = environmentAtomList(
  "web-scheduled-tasks-list",
  (environmentId) => serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

function FailingTaskPreset({
  count,
  pressed,
  onChange,
}: {
  readonly count: number;
  readonly pressed: boolean;
  readonly onChange: (pressed: boolean) => void;
}) {
  const label = t("Failing ({count})", { count });
  return (
    <div className="px-3 py-2 sm:px-4">
      <Button
        size="sm"
        variant={pressed ? "secondary" : "outline"}
        aria-pressed={pressed}
        onClick={() => onChange(!pressed)}
      >
        <span aria-live="polite">{label}</span>
      </Button>
    </div>
  );
}

/** A fleet pause holds the machine, so none of its tasks starts until an agent resumes it. */
function FleetPausedRow({ name, since }: { readonly name: string; readonly since: string }) {
  const nowMs = useNowMinuteMs();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <SettingsRow
      title={t("Scheduled tasks paused on {name}", { name })}
      description={t(
        "A fleet pause has held this machine since {time}. No task starts here, Run now included, until an agent resumes the pause.",
        { time: formatDayAwareTimestamp(since, timestampFormat, nowMs) },
      )}
      role="status"
    />
  );
}

function tasksForAttention(item: ScheduledTaskListItem) {
  return scheduledTaskListItemCopies(item).map(({ task }) => task);
}

export function ScheduledTaskList({
  environmentId,
  taskId,
  actions,
  onCreate,
  savedFolders,
  failingOnly,
  setFailingOnly,
}: {
  readonly environmentId: EnvironmentId | undefined;
  readonly taskId: ScheduledTaskId | undefined;
  readonly actions: ScheduledTaskActions;
  readonly onCreate: (() => void) | undefined;
  readonly savedFolders: ReadonlyArray<string>;
  readonly failingOnly: boolean;
  readonly setFailingOnly: (pressed: boolean) => void;
}) {
  const { scope, environments } = useSettingsScope();
  const connectedIds = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [environment.environmentId]
      : [],
  );
  const queries = useAtomValue(scheduledTasksListAtom(environmentIdsKey(connectedIds)));
  const registry = useContext(RegistryContext);
  const states = environments.map((environment) => {
    const index = connectedIds.indexOf(environment.environmentId);
    const query = index < 0 ? null : queries[index]!;
    const data = query === null ? null : AsyncResult.getOrElse(query, () => null);
    return {
      environment,
      connected: index >= 0,
      timeZone: data?.timeZone,
      fleetPausedSince: data?.fleetPausedSince ?? null,
      tasks: data?.tasks.filter((task) =>
        matchesScheduledTaskScope(scope, environment.environmentId, task.projectId),
      ),
      error: query?._tag === "Failure" ? formatEnvironmentQueryError(query.cause) : null,
    };
  });
  const linkedState = states.find((state) => state.environment.environmentId === environmentId);
  const linkedTask = linkedState?.tasks?.find((task) => task.id === taskId);

  const loaded = states.filter((state) => state.connected && state.error === null && state.tasks);
  const { shared: sharedGroups, local } = groupSharedTasksAcrossMachines(
    loaded.map((state) => ({
      environmentId: state.environment.environmentId,
      tasks: state.tasks ?? [],
    })),
  );
  const localTasksOn = (id: EnvironmentId) =>
    local.find((list) => list.environmentId === id)?.tasks ?? [];
  const populated = loaded.filter(
    (state) => localTasksOn(state.environment.environmentId).length > 0,
  );
  const holdsShared = (id: EnvironmentId) =>
    sharedGroups.some((group) => group.copies.some((copy) => copy.environmentId === id));
  // Their stored tasks show under Linked machines, which also says they are offline.
  const shownAsLinked = new Set(
    useLinkedMachineTasks().map(({ machine }) => machine.environmentId),
  );
  const notConnectedLabel = t("Not connected:");
  const loadingLabel = t("Loading scheduled tasks on");
  const noTasksLabel = t("No tasks on");
  const loading = states.some((state) => state.connected && state.error === null && !state.tasks);
  // Until one machine has tasks to show, rows stand in for the list instead of a status line.
  const placeholder = loading && populated.length === 0 && sharedGroups.length === 0;
  const summaries: Record<string, string[]> = {
    [notConnectedLabel]: [],
    [loadingLabel]: [],
    [noTasksLabel]: [],
  };
  const failures: { environmentId: EnvironmentId; label: string; error: string }[] = [];
  for (const { environment, connected, tasks, error } of states) {
    const label = settingsScopeEnvironmentLabel(environment, environments);
    if (!connected) {
      if (shownAsLinked.has(environment.environmentId)) continue;
      summaries[notConnectedLabel]!.push(
        `${label} (${connectionStatusTitle(environment.connection)})`,
      );
    } else if (error !== null) {
      failures.push({ environmentId: environment.environmentId, label, error });
    } else if (!tasks) {
      if (!placeholder) summaries[loadingLabel]!.push(label);
    } else if (
      tasks.length === 0 &&
      !holdsShared(environment.environmentId) &&
      (populated.length > 0 || sharedGroups.length > 0)
    ) {
      summaries[noTasksLabel]!.push(label);
    }
  }

  const listItems: ReadonlyArray<ScheduledTaskListItem> = [
    ...sharedGroups.map((group) => ({ kind: "shared" as const, group })),
    ...populated.flatMap(({ environment }) =>
      localTasksOn(environment.environmentId).map((task) => ({
        kind: "local" as const,
        environmentId: environment.environmentId,
        task,
      })),
    ),
  ];
  const sortedItems = sortTasksForAttention(listItems, tasksForAttention);
  const failingItems = sortedItems.filter((item) =>
    tasksForAttention(item).some(isFailingScheduledTask),
  );
  const grouped = savedFolders.length > 0 || hasScheduledTaskGroups(listItems);
  // Each row names its machine, so one list in attention order keeps every row comparable.
  const listedItems = failingOnly ? failingItems : grouped ? [] : sortedItems;
  const timeZoneOf = (id: EnvironmentId) =>
    states.find((state) => state.environment.environmentId === id)?.timeZone;
  const renderItems = (items: ReadonlyArray<ScheduledTaskListItem>, label: string) => (
    <ScheduledTasksTable items={items} label={label} timeZoneOf={timeZoneOf} actions={actions} />
  );

  const fleetPaused = states.flatMap(({ environment, fleetPausedSince }) =>
    fleetPausedSince !== null &&
    scope.kind !== "unavailable" &&
    scope.environmentIds.includes(environment.environmentId)
      ? [
          {
            environmentId: environment.environmentId,
            name: settingsScopeEnvironmentLabel(environment, environments),
            since: fleetPausedSince,
          },
        ]
      : [],
  );

  return (
    <SettingsGroup>
      {fleetPaused.map(({ environmentId: pausedId, name, since }) => (
        <FleetPausedRow key={pausedId} name={name} since={since} />
      ))}
      <FailingTaskPreset
        count={failingItems.length}
        pressed={failingOnly}
        onChange={setFailingOnly}
      />
      {listedItems.length > 0 ? renderItems(listedItems, t("Scheduled tasks")) : null}
      {/* Only once every machine answered: one still loading or failing may hold a failing task. */}
      {failingOnly &&
      failingItems.length === 0 &&
      loaded.length > 0 &&
      loaded.length === connectedIds.length ? (
        <SettingsRow title={t("No failing scheduled tasks")} />
      ) : null}
      {!failingOnly && grouped ? (
        <ScheduledTaskGroupSections
          items={sortedItems}
          savedFolders={savedFolders}
          renderItems={renderItems}
        />
      ) : null}
      {taskId && linkedState?.tasks && linkedState.error === null && !linkedTask ? (
        <SettingsRow
          title={t("Task unavailable")}
          description={t(
            "This task was deleted or belongs to a different project. Check your project filter.",
          )}
          role="status"
        />
      ) : null}
      {placeholder ? <ScheduledTasksTableSkeleton /> : null}
      {/* Only once every machine answered: one still loading or failing may hold tasks. */}
      {!failingOnly &&
      populated.length === 0 &&
      sharedGroups.length === 0 &&
      loaded.length > 0 &&
      loaded.length === connectedIds.length ? (
        <ScheduledTasksEmptyRow
          onCreate={onCreate}
          everyMachineAnswered={loaded.length === environments.length}
        />
      ) : null}
      {failures.map(({ environmentId: failedId, label, error }) => (
        <div
          key={failedId}
          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4"
          role="status"
        >
          <p className="min-w-0 break-words text-xs text-muted-foreground">
            {t("Could not load scheduled tasks: {label}: {error}", { label, error })}
          </p>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              registry.refresh(
                serverEnvironment.scheduledTasksLive({ environmentId: failedId, input: {} }),
              )
            }
          >
            {t("Retry")}
          </Button>
        </div>
      ))}
      {Object.entries(summaries).map(([label, entries]) => {
        if (entries.length === 0) return null;
        // Wraps instead of truncating: errors name the cause, and touch has no hover.
        return (
          <p
            key={label}
            className="break-words px-3 py-2.5 text-xs text-muted-foreground sm:px-4"
            role="status"
          >
            {label} {entries.join(", ")}
          </p>
        );
      })}
    </SettingsGroup>
  );
}

/**
 * No tasks to list. Names a project filter, which hides tasks; on a machine filter or with a
 * machine yet to answer, tasks may still exist elsewhere, so it never claims there are none.
 */
function ScheduledTasksEmptyRow({
  onCreate,
  everyMachineAnswered,
}: {
  readonly onCreate: (() => void) | undefined;
  readonly everyMachineAnswered: boolean;
}) {
  const { scope } = useSettingsScope();
  if (scope.kind === "project" || scope.kind === "checkout") {
    return (
      <SettingsRow
        title={t("No scheduled tasks")}
        description={t("No tasks in {name}.", { name: scope.label })}
      />
    );
  }
  return (
    <SettingsRow
      title={
        scope.kind === "environment"
          ? t("No scheduled tasks on {name}", { name: scope.label })
          : everyMachineAnswered
            ? t("No scheduled tasks yet")
            : t("No scheduled tasks found")
      }
      description={t(
        "A task starts a thread on a schedule, or when its webhook URL receives a request.",
      )}
      control={
        onCreate ? (
          <Button size="sm" variant="outline" onClick={onCreate}>
            <PlusIcon />
            {t("Create a task")}
          </Button>
        ) : undefined
      }
    />
  );
}

const linkedScheduledTasksListAtom = environmentAtomList(
  "web-linked-scheduled-tasks-list",
  (environmentId) => serverEnvironment.linkedScheduledTasksLive({ environmentId, input: {} }),
);

/**
 * Machines the connected ones link to that this app can't read live, each with the task list
 * heard most recently. Those lists outlast the machine going offline.
 */
export function useLinkedMachineTasks(): ReadonlyArray<LinkedMachineTasks> {
  const { environments } = useEnvironments();
  const live = environments.filter(
    (entry) => entry.connection.phase === "connected" && entry.serverConfig !== null,
  );
  const servingIds = live.flatMap((entry) =>
    entry.serverConfig?.environment.capabilities.linkedScheduledTasks === true
      ? [entry.environmentId]
      : [],
  );
  const queries = useAtomValue(linkedScheduledTasksListAtom(environmentIdsKey(servingIds)));
  return pickLinkedMachineTasks({
    lists: servingIds.map((environmentId, index) => ({
      environmentId,
      machines: AsyncResult.getOrElse(queries[index]!, () => null)?.machines ?? [],
    })),
    readsLive: (id) => live.some((entry) => entry.environmentId === id),
  });
}

export function ScheduledTaskEnvironmentSection({
  environment,
  taskId,
  actions,
  onCreate,
  savedFolders,
  failingOnly,
  setFailingOnly,
}: {
  readonly environment: EnvironmentPresentation;
  readonly taskId?: ScheduledTaskId | undefined;
  readonly actions: ScheduledTaskActions;
  readonly onCreate: (() => void) | undefined;
  readonly savedFolders: ReadonlyArray<string>;
  readonly failingOnly: boolean;
  readonly setFailingOnly: (pressed: boolean) => void;
}) {
  const { scope } = useSettingsScope();
  const connected =
    environment.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected
      ? serverEnvironment.scheduledTasksLive({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
  );
  const tasks = tasksQuery.data?.tasks.filter((task) =>
    matchesScheduledTaskScope(scope, environment.environmentId, task.projectId),
  );
  const linkedTask = tasks?.find((task) => task.id === taskId);
  const sortedTasks = sortTasksForAttention(tasks ?? [], (task) => [task]);
  const failingTasks = sortedTasks.filter(isFailingScheduledTask);
  const listItems: ReadonlyArray<ScheduledTaskListItem> = sortedTasks.map((task) => ({
    kind: "local",
    environmentId: environment.environmentId,
    task,
  }));
  const failingItems = listItems.filter(
    (item) => item.kind === "local" && isFailingScheduledTask(item.task),
  );
  const grouped = savedFolders.length > 0 || hasScheduledTaskGroups(listItems);
  const renderItems = (items: ReadonlyArray<ScheduledTaskListItem>, label: string) => (
    <ScheduledTasksTable
      items={items}
      label={label}
      timeZoneOf={() => tasksQuery.data?.timeZone}
      actions={actions}
    />
  );
  return (
    <SettingsSection
      title={environment.label}
      hideTitle
      icon={
        <EnvironmentMachineIcon
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          className="size-3.5"
        />
      }
    >
      {!connected ? (
        connectionMayStillAnswer(environment.connection.phase) ? (
          <SettingsRow
            title={t("Connecting to {name}…", { name: environment.label })}
            role="status"
          />
        ) : (
          <SettingsRow
            title={t("Environment disconnected")}
            description={t("Reconnect {name} to view its scheduled tasks.", {
              name: environment.label,
            })}
          />
        )
      ) : tasksQuery.error ? (
        <SettingsRow
          title={t("Could not load scheduled tasks")}
          description={tasksQuery.error}
          role="alert"
          control={
            <Button size="sm" variant="outline" onClick={tasksQuery.refresh}>
              {t("Retry")}
            </Button>
          }
        />
      ) : !tasks ? (
        <SettingsRow title={t("Loading scheduled tasks…")} role="status" />
      ) : (
        <>
          {tasksQuery.data?.fleetPausedSince ? (
            <FleetPausedRow name={environment.label} since={tasksQuery.data.fleetPausedSince} />
          ) : null}
          {taskId && !linkedTask ? (
            <SettingsRow
              title={t("Task unavailable")}
              description={t(
                "This task was deleted or belongs to a different project. Check your project filter.",
              )}
              role="status"
            />
          ) : null}
          <FailingTaskPreset
            count={failingTasks.length}
            pressed={failingOnly}
            onChange={setFailingOnly}
          />
          {!failingOnly && grouped ? (
            <ScheduledTaskGroupSections
              items={listItems}
              savedFolders={savedFolders}
              renderItems={renderItems}
            />
          ) : (failingOnly ? failingTasks : sortedTasks).length > 0 ? (
            renderItems(failingOnly ? failingItems : listItems, t("Scheduled tasks"))
          ) : null}
          {failingOnly && failingTasks.length === 0 ? (
            <SettingsRow title={t("No failing scheduled tasks")} />
          ) : null}
          {!failingOnly && tasks.length === 0 ? (
            <ScheduledTasksEmptyRow onCreate={onCreate} everyMachineAnswered />
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
