import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { threadMoveNotice } from "@t3tools/shared/threadMove";
import * as Haptics from "expo-haptics";
import { getMessages, msg } from "gt-react-native";
import { useMemo } from "react";

import * as Dialog from "../../components/ui/Dialog";

import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { legacyThreadMoveTargets } from "./moveThreadToProject.logic";

/** Projects the legacy "Move to project" submenu offers for this thread. */
export function useThreadMoveTargets(
  thread: EnvironmentThreadShell,
  projects: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<EnvironmentProject> {
  const permitted = useAtomValue(
    projectEnvironment.moveThread.permissionAtom(thread.environmentId),
  );
  const config = useAtomValue(environmentServerConfigsAtom, (configs) =>
    configs.get(thread.environmentId),
  );
  return useMemo(
    () => legacyThreadMoveTargets({ thread, projects, config, permitted }),
    [thread, projects, config, permitted],
  );
}

export async function moveThreadToProject(
  thread: EnvironmentThreadShell,
  project: EnvironmentProject,
): Promise<void> {
  const m = await getMessages();
  const failureTitle = m(msg("Could not move thread"));
  if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) {
    Dialog.alert(failureTitle, m(msg("This connection cannot change threads.")));
    return;
  }
  Dialog.confirm({
    title: m(msg`Move "${{ thread: thread.title }}" to ${{ project: project.title }}?`),
    message: threadMoveNotice({
      projectTitle: project.title,
      fromWorktree: thread.worktreePath !== null,
    }),
    confirmText: m(msg({ context: "verb, moves a thread" })`Move`),
    onConfirm: () => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      void runAtomCommand(
        appAtomRegistry,
        projectEnvironment.moveThread,
        {
          environmentId: thread.environmentId,
          input: { threadId: thread.id, projectId: project.id },
        },
        { reportFailure: false },
      ).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Dialog.alert(failureTitle, error instanceof Error ? error.message : m(msg("Try again.")));
        }
      });
    },
  });
}
