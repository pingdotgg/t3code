import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildHomeProjectScopes,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
  type HomeProjectScope,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import { msg, part, plural } from "gt-i18n";
import { useMemo, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentOperateScopesAtom,
  environmentServerConfigsAtom,
  workspaceConnections,
} from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard, impactHaptic } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";

const SUBTITLE_MAX_CHARS = 38;
function middleEllipsis(text: string): string {
  if (text.length <= SUBTITLE_MAX_CHARS) return text;
  const head = Math.ceil((SUBTITLE_MAX_CHARS - 1) / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (SUBTITLE_MAX_CHARS - 1 - head))}`;
}

type PinState =
  | { readonly kind: "ready" }
  | { readonly kind: "offline"; readonly missingEnvironmentLabel: string | null }
  | { readonly kind: "unsupported" };

function fold(text: string): string {
  return foldLatinDiacritics(text).toLowerCase();
}

function ProjectFilterRow(props: {
  readonly scope: HomeProjectScope;
  readonly pinned: boolean;
  readonly selected: boolean;
  readonly pinState: PinState;
  readonly pinPending: boolean;
  readonly onSelect: () => void;
  readonly onTogglePin: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { scope } = props;
  const subtitle = scope.representative.isScratch
    ? null
    : scope.projects.length > 1
      ? m(
          msg`${plural(
            { count: scope.projects.length },
            { other: part`${{ count: scope.projects.length }} workspaces` },
          )}`,
        )
      : middleEllipsis(scope.representative.workspaceRoot);
  const checkColor = Platform.OS === "android" ? theme.variables["--color-focus"] : theme.icon;

  return (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      <Pressable
        onPress={props.onSelect}
        layout={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 56,
          paddingLeft: 16,
          paddingRight: props.pinState.kind === "unsupported" ? 16 : 8,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <View layout={{ width: 22, height: 28, alignItems: "center", justifyContent: "center" }}>
          <ProjectFavicon
            environmentId={scope.representative.environmentId}
            projectTitle={scope.representative.title}
            workspaceRoot={scope.representative.workspaceRoot}
            faviconPath={scope.representative.faviconPath}
            projectIcon={scope.representative.projectIcon}
            size={20}
            fallbackProjects={groupIconFallbacks(scope.projects, scope.representative)}
          />
        </View>
        <View layout={{ flex: 1, gap: 2 }}>
          <Text
            fontSize={16}
            fontWeight={props.selected ? "semibold" : "medium"}
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {scope.title}
          </Text>
          {subtitle === null ? null : (
            <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="label">
              {subtitle}
            </Text>
          )}
        </View>
        {props.selected ? <Icon name="checkmark" size={17} color={checkColor} /> : null}
      </Pressable>
      {props.pinState.kind === "unsupported" ? null : (
        <Pressable
          disabled={props.pinPending}
          onPress={props.onTogglePin}
          layout={{
            width: 44,
            minHeight: 44,
            alignItems: "center",
            justifyContent: "center",
            marginRight: 4,
          }}
          style={{ opacity: props.pinPending ? 0.45 : 1 }}
        >
          <Icon name="pin" size={15} color={props.pinned ? theme.foreground : theme.iconMuted} />
        </Pressable>
      )}
    </View>
  );
}

/** apps/mobile's ThreadProjectFilterScreen: searchable thread-list project filter with project pinning. */
export function ThreadProjectFilterScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const operateScopes = useAtomValue(environmentOperateScopesAtom);
  const preferences = useAtomValue(preferencesAtom);
  const [query, setQuery] = useState("");
  const [pendingPinnedByKey, setPendingPinnedByKey] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const pendingKeysRef = useRef(new Set<string>());

  const savedFilters = preferences.threadListFilters;
  const environmentFilter: EnvironmentId | null =
    savedFilters.environmentId !== null &&
    environments.some(
      (environment) =>
        environment.isEnabled && environment.environmentId === savedFilters.environmentId,
    )
      ? savedFilters.environmentId
      : null;
  const projectGroupingMode = preferences.projectGroupingMode;

  const allProjectScopes = useMemo(
    () => buildHomeProjectScopes({ projects, environmentId: null, projectGroupingMode }, m),
    [m, projectGroupingMode, projects],
  );
  const allMembersByKey = useMemo(
    () => new Map(allProjectScopes.map((scope) => [scope.key, scope.projects] as const)),
    [allProjectScopes],
  );
  const scopedProjectScopes = useMemo(
    () =>
      environmentFilter === null
        ? allProjectScopes
        : buildHomeProjectScopes(
            { projects, environmentId: environmentFilter, projectGroupingMode },
            m,
          ),
    [allProjectScopes, environmentFilter, m, projectGroupingMode, projects],
  );
  const activityScopes = useMemo(
    () =>
      sortHomeProjectScopes({
        scopes: scopedProjectScopes,
        threads,
        pendingTasks: [],
        projectSortOrder: "updated_at",
      }).filter((scope) => !scope.archived),
    [scopedProjectScopes, threads],
  );
  const selectedScope = resolveHomeProjectFilterScope(scopedProjectScopes, projects, {
    selectedProjectKey: savedFilters.projectKey,
    projectGroupingMode,
  });
  const selectedProjectKey = selectedScope?.key ?? null;

  const connectedEnvironmentIds = useMemo(
    () =>
      new Set(
        environments
          .filter((environment) => environment.connectionState === "connected")
          .map((environment) => environment.environmentId),
      ),
    [environments],
  );
  const environmentLabelsById = useMemo(
    () =>
      new Map(
        environments.map(
          (environment) => [environment.environmentId, environment.environmentLabel] as const,
        ),
      ),
    [environments],
  );

  const pinStateForScope = (scope: HomeProjectScope): PinState => {
    if (scope.representative.isScratch) return { kind: "unsupported" };
    const members = allMembersByKey.get(scope.key) ?? scope.projects;
    if (members.length === 0) return { kind: "unsupported" };
    const environmentIds = [...new Set(members.map((member) => member.environmentId))];
    for (const environmentId of environmentIds) {
      const config = serverConfigs.get(environmentId);
      if (config !== undefined && config.environment.capabilities.projectOrganization !== true) {
        return { kind: "unsupported" };
      }
      if (
        connectedEnvironmentIds.has(environmentId) &&
        operateScopes.get(environmentId)?.canOperate !== true
      ) {
        return { kind: "unsupported" };
      }
    }
    for (const environmentId of environmentIds) {
      if (!connectedEnvironmentIds.has(environmentId) || !serverConfigs.has(environmentId)) {
        return {
          kind: "offline",
          missingEnvironmentLabel: environmentLabelsById.get(environmentId) ?? null,
        };
      }
    }
    return { kind: "ready" };
  };

  const isPinned = (scope: HomeProjectScope) => pendingPinnedByKey.get(scope.key) ?? scope.pinned;

  const needle = fold(query.trim());
  const searching = needle.length > 0;
  const matchedScopes = searching
    ? activityScopes.filter(
        (scope) =>
          fold(scope.title).includes(needle) ||
          scope.projects.some(
            (project) =>
              fold(project.title).includes(needle) || fold(project.workspaceRoot).includes(needle),
          ),
      )
    : activityScopes;
  const pinnedScopes = matchedScopes.filter(isPinned);
  const otherScopes = matchedScopes.filter((scope) => !isPinned(scope));
  const searchResults = searching ? [...pinnedScopes, ...otherScopes] : [];

  const selectProject = (projectKey: string | null) => {
    impactHaptic();
    dismissKeyboard();
    void savePreferences({
      threadListFilters: { ...readPreferences().threadListFilters, projectKey },
    });
    navigation.goBack();
  };

  const togglePin = (scope: HomeProjectScope, nextPinned: boolean) => {
    if (pendingKeysRef.current.has(scope.key)) return;
    const pinState = pinStateForScope(scope);
    if (pinState.kind === "unsupported") return;
    const failureTitle = nextPinned
      ? mNow(msg("Failed to pin project"))
      : mNow(msg("Failed to unpin project"));
    if (pinState.kind === "offline") {
      alert(
        failureTitle,
        pinState.missingEnvironmentLabel
          ? mNow(msg`Connect ${{ environment: pinState.missingEnvironmentLabel }} and try again.`)
          : mNow(msg("Connect every machine with this project to change this.")),
      );
      return;
    }

    const members = allMembersByKey.get(scope.key) ?? scope.projects;
    impactHaptic();
    pendingKeysRef.current.add(scope.key);
    setPendingPinnedByKey((previous) => {
      const next = new Map(previous);
      next.set(scope.key, nextPinned);
      return next;
    });
    void (async () => {
      for (const member of members) {
        const result = await runAtomCommand(
          appAtomRegistry,
          projectEnvironment.update,
          {
            environmentId: member.environmentId,
            input: { projectId: member.id, pinned: nextPinned },
          },
          { reportFailure: false },
        );
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            alert(
              failureTitle,
              error instanceof Error
                ? (errorDisplayMessage(error, mNow) ?? error.message)
                : mNow(msg("An error occurred.")),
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

  const renderRows = (scopes: ReadonlyArray<HomeProjectScope>) =>
    scopes.map((scope) => {
      const pinned = isPinned(scope);
      return (
        <ProjectFilterRow
          key={scope.key}
          scope={scope}
          pinned={pinned}
          selected={scope.key === selectedProjectKey}
          pinState={pinStateForScope(scope)}
          pinPending={pendingPinnedByKey.has(scope.key)}
          onSelect={() => selectProject(scope.key)}
          onTogglePin={() => togglePin(scope, !pinned)}
        />
      );
    });

  const checkColor = Platform.OS === "android" ? theme.variables["--color-focus"] : theme.icon;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Filter by project")) }}
        search={{ placeholder: m(msg("Search projects")), onChange: setQuery }}
      />
      <ScrollPage gap={20} paddingTop={16} paddingBottom={32} paddingHorizontal={16}>
        {searching ? (
          searchResults.length > 0 ? (
            <GroupedSection key="results">{renderRows(searchResults)}</GroupedSection>
          ) : (
            <ListMessage
              key="empty"
              icon="magnifyingglass"
              title={m(msg("No matching projects"))}
              detail={m(msg("Try a different project name or workspace path."))}
            />
          )
        ) : (
          <>
            <GroupedSection key="all">
              <Pressable
                onPress={() => selectProject(null)}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 54,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <View
                  layout={{ width: 22, height: 28, alignItems: "center", justifyContent: "center" }}
                >
                  <Icon name="folder" size={18} color={theme.iconMuted} />
                </View>
                <Text
                  fontSize={16}
                  fontWeight={selectedProjectKey === null ? "semibold" : "medium"}
                  color={theme.foreground}
                  numberOfLines={1}
                  iosRenderer="label"
                  layout={{ flex: 1 }}
                >
                  {m(msg("All projects"))}
                </Text>
                {selectedProjectKey === null ? (
                  <Icon name="checkmark" size={17} color={checkColor} />
                ) : null}
              </Pressable>
            </GroupedSection>
            {pinnedScopes.length > 0 ? (
              <>
                <GroupedSection
                  key="pinned"
                  title={m(msg({ context: "section heading for pinned projects" })`Pinned`)}
                >
                  {renderRows(pinnedScopes)}
                </GroupedSection>
                {otherScopes.length > 0 ? (
                  <GroupedSection
                    key="other"
                    title={m(
                      msg({ context: "section heading for unpinned projects" })`Other projects`,
                    )}
                  >
                    {renderRows(otherScopes)}
                  </GroupedSection>
                ) : null}
              </>
            ) : otherScopes.length > 0 ? (
              <GroupedSection key="projects">{renderRows(otherScopes)}</GroupedSection>
            ) : null}
          </>
        )}
      </ScrollPage>
    </View>
  );
}
