import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  missingWorkspacePath,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type WorkspaceTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly mode: "project" | "scratch";
};

export function useCanMoveThreadWorkspace(environmentId: EnvironmentId | null) {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      environmentId !== null &&
      configs.get(environmentId)?.environment.capabilities.threadWorkspaceMoves === true,
  );
}

export function useMissingWorkspace(thread: EnvironmentThreadShell | null | undefined) {
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;
  const recovery = useEnvironmentQuery(
    thread && cwd && missingWorkspacePath(thread.runtime?.lastError) === cwd
      ? filesystemEnvironment.workspaceRecovery({
          environmentId: thread.environmentId,
          input: {
            path: cwd,
            failureKey: thread.runtime?.lastErrorSource ?? thread.latestRun?.runId ?? thread.id,
          },
        })
      : null,
  );
  if (
    !thread ||
    !cwd ||
    missingWorkspacePath(thread.runtime?.lastError) !== cwd ||
    recovery.data?.entries[0]?.kind === "directory"
  )
    return null;
  return {
    path: cwd,
    changeProject: thread.worktreePath === null && project?.isScratch !== true,
    checking: recovery.isPending,
    check: recovery.refresh,
  };
}

export function MissingWorkspaceCard({
  thread,
  workspace,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly workspace: NonNullable<ReturnType<typeof useMissingWorkspace>>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const permitted = useCanMoveThreadWorkspace(thread.environmentId);
  const canMove =
    permitted &&
    thread.archivedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff);
  const open = (mode: WorkspaceTarget["mode"]) =>
    navigation.navigate("ThreadWorkspace", {
      environmentId: thread.environmentId,
      threadId: thread.id,
      mode,
    });

  return (
    <View className="mb-2 gap-2 rounded-2xl border border-warning-border bg-warning p-3">
      <Text accessibilityRole="alert" className="font-t3-medium text-warning-foreground">
        <T>Workspace folder missing</T>
      </Text>
      <Text className="font-mono text-xs text-warning-foreground">{workspace.path}</Text>
      {canMove ? (
        <View className="gap-2">
          <Button
            label={workspace.changeProject ? gt("Change project folder") : gt("Choose folder")}
            onPress={() =>
              navigation.dispatch(
                StackActions.push("ThreadWorkspaceFolder", {
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                  mode: workspace.changeProject ? "project-directory" : "directory",
                }),
              )
            }
          />
          <Button label={gt("Continue without project")} onPress={() => open("scratch")} />
        </View>
      ) : null}
      <Button
        label={workspace.checking ? gt("Checking…") : gt("Check again")}
        disabled={workspace.checking}
        tone="text"
        onPress={workspace.check}
      />
    </View>
  );
}

export function ThreadWorkspaceSheet({ route }: StaticScreenProps<WorkspaceTarget>) {
  const { environmentId, threadId, mode } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const thread = useThreadShell({ environmentId, threadId });
  const current = useProject(thread ? scopeProjectRef(environmentId, thread.projectId) : null);
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId &&
      project.archivedAt == null &&
      !project.isScratch &&
      (project.id !== thread?.projectId || thread.worktreePath !== null),
  );
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [selection, setSelection] = useState<ProjectId | "scratch" | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = thread?.worktreePath ?? current?.workspaceRoot;
  const close = () => navigation.goBack();
  const title = mode === "scratch" ? gt("Continue without project") : gt("Move thread to project");
  const submit = async () => {
    const target =
      mode === "scratch" || selection === "scratch"
        ? ({ type: "scratch" } as const)
        : selection === null
          ? null
          : ({ type: "project", projectId: selection } as const);
    if (target === null || pending) return;
    setPending(true);
    setError(null);
    const result = await move({ environmentId, input: { threadId, target } });
    setPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt("Could not change the workspace."),
      );
    } else if (navigation.isFocused()) {
      close();
    }
  };
  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) }}
      keyboardShouldPersistTaps="handled"
    >
      <Text className="text-sm text-foreground-secondary">
        {mode === "scratch" ? (
          <T>This thread will continue in an empty folder. Its conversation stays here.</T>
        ) : (
          <T>The conversation stays with the thread. Files stay in their current folder.</T>
        )}
      </Text>
      {mode === "project" && source ? (
        <View className="gap-1">
          <Text className="font-t3-medium">
            <T>Current folder</T>
          </Text>
          <Text className="font-mono text-xs text-foreground-secondary">{source}</Text>
        </View>
      ) : null}
      {mode === "project" ? (
        <View className="gap-2">
          {projects.map((project) => (
            <Pressable
              key={project.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: selection === project.id }}
              disabled={pending}
              onPress={() => setSelection(project.id)}
              className={
                selection === project.id
                  ? "rounded-xl border border-primary bg-subtle p-3"
                  : "rounded-xl border border-subtle-strong p-3"
              }
            >
              <Text className="font-t3-medium">{project.title}</Text>
              <Text className="font-mono text-xs text-foreground-secondary">
                {project.workspaceRoot}
              </Text>
            </Pressable>
          ))}
          {!current?.isScratch ? (
            <Pressable
              accessibilityRole="radio"
              accessibilityState={{ checked: selection === "scratch" }}
              disabled={pending}
              onPress={() => setSelection("scratch")}
              className={
                selection === "scratch"
                  ? "rounded-xl border border-primary bg-subtle p-3"
                  : "rounded-xl border border-subtle-strong p-3"
              }
            >
              <Text className="font-t3-medium">
                <T>No project</T>
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <Button
        label={mode === "scratch" ? gt("Continue") : gt("Move thread")}
        tone="primary"
        onPress={() => void submit()}
        loading={pending}
        disabled={mode === "project" && selection === null}
        fullWidth
      />
    </ScrollView>
  );
  return Platform.OS === "ios" ? (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader presentation="native" title={title} onClose={close} />
      {content}
    </View>
  ) : (
    <View collapsable={false} className="flex-1 bg-header">
      <AppBar sheet title={title} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
