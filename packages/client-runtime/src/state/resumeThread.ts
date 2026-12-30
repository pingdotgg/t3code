import type {
  ResumeThreadQueueInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "../operations/index.ts";
import { runInPickedMode } from "./pickedMode.ts";
import type { AtomCommandResult } from "./runtime.ts";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

/** Resolves to the first failed command's result, or the last successful one. */
export async function resumeThread<E>(input: {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  };
  readonly resumableRunId: RunId | null;
  readonly queueHeld: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly modelSelection: ModelSelection | null;
  readonly messageId: MessageId;
  readonly createdAt: string;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
  readonly resumeQueue: Command<ResumeThreadQueueInput, E>;
}): Promise<AtomCommandResult<unknown, E>> {
  const { thread, resumableRunId, runtimeMode, interactionMode, createdAt } = input;
  const environmentId = thread.environmentId;
  const resumeQueue = () =>
    input.resumeQueue({ environmentId, input: { threadId: thread.id, runtimeMode } });
  return runInPickedMode(
    {
      environmentId,
      threadId: thread.id,
      savedMode: thread.runtimeMode,
      pickedMode: runtimeMode,
      setRuntimeMode: input.setRuntimeMode,
    },
    async () => {
      // The server holds the queue behind a stopped or usage-limited run until that run is continued.
      if (resumableRunId === null) return resumeQueue();
      if (interactionMode !== thread.interactionMode) {
        const saved = await input.setInteractionMode({
          environmentId,
          input: { threadId: thread.id, interactionMode, createdAt },
        });
        if (saved._tag === "Failure") return saved;
      }
      const continued = await input.startTurn({
        environmentId,
        input: {
          creationSource: "mobile",
          threadId: thread.id,
          manualContinuationOfRunId: resumableRunId,
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
          message: {
            messageId: input.messageId,
            role: "user",
            text: "",
            attachments: [],
          },
          runtimeMode,
          interactionMode,
          dispatchMode: "start",
        },
      });
      return continued._tag === "Failure" || !input.queueHeld ? continued : resumeQueue();
    },
  );
}
