import type {
  ResumeThreadQueueInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "../operations/index.ts";
import type { AtomCommandResult } from "./runtime.ts";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

interface ResumeQueueInput<E> {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly runtimeMode: RuntimeMode;
  };
  /** The mode the picker shows, which the thread may not have yet. */
  readonly runtimeMode: RuntimeMode;
  readonly createdAt: string;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly resumeQueue: Command<ResumeThreadQueueInput, E>;
}

/** What runs next follows the thread's saved mode, so a different pick is saved first. */
async function savePickedMode<E>({
  thread,
  runtimeMode,
  createdAt,
  setRuntimeMode,
}: ResumeQueueInput<E>) {
  if (runtimeMode === thread.runtimeMode) return null;
  const saved = await setRuntimeMode({
    environmentId: thread.environmentId,
    input: { threadId: thread.id, runtimeMode, createdAt },
  });
  return saved._tag === "Failure" ? saved : null;
}

/** Releases a held queue, unless saving the picked permission mode fails. */
export async function resumeHeldQueue<E>(
  input: ResumeQueueInput<E>,
): Promise<AtomCommandResult<unknown, E>> {
  const { environmentId, id: threadId } = input.thread;
  return (await savePickedMode(input)) ?? input.resumeQueue({ environmentId, input: { threadId } });
}

/** Resolves to the first failed command's result, or the last successful one. */
export async function resumeThread<E>(
  input: ResumeQueueInput<E> & {
    readonly thread: { readonly interactionMode: ProviderInteractionMode };
    readonly resumableRunId: RunId | null;
    readonly queueHeld: boolean;
    readonly interactionMode: ProviderInteractionMode;
    readonly modelSelection: ModelSelection | null;
    readonly messageId: MessageId;
    readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
    readonly startTurn: Command<StartThreadTurnInput, E>;
  },
): Promise<AtomCommandResult<unknown, E>> {
  const { thread, runtimeMode, interactionMode, createdAt } = input;
  const environmentId = thread.environmentId;
  // The server holds the queue behind a stopped or usage-limited run until that run is continued.
  if (input.resumableRunId !== null) {
    const unsaved = await savePickedMode(input);
    if (unsaved !== null) return unsaved;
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
        manualContinuationOfRunId: input.resumableRunId,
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
    if (continued._tag === "Failure" || !input.queueHeld) return continued;
    return input.resumeQueue({ environmentId, input: { threadId: thread.id } });
  }
  return resumeHeldQueue(input);
}
