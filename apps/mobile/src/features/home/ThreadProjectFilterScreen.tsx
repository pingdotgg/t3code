import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppBar, type AppBarSearch } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useSearchToolbarInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useNavigationThreadShells, useProjects, useServerConfigs } from "../../state/entities";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { homeListFilterEnvironments } from "./home-list-filter-menu";
import { useHomeListOptions } from "./home-list-options";
import {
  buildHomeProjectScopes,
  resolveProjectsTabFilterScope,
  sortHomeProjectScopes,
  type HomeProjectScope,
} from "./homeThreadList";
import {
  buildThreadProjectFilterItems,
  resolveProjectPinState,
  type ProjectPinState,
  type ThreadProjectFilterListItem,
} from "./thread-project-filter";

function ProjectFilterRow(props: {
  readonly scope: HomeProjectScope;
  readonly pinned: boolean;
  readonly selected: boolean;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  readonly pinState: ProjectPinState;
  readonly pinPending: boolean;
  readonly onSelect: () => void;
  readonly onTogglePin: () => void;
}) {
  const gt = useGT();
  const { scope } = props;
  const hasMultipleProjects = scope.projects.length > 1;
  const subtitle = hasMultipleProjects
    ? gt`${plural(
        { count: scope.projects.length },
        {
          other: part`${{ count: scope.projects.length }} workspaces`,
        },
      )}`
    : scope.representative.workspaceRoot;

  return (
    <View
      className={cn(
        "overflow-hidden bg-grouped-card",
        props.isFirst && (Platform.OS === "android" ? "rounded-t-[28px]" : "rounded-t-2xl"),
        props.isLast && (Platform.OS === "android" ? "rounded-b-[28px]" : "rounded-b-2xl"),
      )}
    >
      <View
        className={cn("flex-row items-center", !props.isLast && "border-b border-border-subtle")}
      >
        <Pressable
          accessibilityRole="radio"
          accessibilityLabel={[scope.title, subtitle].filter(Boolean).join(", ")}
          accessibilityState={{ checked: props.selected }}
          onPress={props.onSelect}
          className="min-h-14 min-w-0 flex-1 flex-row items-center gap-3 py-3 pl-4 pr-2 active:bg-subtle android:min-h-[60px]"
        >
          <View className="h-7 w-7 items-center justify-center">
            <ProjectFavicon
              environmentId={scope.representative.environmentId}
              faviconPath={scope.representative.faviconPath}
              projectIcon={scope.representative.projectIcon}
              size={Platform.OS === "android" ? 24 : 20}
              projectTitle={scope.representative.title}
              workspaceRoot={scope.representative.workspaceRoot}
              fallbackProjects={groupIconFallbacks(scope.projects, scope.representative)}
            />
          </View>
          <View className="min-w-0 flex-1 gap-0.5">
            <Text
              className={cn(
                "text-base text-foreground",
                props.selected ? "font-t3-semibold" : "font-t3-medium",
              )}
              numberOfLines={1}
            >
              {scope.title}
            </Text>
            <Text
              className="text-xs text-foreground-muted"
              ellipsizeMode="middle"
              numberOfLines={1}
            >
              {subtitle}
            </Text>
          </View>
          {props.selected ? (
            <SymbolView
              name="checkmark"
              size={Platform.OS === "android" ? 20 : 16}
              tintColorClassName={Platform.OS === "android" ? "accent-focus" : "accent-icon"}
              type="monochrome"
              weight="semibold"
            />
          ) : null}
        </Pressable>
        {props.pinState.kind !== "unsupported" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              props.pinned ? gt`Unpin ${{ name: scope.title }}` : gt`Pin ${{ name: scope.title }}`
            }
            accessibilityState={{ selected: props.pinned, disabled: props.pinPending }}
            disabled={props.pinPending}
            onPress={props.onTogglePin}
            className="mr-1.5 min-h-11 min-w-11 items-center justify-center rounded-xl active:opacity-65 disabled:opacity-45 android:min-h-12 android:min-w-12"
          >
            <SymbolView
              name={props.pinned ? "pin.fill" : "pin"}
              size={16}
              tintColorClassName={
                props.pinned
                  ? "accent-foreground"
                  : props.pinState.kind === "offline"
                    ? "accent-icon-subtle"
                    : "accent-icon-muted"
              }
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/** Searchable project filter sheet for the mobile thread list, with server-synced project pins. */
export function ThreadProjectFilterScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const projects = useProjects();
  const threads = useNavigationThreadShells();
  const serverConfigs = useServerConfigs();
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const machines = useAtomValue(
    threadListEnvironmentsAtom,
    (state) => state.machineByEnvironmentId,
  );
  const environments = homeListFilterEnvironments(workspaceEnvironments, machines);
  const availableEnvironmentIds = useMemo(
    () => new Set(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  const { options: listOptions, setSelectedProjectKey } =
    useHomeListOptions(availableEnvironmentIds);
  const selectedEnvironmentId = listOptions.selectedEnvironmentId;

  const allProjectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects,
          environmentId: null,
          projectGroupingMode: listOptions.projectGroupingMode,
        },
        m,
      ),
    [listOptions.projectGroupingMode, m, projects],
  );
  const allMembersByKey = useMemo(
    () => new Map(allProjectScopes.map((scope) => [scope.key, scope.projects] as const)),
    [allProjectScopes],
  );
  const scopedProjectScopes = useMemo(
    () =>
      selectedEnvironmentId === null
        ? allProjectScopes
        : buildHomeProjectScopes(
            {
              projects,
              environmentId: selectedEnvironmentId,
              projectGroupingMode: listOptions.projectGroupingMode,
            },
            m,
          ),
    [allProjectScopes, listOptions.projectGroupingMode, m, projects, selectedEnvironmentId],
  );
  const activityScopes = useMemo(
    () =>
      sortHomeProjectScopes({
        scopes: scopedProjectScopes,
        threads,
        pendingTasks: [],
        projectSortOrder: "updated_at",
      }).filter((scope) => !scope.archived && !scope.representative.isScratch),
    [scopedProjectScopes, threads],
  );

  const selectedProjectScope = resolveProjectsTabFilterScope(
    scopedProjectScopes,
    projects,
    listOptions,
  );
  const selectedProjectKey = selectedProjectScope?.key ?? null;

  const connectedEnvironmentIds = useMemo(
    () =>
      new Set(
        workspaceEnvironments
          .filter((environment) => environment.connectionState === "connected")
          .map((environment) => environment.environmentId),
      ),
    [workspaceEnvironments],
  );
  const environmentLabelsById = useMemo(
    () =>
      new Map(
        workspaceEnvironments.map(
          (environment) => [environment.environmentId, environment.environmentLabel] as const,
        ),
      ),
    [workspaceEnvironments],
  );
  const operableEnvironmentIds = useEnvironmentsWithScope(projects, AuthOrchestrationOperateScope);

  const updateProject = useAtomCommand(projectEnvironment.update, {
    label: "project pin update",
    reportFailure: false,
  });

  const [query, setQuery] = useState("");
  const [pendingPinnedByKey, setPendingPinnedByKey] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const pendingKeysRef = useRef(new Set<string>());

  const items = useMemo(
    () =>
      buildThreadProjectFilterItems({
        scopes: activityScopes,
        query,
        selectedProjectKey,
        pendingPinnedByKey,
      }),
    [activityScopes, pendingPinnedByKey, query, selectedProjectKey],
  );

  const pinStateForScope = (scope: HomeProjectScope): ProjectPinState =>
    resolveProjectPinState({
      members: allMembersByKey.get(scope.key) ?? scope.projects,
      serverConfigs,
      connectedEnvironmentIds,
      operableEnvironmentIds,
      environmentLabelsById,
    });

  const selectProject = (projectKey: string | null) => {
    void Haptics.selectionAsync();
    setSelectedProjectKey(projectKey);
    navigation.goBack();
  };

  const togglePin = (scope: HomeProjectScope, nextPinned: boolean) => {
    if (pendingKeysRef.current.has(scope.key)) return;
    const members = allMembersByKey.get(scope.key) ?? scope.projects;
    const pinState = resolveProjectPinState({
      members,
      serverConfigs,
      connectedEnvironmentIds,
      operableEnvironmentIds,
      environmentLabelsById,
    });
    if (pinState.kind === "unsupported") return;
    const failureTitle = nextPinned ? gt`Failed to pin project` : gt`Failed to unpin project`;
    if (pinState.kind === "offline") {
      Dialog.alert(
        failureTitle,
        pinState.missingEnvironmentLabel
          ? gt`Connect ${{ environment: pinState.missingEnvironmentLabel }} and try again.`
          : gt`Connect every machine with this project to change this.`,
      );
      return;
    }
    const denied = members.find(
      (member) => !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
    );
    if (denied) {
      Dialog.alert(failureTitle, gt`This connection can no longer change it.`);
      return;
    }

    void Haptics.selectionAsync();
    pendingKeysRef.current.add(scope.key);
    setPendingPinnedByKey((previous) => {
      const next = new Map(previous);
      next.set(scope.key, nextPinned);
      return next;
    });
    void (async () => {
      for (const member of members) {
        if (!readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope)) {
          Dialog.alert(failureTitle, gt`This connection can no longer change it.`);
          break;
        }
        const result = await updateProject({
          environmentId: member.environmentId,
          input: { projectId: member.id, pinned: nextPinned },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            Dialog.alert(
              failureTitle,
              error instanceof Error
                ? (errorDisplayMessage(error, m) ?? error.message)
                : gt`An error occurred.`,
            );
          }
          break;
        }
      }
    })().finally(() => {
      pendingKeysRef.current.delete(scope.key);
      setPendingPinnedByKey((previous) => {
        if (!previous.has(scope.key)) return previous;
        const next = new Map(previous);
        next.delete(scope.key);
        return next;
      });
    });
  };

  const search: AppBarSearch = {
    mode: "inline",
    compactToolbar: true,
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search projects`,
    clearAccessibilityLabel: gt`Clear project search`,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  const bottomInset = useUnadjustedBottomInset();
  const paddingBottom = bottomInset + searchToolbarInset + 16;

  const renderItem = ({ item }: { readonly item: ThreadProjectFilterListItem }) => {
    if (item.kind === "all") {
      return (
        <View className="mb-5">
          <SelectionRow
            icon="folder"
            title={gt`All projects`}
            role="radio"
            selected={item.selected}
            isFirst
            isLast
            onPress={() => selectProject(null)}
          />
        </View>
      );
    }
    if (item.kind === "header") {
      return (
        <View
          accessibilityRole="header"
          className={cn(
            "flex-row items-center gap-1.5 px-1 pb-2",
            item.section === "other" && "pt-5",
          )}
        >
          {item.section === "pinned" ? (
            <SymbolView
              name="pin.fill"
              size={12}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          ) : null}
          <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
            {item.section === "pinned"
              ? gt({ context: "section heading for pinned projects" })`Pinned`
              : gt({ context: "section heading for unpinned projects" })`Other projects`}
          </Text>
        </View>
      );
    }
    const pinState = pinStateForScope(item.scope);
    return (
      <ProjectFilterRow
        scope={item.scope}
        pinned={item.pinned}
        selected={item.selected}
        isFirst={item.isFirst}
        isLast={item.isLast}
        pinState={pinState}
        pinPending={pendingPinnedByKey.has(item.scope.key)}
        onSelect={() => selectProject(item.scope.key)}
        onTogglePin={() => togglePin(item.scope, !item.pinned)}
      />
    );
  };

  return (
    <View className="flex-1 bg-sheet" collapsable={false}>
      <AppBar
        title={gt`Filter by project`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Close project filter`}
        hideBottomBorder
        search={search}
      />
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={items}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.kind}
        extraData={{
          selectedProjectKey,
          pendingPinnedByKey,
          connectedEnvironmentIds,
          serverConfigs,
        }}
        estimatedItemSize={64}
        recycleItems
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom }}
        renderItem={renderItem}
        ListEmptyComponent={
          <EmptyState
            title={gt`No matching projects`}
            detail={gt`Try a different project name or workspace path.`}
            variant="plain"
          />
        }
      />
    </View>
  );
}
