import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { StackActions, useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects, useServerConfigs } from "../../state/entities";
import { environmentThreadShells, startOpeningEnvironmentThread } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import { listAgentActivity, type AgentActivityGroup } from "./agent-activity-model";

const GROUPS = {
  attention: msg("Needs attention"),
  inProgress: msg("In progress"),
  disconnected: msg("Disconnected"),
  recent: msg("Recent outcomes"),
} as const;

const STATUS = {
  approval: msg("Waiting for approval"),
  input: msg("Waiting for input"),
  starting: msg("Starting"),
  queued: msg("Queued"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  interrupted: msg("Interrupted"),
  disconnected: msg("Disconnected"),
} as const;

const LOADING_ENVIRONMENTS_MESSAGE = msg("Loading environments");
const CONNECTING_ENVIRONMENT_MESSAGE = msg("Connecting to environment");

const KEEP_RECENT = 12;

interface FilterOption {
  readonly id: string;
  readonly label: string;
}

function filterItems(
  options: ReadonlyArray<FilterOption>,
  current: string | null,
  change: (next: string | null) => void,
  all: string,
): ReadonlyArray<AppBarMenuItem> {
  return [
    {
      id: "all",
      title: all,
      selected: current === null || !options.some(({ id }) => id === current),
      onPress: () => change(null),
    },
    ...options.map(({ id, label }) => ({
      id,
      title: label,
      selected: current === id,
      onPress: () => change(id),
    })),
  ];
}

function validFilter(value: string | null, choices: ReadonlyArray<FilterOption>) {
  return choices.some(({ id }) => id === value) ? value : null;
}

export function AgentActivityRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments, state } = useWorkspaceState();
  const projects = useProjects();
  const configs = useServerConfigs();
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const [groupFilter, setGroupFilter] = useState<AgentActivityGroup | null>(null);
  const [environmentFilter, setEnvironmentFilter] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [recentCount, setRecentCount] = useState(KEEP_RECENT);

  const environmentChoices = environments
    .filter(({ isEnabled }) => isEnabled)
    .map((environment) => ({
      id: environment.environmentId,
      label: environment.environmentLabel,
    }));
  const environmentById = new Map(environmentChoices.map(({ id, label }) => [id, label]));
  const currentEnvironment = validFilter(environmentFilter, environmentChoices);
  const projectById = new Map(
    projects.map((project) => [
      scopedProjectKey({ environmentId: project.environmentId, projectId: project.id }),
      project,
    ]),
  );
  const projectChoices = projects
    .filter(
      (project) => currentEnvironment === null || project.environmentId === currentEnvironment,
    )
    .map((project) => ({
      id: scopedProjectKey({ environmentId: project.environmentId, projectId: project.id }),
      label: [project.title, environmentById.get(project.environmentId)]
        .filter(Boolean)
        .join(" · "),
    }));
  const currentProject = validFilter(projectFilter, projectChoices);
  const connectedIds = new Set(
    environments
      .filter((environment) => environment.isEnabled && environment.connectionState === "connected")
      .map(({ environmentId }) => environmentId),
  );
  const providersByEnvironment = new Map(
    [...configs].map(([environmentId, config]) => [
      environmentId,
      new Map(config.providers.map((provider) => [provider.instanceId, provider])),
    ]),
  );
  const activities = listAgentActivity(threads, connectedIds).flatMap((activity) => {
    const { thread } = activity;
    const projectKey = scopedProjectKey({
      environmentId: thread.environmentId,
      projectId: thread.projectId,
    });
    if (
      (currentEnvironment !== null && currentEnvironment !== thread.environmentId) ||
      (currentProject !== null && currentProject !== projectKey)
    )
      return [];
    const instance = thread.runtime?.providerInstanceId ?? thread.providerInstanceId;
    const provider = providersByEnvironment.get(thread.environmentId)?.get(instance);
    const providerName =
      provider?.displayName ?? thread.runtime?.providerName ?? provider?.driver ?? instance;
    return [{ ...activity, provider, providerName, project: projectById.get(projectKey)?.title }];
  });
  const providerChoices = [...new Set(activities.map(({ providerName }) => providerName))]
    .sort((left, right) => left.localeCompare(right))
    .map((label) => ({ id: label, label }));
  const currentProvider = validFilter(providerFilter, providerChoices);
  const matching = activities.filter(
    ({ providerName }) => currentProvider === null || currentProvider === providerName,
  );
  const groups = {
    attention: matching.filter(({ group }) => group === "attention"),
    inProgress: matching.filter(({ group }) => group === "inProgress"),
    disconnected: matching.filter(({ group }) => group === "disconnected"),
    recent: matching.filter(({ group }) => group === "recent"),
  };
  const activeGroupFilter =
    groupFilter === "disconnected" && groups.disconnected.length === 0 ? null : groupFilter;
  const hasFilter =
    activeGroupFilter !== null ||
    currentEnvironment !== null ||
    currentProject !== null ||
    currentProvider !== null;
  const resetFilters = () => {
    setGroupFilter(null);
    setEnvironmentFilter(null);
    setProjectFilter(null);
    setProviderFilter(null);
    setRecentCount(KEEP_RECENT);
  };
  const groupOrder = ["attention", "inProgress", "disconnected", "recent"] as const;
  const title = gt("Agent activity");
  return (
    <>
      <AppBar
        title={title}
        menus={[
          {
            title: gt("Filter"),
            icon: "line.3.horizontal.decrease.circle",
            items: [
              {
                id: "environment",
                title: gt("Environment"),
                items: filterItems(
                  environmentChoices,
                  currentEnvironment,
                  (id) => {
                    setEnvironmentFilter(id);
                    setProjectFilter(null);
                    setProviderFilter(null);
                  },
                  gt("All environments"),
                ),
              },
              {
                id: "project",
                title: gt("Project"),
                items: filterItems(
                  projectChoices,
                  currentProject,
                  (id) => {
                    setProjectFilter(id);
                    setProviderFilter(null);
                  },
                  gt("All projects"),
                ),
              },
              {
                id: "provider",
                title: gt("Provider"),
                items: filterItems(
                  providerChoices,
                  currentProvider,
                  setProviderFilter,
                  gt("All providers"),
                ),
              },
              ...(hasFilter
                ? [{ id: "reset", title: gt("Clear filters"), onPress: resetFilters }]
                : []),
            ],
          },
        ]}
      />
      <ScreenScrollView className="flex-1 bg-screen" contentInsetAdjustmentBehavior="automatic">
        <View className="gap-5 px-4 pb-8 pt-3">
          <View className="flex-row flex-wrap gap-2">
            {groupOrder
              .filter((group) => group !== "disconnected" || groups[group].length > 0)
              .map((group) => (
                <Pressable
                  key={group}
                  accessibilityRole="button"
                  accessibilityState={{ selected: activeGroupFilter === group }}
                  onPress={() => {
                    setGroupFilter(activeGroupFilter === group ? null : group);
                    setRecentCount(KEEP_RECENT);
                  }}
                  className={
                    activeGroupFilter === group
                      ? "min-w-24 flex-1 rounded-xl bg-subtle-strong p-3"
                      : "min-w-24 flex-1 rounded-xl bg-grouped-card p-3"
                  }
                >
                  <AppText className="text-xl font-semibold tabular-nums">
                    {groups[group].length}
                  </AppText>
                  <AppText textRole="footnote" className="text-foreground-muted">
                    {m(GROUPS[group])}
                  </AppText>
                </Pressable>
              ))}
          </View>
          {(state.isLoadingConnections || state.hasConnectingEnvironment) &&
          matching.length === 0 ? (
            <AppText className="px-2 text-foreground-muted">
              {state.isLoadingConnections
                ? m(LOADING_ENVIRONMENTS_MESSAGE)
                : m(CONNECTING_ENVIRONMENT_MESSAGE)}
            </AppText>
          ) : !state.hasReadyEnvironment && matching.length === 0 ? (
            <AppText className="px-2 text-foreground-muted">
              {gt("No environments connected")}
            </AppText>
          ) : activeGroupFilter !== null ? (
            groups[activeGroupFilter].length === 0 ? (
              <AppText className="px-2 text-foreground-muted">{gt("No agent activity")}</AppText>
            ) : null
          ) : matching.length === 0 ? (
            <AppText className="px-2 text-foreground-muted">{gt("No agent activity")}</AppText>
          ) : null}
          {groupOrder.map((group) => {
            if (
              (activeGroupFilter !== null && activeGroupFilter !== group) ||
              groups[group].length === 0
            )
              return null;
            const rows = group === "recent" ? groups[group].slice(0, recentCount) : groups[group];
            return (
              <View key={group} className="gap-3">
                <ListSection title={m(GROUPS[group])}>
                  {rows.map(({ thread, status, provider, providerName, project }, index) => (
                    <View
                      key={thread.environmentId + ":" + thread.id}
                      className={index === 0 ? undefined : "border-t border-subtle"}
                    >
                      <ListRow
                        label={thread.title}
                        description={[
                          m(STATUS[status]),
                          project,
                          environmentById.get(thread.environmentId),
                          providerName,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        leading={
                          provider ? (
                            <ProviderIcon
                              provider={provider.driver}
                              iconUrl={provider.iconUrl}
                              size={20}
                            />
                          ) : undefined
                        }
                        onPress={() => {
                          startOpeningEnvironmentThread(thread.environmentId, thread.id);
                          navigation.dispatch(
                            StackActions.push("Thread", {
                              environmentId: thread.environmentId,
                              threadId: thread.id,
                            }),
                          );
                        }}
                      />
                    </View>
                  ))}
                </ListSection>
                {rows.length < groups[group].length ? (
                  <Button
                    label={gt("Show more")}
                    size="compact"
                    tone="text"
                    onPress={() => setRecentCount((count) => count + KEEP_RECENT)}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      </ScreenScrollView>
    </>
  );
}
