import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildHomeProjectScopes,
  type HomeProjectScope,
  sortHomeProjectScopes,
} from "@t3tools/client-runtime/state/home-project-scopes";
import {
  isPickableProjectMember,
  isRepositoryRootProject,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import { graphemeCutIndex } from "@t3tools/shared/String";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readComposerDraft, setComposerDraftText } from "../../state/composerDrafts.ts";
import {
  type NewChatDraft,
  newChatDraftAtom,
  newChatSourceEnvironmentId,
  updateNewChat,
} from "../../state/newChat.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { nitroClientMetadata } from "../triage/useStartTriage.ts";
import { useNewChatContext } from "./newChatContext.ts";

/**
 * apps/mobile's getProjectScopeSelectionTarget: the group's open copy on a connected environment,
 * the draft's environment first, a repository root ahead of a sub-folder.
 */
function selectionTarget(
  scope: HomeProjectScope,
  preferredEnvironmentId: EnvironmentId | null,
  connected: ReadonlySet<EnvironmentId>,
): EnvironmentProject {
  const rank = (project: EnvironmentProject) =>
    project.environmentId === preferredEnvironmentId ? 0 : project === scope.representative ? 1 : 2;
  const open = scope.projects
    .filter(isPickableProjectMember)
    .toSorted(
      (left, right) =>
        rank(left) - rank(right) ||
        Number(isRepositoryRootProject(right)) - Number(isRepositoryRootProject(left)),
    );
  return (
    open.find((project) => connected.has(project.environmentId)) ?? open[0] ?? scope.representative
  );
}

// Nitro's label only truncates at the tail, and a path's end is what tells workspaces apart.
// About what a 12 pt line holds in a phone-width row; wider rows rarely need it.
const SUBTITLE_MAX_CHARS = 40;
function middleEllipsis(text: string): string {
  const characters = Array.from(text);
  if (characters.length <= SUBTITLE_MAX_CHARS) return text;
  const head = graphemeCutIndex(characters, Math.ceil((SUBTITLE_MAX_CHARS - 1) / 2));
  let tail = characters.length - Math.floor((SUBTITLE_MAX_CHARS - 1) / 2);
  while (graphemeCutIndex(characters, tail) !== tail) tail += 1;
  return `${characters.slice(0, head).join("")}…${characters.slice(tail).join("")}`;
}

function PickerRow(props: {
  readonly leading: React.ReactNode;
  readonly title: string;
  readonly subtitle: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 13,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 14,
        paddingBottom: 14,
      }}
      style={{ opacity: props.disabled === true ? 0.45 : 1 }}
    >
      <View layout={{ width: 20, height: 28, alignItems: "center", justifyContent: "center" }}>
        {props.leading}
      </View>
      <View layout={{ flex: 1, gap: 1 }}>
        <Text
          fontSize={16}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.title}
        </Text>
        <Text
          fontSize={12}
          color={theme.muted}
          numberOfLines={1}
          iosRenderer="label"
          ellipsizeMode="tail"
        >
          {middleEllipsis(props.subtitle)}
        </Text>
      </View>
      <Icon name="chevron.right" size={12} color={theme.chevron} />
    </View>
  );
  return props.disabled === true ? row : <Pressable onPress={props.onPress}>{row}</Pressable>;
}

function ProjectPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const context = useNewChatContext(props.draft);
  const { allProjects, environmentId, targets } = context;
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const projectGroupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  const [query, setQuery] = useState("");
  // A scratch folder still being created must not land after another choice or after leaving.
  const pendingScratchRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const cancel = () => {
      pendingScratchRef.current?.abort();
      pendingScratchRef.current = null;
    };
    const offBlur = navigation.addListener("blur", cancel);
    return () => {
      offBlur();
      cancel();
    };
  }, [navigation]);

  const scopes = useMemo(
    () =>
      pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: buildHomeProjectScopes(
            { projects: allProjects, environmentId: null, projectGroupingMode },
            m,
          ),
          threads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        }),
      ),
    [allProjects, projectGroupingMode, threads, m],
  );
  // The scratch folder has its own row above the list.
  const listed = scopes.filter(
    (scope) =>
      !scope.projects.every((project) =>
        isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
      ),
  );
  const fold = (text: string) => foldLatinDiacritics(text).toLowerCase();
  const needle = fold(query.trim());
  const visible =
    needle === ""
      ? listed
      : listed.filter(
          (scope) =>
            fold(scope.title).includes(needle) ||
            scope.projects.some(
              (project) =>
                fold(project.title).includes(needle) ||
                fold(project.workspaceRoot).includes(needle),
            ),
        );
  const connected = new Set(
    targets.flatMap((target) => (target.connected ? [target.environmentId] : [])),
  );

  const addProject = () => {
    dismissKeyboard();
    navigation.push("AddProject", environmentId === null ? undefined : { environmentId });
  };
  const choose = async (project: EnvironmentProject) => {
    pendingScratchRef.current?.abort();
    pendingScratchRef.current = null;
    dismissKeyboard();
    const sourceEnvironmentId = newChatSourceEnvironmentId(props.draft, environmentId);
    const sourceKey =
      sourceEnvironmentId === null ? null : `${sourceEnvironmentId}:${props.draft.threadId}`;
    let preparedTriagePrompt: string | null = null;
    if (
      sourceEnvironmentId !== null &&
      project.environmentId !== sourceEnvironmentId &&
      sourceKey !== null &&
      isTriagePrompt(readComposerDraft(sourceKey).text)
    ) {
      const request = new AbortController();
      pendingScratchRef.current = request;
      const triage = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.prepareTriage,
        { environmentId: project.environmentId, input: { client: nitroClientMetadata() } },
        { reportFailure: false, signal: request.signal },
      );
      if (request.signal.aborted || pendingScratchRef.current !== request) return;
      pendingScratchRef.current = null;
      if (!navigation.isFocused() || appAtomRegistry.get(newChatDraftAtom) !== props.draft) return;
      if (triage._tag === "Failure") {
        if (!isAtomCommandInterrupted(triage)) {
          alert(
            mNow(msg("Could not switch machine")),
            errorDisplayMessage(squashAtomCommandFailure(triage), mNow) ??
              mNow(msg("The server could not prepare triage.")),
          );
        }
        return;
      }
      preparedTriagePrompt = triage.value.prompt;
    }
    const moved = updateNewChat(
      {
        environmentId: project.environmentId,
        projectId: project.id,
        baseBranch: null,
        repositories: null,
      },
      { fromEnvironmentId: environmentId },
    );
    if (moved && preparedTriagePrompt !== null) {
      const destKey = `${project.environmentId}:${props.draft.threadId}`;
      const text = readComposerDraft(destKey).text;
      const nextText = replaceTriagePlaybookLink(text, preparedTriagePrompt);
      if (nextText !== text) setComposerDraftText(destKey, nextText);
    }
    navigation.goBack();
  };
  const startScratch = async () => {
    if (
      environmentId === null ||
      !context.scratchReady ||
      !navigation.isFocused() ||
      pendingScratchRef.current !== null ||
      appAtomRegistry.get(newChatDraftAtom) !== props.draft
    ) {
      return;
    }
    const sourceEnvironmentId = newChatSourceEnvironmentId(props.draft, environmentId);
    const sourceKey =
      sourceEnvironmentId === null ? null : `${sourceEnvironmentId}:${props.draft.threadId}`;
    const triageDraft =
      sourceEnvironmentId !== null &&
      environmentId !== sourceEnvironmentId &&
      sourceKey !== null &&
      isTriagePrompt(readComposerDraft(sourceKey).text);

    const request = new AbortController();
    pendingScratchRef.current = request;
    const triage = triageDraft
      ? await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.prepareTriage,
          { environmentId, input: { client: nitroClientMetadata() } },
          { reportFailure: false, signal: request.signal },
        )
      : null;
    const result =
      triage?._tag === "Failure"
        ? null
        : await runAtomCommand(
            appAtomRegistry,
            projectEnvironment.openScratch,
            { environmentId, input: {} },
            { reportFailure: false, signal: request.signal },
          );
    if (request.signal.aborted || pendingScratchRef.current !== request) return;
    pendingScratchRef.current = null;
    if (!navigation.isFocused() || appAtomRegistry.get(newChatDraftAtom) !== props.draft) return;
    if (triage?._tag === "Failure") {
      if (!isAtomCommandInterrupted(triage)) {
        alert(
          mNow(msg("Could not start without a project")),
          errorDisplayMessage(squashAtomCommandFailure(triage), mNow) ??
            mNow(msg("The server could not prepare triage.")),
        );
      }
      return;
    }
    if (result === null || result._tag === "Failure") {
      if (result !== null && !isAtomCommandInterrupted(result)) {
        alert(
          mNow(msg("Could not start without a project")),
          errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
            mNow(msg("The folder for threads without a project could not be created.")),
        );
      }
      return;
    }
    const moved = updateNewChat(
      {
        environmentId: result.value.environmentId,
        projectId: result.value.id,
        workspaceMode: "local",
        baseBranch: null,
        repositories: null,
      },
      { fromEnvironmentId: environmentId },
    );
    if (moved && triage?._tag === "Success") {
      const destKey = `${result.value.environmentId}:${props.draft.threadId}`;
      const text = readComposerDraft(destKey).text;
      const nextText = replaceTriagePlaybookLink(text, triage.value.prompt);
      if (nextText !== text) setComposerDraftText(destKey, nextText);
    }
    navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Choose project")) }}
        search={{ placeholder: m(msg("Search projects")), onChange: setQuery }}
        {...(connected.size === 0
          ? {}
          : {
              actions: {
                items: [{ id: "add", title: m(msg("Add project")), systemImage: "plus" }],
                onSelect: addProject,
              },
            })}
      />
      <ScrollPage gap={12} paddingTop={8} paddingBottom={36} paddingHorizontal={20}>
        {context.scratchOffered && listed.length > 0 ? (
          <GroupedSection key="scratch">
            <PickerRow
              leading={<Icon name="text.bubble" size={18} color={theme.iconMuted} />}
              title={m(msg("No project"))}
              subtitle={m(msg("Start a task without a project"))}
              disabled={!context.scratchReady}
              onPress={() => void startScratch()}
            />
          </GroupedSection>
        ) : null}
        {listed.length === 0 ? (
          <View
            key="empty"
            layout={{
              alignItems: "center",
              gap: 12,
              padding: 24,
              paddingTop: 32,
              paddingBottom: 32,
            }}
            style={{ background: theme.groupedCard, cornerRadius: 24 }}
          >
            <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
              {m(msg("No projects yet"))}
            </Text>
            {connected.size === 0 ? null : (
              <Button label={m(msg("Add new project"))} tone="primary" onPress={addProject} />
            )}
            {context.scratchReady ? (
              <Button
                label={m(msg("Start without a project"))}
                tone="secondary"
                onPress={() => void startScratch()}
              />
            ) : null}
          </View>
        ) : visible.length === 0 ? (
          <View key="none" layout={{ alignItems: "center", gap: 8, padding: 24, paddingTop: 32 }}>
            <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
              {m(msg("No matching projects"))}
            </Text>
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(msg("Try a different project name or workspace path."))}
            </Text>
          </View>
        ) : (
          <GroupedSection key="projects">
            {visible.map((scope) => {
              const project = selectionTarget(scope, environmentId, connected);
              return (
                <PickerRow
                  key={scope.key}
                  leading={
                    <ProjectFavicon
                      environmentId={scope.representative.environmentId}
                      projectTitle={scope.representative.title}
                      workspaceRoot={scope.representative.workspaceRoot}
                      faviconPath={scope.representative.faviconPath}
                      projectIcon={scope.representative.projectIcon}
                      size={20}
                    />
                  }
                  title={scope.title}
                  subtitle={
                    scope.projects.length > 1
                      ? m(
                          msg`${plural(
                            { count: scope.projects.length },
                            { other: part`${{ count: scope.projects.length }} workspaces` },
                          )}`,
                        )
                      : project.workspaceRoot
                  }
                  onPress={() => void choose(project)}
                />
              );
            })}
          </GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskProject picker: the project groups, searchable, with No project and Add. */
export function NewChatProjectScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <ProjectPicker draft={draft} />;
}
