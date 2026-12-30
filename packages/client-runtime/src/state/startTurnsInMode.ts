import type { SetThreadRuntimeModeInput, StartThreadTurnInput } from "../operations/index.ts";
import { runInPickedMode } from "./pickedMode.ts";
import type { AtomCommandResult } from "./runtime.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

/**
 * Sends `turns` to an existing thread in order, up to the first failure. A turn there runs in the
 * thread's saved mode, not the turn's, so a different pick is saved first.
 */
export async function startTurnsInMode<E>(input: {
  readonly environmentId: EnvironmentId;
  readonly savedRuntimeMode: RuntimeMode;
  readonly turns: readonly [StartThreadTurnInput, ...StartThreadTurnInput[]];
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
}): Promise<AtomCommandResult<unknown, E>> {
  const { environmentId, turns } = input;
  const [{ threadId, runtimeMode, waitForSession = false }, ...rest] = turns;
  return runInPickedMode(
    {
      environmentId,
      threadId,
      savedMode: input.savedRuntimeMode,
      pickedMode: runtimeMode,
      waitForSession,
      setRuntimeMode: input.setRuntimeMode,
    },
    async () => {
      let result = await input.startTurn({ environmentId, input: turns[0] });
      for (const turn of rest) {
        if (result._tag === "Failure") return result;
        result = await input.startTurn({ environmentId, input: turn });
      }
      return result;
    },
  );
}
