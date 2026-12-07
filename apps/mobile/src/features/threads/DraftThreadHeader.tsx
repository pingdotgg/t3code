import { uuidv4 } from "../../lib/uuid";
import * as Dialog from "../../components/ui/Dialog";
import { useNavigation } from "@react-navigation/native";
import { vcsActionLabelText } from "@t3tools/client-runtime/state/vcs";
import { useGT, useMessages } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { AuthFilesystemReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsActionManager, vcsEnvironment } from "../../state/vcs";
import { useVcsActionState } from "../../state/use-vcs-action-state";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useOpenProjectMemory } from "../../components/ProjectKnowledgeEntry";
import { ThreadHeader } from "./ThreadHeader";

export function DraftThreadHeader(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: EnvironmentProject;
  readonly cwd: string | null;
  readonly draftKey: string | null | undefined;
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
  const openProjectMemory = useOpenProjectMemory(
    environmentId,
    props.project.id,
    // ThreadComposer falls back to the thread's own key the same way.
    props.draftKey ?? scopedThreadKey(environmentId, props.thread.id),
  );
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
      onOpenProjectMemory={openProjectMemory}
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
            Dialog.alert(gt`Could not pull`, String(Cause.squash(result.cause)));
        },
        onRunAction: async (input) => {
          if (!canWriteGit || !props.cwd) return null;
          const result = await runAction({
            ...input,
            projectId: props.project.id,
            actionId: uuidv4(),
          });
          if (AsyncResult.isFailure(result)) {
            Dialog.alert(gt`Git action failed`, String(Cause.squash(result.cause)));
            return null;
          }
          return result.value;
        },
      }}
    />
  );
}
