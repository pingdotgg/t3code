import { uuidv4 } from "../../lib/uuid";
import * as Dialog from "../../components/ui/Dialog";
import { useNavigation } from "@react-navigation/native";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { vcsActionLabelText } from "@t3tools/client-runtime/state/vcs";
import { useGT, useMessages } from "gt-react-native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { AuthFilesystemReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsActionManager, vcsEnvironment } from "../../state/vcs";
import { useVcsActionState } from "../../state/use-vcs-action-state";
import {
  clearRetainedCommitDraft,
  retainedCommitDraftAtom,
  retainedCommitDraftKey,
} from "../../state/retained-commit-draft";
import { ThreadHeader } from "./ThreadHeader";

export function DraftThreadHeader(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: EnvironmentProject;
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const environmentId = props.thread.environmentId;
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canWriteGit = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const status = useEnvironmentQuery(
    props.cwd ? vcsEnvironment.status({ environmentId, input: { cwd: props.cwd } }) : null,
  );
  const target = { environmentId, cwd: props.cwd };
  const progress = useVcsActionState(target);
  const runAction = useAtomCommand(vcsActionManager.runStackedAction(target), {
    reportFailure: false,
  });
  const pull = useAtomCommand(vcsEnvironment.pull, { reportFailure: false });
  const openFiles = () => {
    if (!props.cwd || !canReadFiles) return;
    navigation.navigate("NewTaskFiles", {
      environmentId,
      cwd: props.cwd,
      projectName: props.project.title,
    });
  };
  const requiresThread = () =>
    Dialog.alert(gt`Available after the first message`, gt`This action needs a saved thread.`);
  return (
    <ThreadHeader
      draft
      title={gt`New thread`}
      subtitle=""
      hasThreadCwd={props.cwd !== null}
      cwd={props.cwd}
      inspectorMode={null}
      onOpenFilesInspector={openFiles}
      gitControls={{
        environmentId,
        threadId: props.thread.id,
        hasThread: false,
        tracksRepositories: (props.project.trackedFolders?.length ?? 0) > 0,
        currentBranch: props.thread.branch,
        gitStatus: status.data,
        gitOperationLabel: vcsActionLabelText(progress, messages),
        canOpenTerminal: false,
        canOperateTerminal: false,
        canOpenFiles: canReadFiles && props.cwd !== null,
        projectScripts: [],
        terminalSessions: [],
        onOpenFilesInspector: openFiles,
        onOpenGitInspector: requiresThread,
        onOpenTerminal: requiresThread,
        onOpenNewTerminal: requiresThread,
        onRunProjectScript: async () => {
          requiresThread();
        },
        onPull: async () => {
          if (!canWriteGit || !props.cwd) return;
          const result = await pull({ environmentId, input: { cwd: props.cwd } });
          if (AsyncResult.isFailure(result))
            Dialog.alert(gt`Could not pull`, atomCommandFailureMessage(result, messages));
        },
        onRunAction: async (input) => {
          const actionCwd = props.cwd;
          if (!canWriteGit || !actionCwd) return null;
          const retainedDraftKeyForAction = retainedCommitDraftKey(environmentId, actionCwd);
          const retainedDraft =
            typeof appAtomRegistry.get === "function"
              ? appAtomRegistry.get(retainedCommitDraftAtom).get(retainedDraftKeyForAction)
              : undefined;
          const includesCommit =
            input.action === "commit" ||
            input.action === "commit_push" ||
            input.action === "commit_push_pr";
          let commitPhaseCompleted = false;
          const result = await runAction({
            ...input,
            projectId: props.project.id,
            actionId: uuidv4(),
            onProgress: (event) => {
              if (
                includesCommit &&
                ((event.kind === "phase_started" &&
                  (event.phase === "push" || event.phase === "pr")) ||
                  (event.kind === "action_failed" &&
                    (event.phase === "push" || event.phase === "pr")))
              ) {
                commitPhaseCompleted = true;
              }
            },
          });
          if (AsyncResult.isFailure(result)) {
            if (commitPhaseCompleted) {
              appAtomRegistry.update(retainedCommitDraftAtom, (entries) =>
                clearRetainedCommitDraft(entries, retainedDraftKeyForAction, retainedDraft),
              );
            }
            Dialog.alert(gt`Git action failed`, atomCommandFailureMessage(result, messages));
            return null;
          }
          if (includesCommit && result.value.commit.status === "created") {
            appAtomRegistry.update(retainedCommitDraftAtom, (entries) =>
              clearRetainedCommitDraft(entries, retainedDraftKeyForAction, retainedDraft),
            );
          }
          return result.value;
        },
      }}
    />
  );
}
