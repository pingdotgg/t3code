import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { newMessageId, type newThreadId } from "../lib/utils";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import type { Destination } from "./manuscriptWorkflow";

// The sole adapter between a reviewed request and T3's supervised thread launch.
export function useResearchLaunch(project: EnvironmentProject) {
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  async function launch(
    { modelSelection }: Pick<Destination, "modelSelection">,
    id: ReturnType<typeof newThreadId>,
    message: string,
    name: string,
    attachments: readonly ChatAttachment[] = [],
  ) {
    const createdAt = new Date().toISOString();
    const result = await start({
      environmentId: project.environmentId,
      input: {
        threadId: id,
        message: { messageId: newMessageId(), role: "user", text: message, attachments },
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: project.id,
            title: name.trim().slice(0, 100),
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
          },
        },
        createdAt,
      },
    });
    return result._tag === "Success";
  }
  return launch;
}
