import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectRuntimeConfig, ProjectRuntimeId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export type SaveProjectRuntimeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly interrupted: boolean; readonly message: string };

/** Awaits the save, so a caller can show the server's sentence next to the field that caused it. */
export function useSaveProjectRuntime(environmentId: EnvironmentId) {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  return async (
    id: ProjectRuntimeId,
    config: ProjectRuntimeConfig | null,
  ): Promise<SaveProjectRuntimeResult> => {
    const result = await updateSettings({
      environmentId,
      input: { patch: { runtimes: { [id]: config } } },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      return {
        ok: false,
        interrupted: isAtomCommandInterrupted(result),
        message:
          (error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : null) ??
          m(msg("The save failed. Try reconnecting and saving again.")),
      };
    }
    if (config !== null && result.value.runtimes?.[id] === undefined) {
      return {
        ok: false,
        interrupted: false,
        message: m(msg("This environment does not support runtimes. Update T3 Code on it.")),
      };
    }
    return { ok: true };
  };
}
