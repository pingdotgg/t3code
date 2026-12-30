import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

import type { SetThreadRuntimeModeInput } from "../operations/index.ts";
import type { AtomCommandResult } from "./runtime.ts";

/**
 * Runs `run` after saving the permission mode the picker shows, or returns the save's failure
 * without running it. Whatever starts or releases a message on an existing thread goes through
 * this, because the server limits it by the thread's saved mode. The command `run` sends carries
 * the shown mode too, since another client can change the thread between the two.
 */
export async function runInPickedMode<E, F>(
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly savedMode: RuntimeMode | undefined;
    /** Undefined when the picker shows the thread's own mode. */
    readonly pickedMode: RuntimeMode | undefined;
    readonly waitForSession?: boolean;
    readonly setRuntimeMode: (request: {
      readonly environmentId: EnvironmentId;
      readonly input: SetThreadRuntimeModeInput;
    }) => Promise<AtomCommandResult<unknown, E>>;
  },
  run: (shownMode: RuntimeMode | undefined) => Promise<AtomCommandResult<unknown, F>>,
): Promise<AtomCommandResult<unknown, E | F>> {
  const { environmentId, threadId, pickedMode, waitForSession = false } = input;
  if (pickedMode !== undefined && pickedMode !== input.savedMode) {
    const saved = await input.setRuntimeMode({
      environmentId,
      input: {
        threadId,
        runtimeMode: pickedMode,
        waitForSession,
      },
    });
    if (saved._tag === "Failure") return saved;
  }
  return run(pickedMode ?? input.savedMode);
}

/** `runInPickedMode` bound to one thread and its picker. */
export type InPickedMode = (
  run: (shownMode: RuntimeMode | undefined) => Promise<AtomCommandResult<unknown, unknown>>,
) => Promise<AtomCommandResult<unknown, unknown>>;
