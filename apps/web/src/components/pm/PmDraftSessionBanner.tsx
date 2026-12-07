import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { MetaProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import { resolvePmDraftSession } from "~/pmBoard.logic";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useMetaProject } from "~/state/metaProjects";
import {
  pmBoardEnvironment,
  usePmBoard,
  usePmBoardActions,
  usePmRoleChangePending,
} from "~/state/pmBoard";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

function StartStandardThreadButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly sendBusy: boolean;
}) {
  const gt = useGT();
  const actions = usePmBoardActions();
  const canSetRole = useAtomValue(pmBoardEnvironment.setRole.permissionAtom(props.environmentId));
  const busy = usePmRoleChangePending(props.environmentId, props.threadId);

  const startStandardThread = async () => {
    if (props.sendBusy) return;
    const result = await actions.setRole({
      environmentId: props.environmentId,
      threadId: props.threadId,
      role: "standard",
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not change thread role"),
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };

  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={!canSetRole || busy || props.sendBusy}
      onClick={() => void startStandardThread()}
    >
      {gt("Start a standard thread instead")}
    </Button>
  );
}

/**
 * Shown on an unsent draft whose first send starts a PM session. It reads the PM record and
 * the project and machine the send itself uses, so it cannot name a session the send won't start.
 */
export function usePmDraftSessionBanner(input: {
  readonly environmentId: EnvironmentId;
  /** The thread id the draft's first send creates; null when the view is not an unsent draft. */
  readonly draftThreadId: ThreadId | null;
  readonly project: EnvironmentProject | null;
  readonly environmentLabel: string | null;
  /** A multiple-model send uses new thread ids, and auto balance may pick another machine as it sends. */
  readonly sendMayLeaveDraftThread: boolean;
  readonly sendBusy: boolean;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const workspaceEnvironmentId = usePrimaryEnvironmentId();
  const boardThreadId = input.sendMayLeaveDraftThread ? null : input.draftThreadId;
  const { board } = usePmBoard(boardThreadId === null ? null : input.environmentId, boardThreadId);
  const session = resolvePmDraftSession({
    board,
    sendMayLeaveDraftThread: input.sendMayLeaveDraftThread,
  });
  const metaProjectId = session?.metaProjectId ?? null;
  const workspace = useMetaProject(
    metaProjectId === null ? null : workspaceEnvironmentId,
    metaProjectId === null ? null : MetaProjectId.make(metaProjectId),
  ).data;
  if (session === null || input.draftThreadId === null) return null;

  const projectName =
    input.project === null
      ? null
      : input.project.isScratch
        ? gt("No project")
        : input.project.title;
  return {
    id: "pm-draft-session",
    variant: "info",
    icon: <BotIcon />,
    title: workspace
      ? gt("PM session for {workspace}", { workspace: workspace.title })
      : gt("PM session"),
    description:
      projectName !== null && input.environmentLabel !== null
        ? gt("Starts in {project} on {environment}", {
            project: projectName,
            environment: input.environmentLabel,
          })
        : undefined,
    actions: (
      <StartStandardThreadButton
        environmentId={input.environmentId}
        threadId={input.draftThreadId}
        sendBusy={input.sendBusy}
      />
    ),
  };
}
