import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  isMoveThreadTarget,
  sortProjectsByGroupOrder,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isolateTextDirection } from "@t3tools/shared/textDirection";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentProjects,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { projectOrderFamily } from "../keyboard/CommandPalette.tsx";
import { type MissingWorkspaceState, useCanMoveThreadWorkspace } from "./useThreadWorkspace.ts";

export function PendingProjectMoveCard({
  thread,
  move,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly move: NonNullable<EnvironmentThreadShell["pendingProjectMove"]>;
}) {
  const permitted = useCanMoveThreadWorkspace(thread.environmentId);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const open = () =>
    navigation.push("ThreadWorkspace", {
      environmentId: thread.environmentId,
      threadId: thread.id,
      mode: "project",
    });
  const m = useMessages();
  const theme = useTheme();
  const project = useAtomValue(projectAtomOrNone(thread.environmentId, move.projectId));
  const machine = isolateTextDirection(project?.title ?? move.projectId);
  return (
    <View layout={{ gap: 8, padding: 12 }}>
      <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
        {move.failed
          ? m(msg`Could not move to ${{ machine }}`)
          : m(msg`Moving to ${{ machine }} when this turn ends`)}
      </Text>
      {permitted ? <Button label={m(msg("Move to project…"))} compact onPress={open} /> : null}
    </View>
  );
}

export function MissingWorkspaceCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly workspace: MissingWorkspaceState;
}) {
  const { thread, workspace } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const permitted = useCanMoveThreadWorkspace(thread.environmentId);
  const canMove =
    permitted &&
    thread.archivedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff);

  return (
    <View
      layout={{ gap: 8, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 16,
      }}
    >
      <Text fontSize={14} fontWeight="semibold" color={theme.warningForeground}>
        {m(msg("Workspace folder missing"))}
      </Text>
      <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
        {workspace.path}
      </Text>
      {canMove ? (
        <View layout={{ gap: 8 }}>
          <Button
            label={
              workspace.changeProject ? m(msg("Change project folder")) : m(msg("Choose folder"))
            }
            fullWidth
            onPress={() =>
              navigation.push("ThreadWorkspaceFolder", {
                environmentId: thread.environmentId,
                threadId: thread.id,
                mode: workspace.changeProject ? "project-directory" : "directory",
              })
            }
          />
          {thread.lineage.sideChat !== true ? (
            <Button
              label={m(msg("Continue without project"))}
              fullWidth
              onPress={() =>
                navigation.push("ThreadWorkspace", {
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                  mode: "scratch",
                })
              }
            />
          ) : null}
        </View>
      ) : null}
      <Button
        label={workspace.checking ? m(msg("Checking…")) : m(msg("Check again"))}
        disabled={workspace.checking}
        compact
        onPress={workspace.check}
      />
    </View>
  );
}

/** apps/mobile's ThreadWorkspaceSheet: moves a thread to another project or scratch workspace. */
export function ThreadWorkspaceSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadWorkspace"];
  const { environmentId, threadId, mode } = params;
  const thread = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const current = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const projects = sortProjectsByGroupOrder(
    allProjects.filter(
      (project) => !project.isScratch && isMoveThreadTarget(project, environmentId, thread),
    ),
    useAtomValue(projectOrderFamily(m)),
  );
  const [selection, setSelection] = useState<ProjectId | "scratch" | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingMove = thread?.pendingProjectMove;
  const pendingProjectId = pendingMove?.projectId;
  const running = thread?.runtime?.activeRunId != null;
  const pendingProject = useAtomValue(projectAtomOrNone(environmentId, pendingProjectId));
  const source = thread?.worktreePath ?? current?.workspaceRoot;

  const submit = async (cancel = false) => {
    const target =
      mode === "scratch" || selection === "scratch"
        ? ({ type: "scratch" } as const)
        : selection === null
          ? null
          : ({ type: "project", projectId: selection } as const);
    const destination =
      cancel && pendingProjectId
        ? { type: "cancel" as const, projectId: pendingProjectId }
        : target;
    if (!destination || pending) return;
    impactHaptic();
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.moveThreadWorkspace,
      { environmentId, input: { threadId, target: destination } },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not change the workspace.")),
      );
      return;
    }
    if (navigation.isFocused()) navigation.goBack();
  };

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text key="intro" fontSize={14} color={theme.secondary} numberOfLines={0}>
        {mode === "scratch"
          ? m(msg("This thread will continue in an empty folder. Its conversation stays here."))
          : m(msg("The conversation stays with the thread. Files stay in their current folder."))}
      </Text>
      {mode === "project" && pendingProjectId ? (
        <View key="pending" layout={{ gap: 8 }}>
          <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
            {m(
              pendingMove?.failed
                ? msg`Could not move to ${{ machine: isolateTextDirection(pendingProject?.title ?? pendingProjectId) }}`
                : msg`Moving to ${{ machine: isolateTextDirection(pendingProject?.title ?? pendingProjectId) }} when this turn ends`,
            )}
          </Text>
          <Button
            label={m(msg("Keep it here"))}
            disabled={pending}
            onPress={() => void submit(true)}
          />
        </View>
      ) : null}
      {mode === "project" && source ? (
        <View key="source" layout={{ gap: 4 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("Current folder"))}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {source}
          </Text>
        </View>
      ) : null}
      {mode === "project" ? (
        <GroupedSection key="choices">
          {projects.map((project) => {
            const selected = selection === project.id;
            return (
              <Pressable
                key={project.id}
                onPress={() => {
                  if (!pending) setSelection(project.id);
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
              >
                <View layout={{ flex: 1, gap: 4 }}>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <ProjectFavicon
                      environmentId={project.environmentId}
                      faviconPath={project.faviconPath}
                      projectIcon={project.projectIcon}
                      projectTitle={project.title}
                      size={18}
                      workspaceRoot={project.workspaceRoot}
                    />
                    <Text
                      layout={{ flex: 1 }}
                      fontSize={15}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                      iosRenderer="label"
                    >
                      {project.title}
                    </Text>
                  </View>
                  <Text
                    fontSize={12}
                    color={theme.secondary}
                    numberOfLines={1}
                    iosRenderer="label"
                    ellipsizeMode="tail"
                  >
                    {project.workspaceRoot}
                  </Text>
                </View>
                <Icon
                  name={selected ? "checkmark.circle.fill" : "circle"}
                  size={20}
                  color={selected ? theme.primary : theme.iconMuted}
                />
              </Pressable>
            );
          })}
          {!running && !current?.isScratch ? (
            <Pressable
              key="scratch"
              onPress={() => {
                if (!pending) setSelection("scratch");
              }}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingLeft: 14,
                paddingRight: 14,
                paddingTop: 12,
                paddingBottom: 12,
              }}
            >
              <Icon name="text.bubble" size={18} color={theme.iconMuted} />
              <Text fontSize={15} fontWeight="medium" color={theme.foreground} layout={{ flex: 1 }}>
                {m(msg("No project"))}
              </Text>
              <Icon
                name={selection === "scratch" ? "checkmark.circle.fill" : "circle"}
                size={20}
                color={selection === "scratch" ? theme.primary : theme.iconMuted}
              />
            </Pressable>
          ) : null}
        </GroupedSection>
      ) : null}
      {error === null ? null : (
        <Text key="error" fontSize={14} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
      <Button
        key="submit"
        label={
          pending
            ? m(msg("Working…"))
            : mode === "scratch"
              ? m(msg("Continue"))
              : running && selection !== "scratch"
                ? m(msg("Move after this turn"))
                : m(msg("Move thread"))
        }
        tone="primary"
        fullWidth
        disabled={pending || (mode === "project" && selection === null)}
        onPress={() => void submit()}
      />
    </ScrollPage>
  );
}
