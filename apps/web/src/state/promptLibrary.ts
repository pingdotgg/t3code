import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_PROMPT_LIBRARY,
  type EnvironmentId,
  type PromptLibrary,
  type PromptLibraryChange,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useEnvironmentQueryData } from "./query";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export function usePromptLibrary(environmentId: EnvironmentId | null): PromptLibrary {
  return (
    useEnvironmentQueryData(
      environmentId === null
        ? null
        : serverEnvironment.promptLibraryLive({ environmentId, input: {} }),
    ) ?? EMPTY_PROMPT_LIBRARY
  );
}

export function useCanEditPromptLibrary(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(serverEnvironment.updatePromptLibrary.permissionAtom(environmentId));
}

/** Resolves to whether the change was saved; failures show a toast. */
export function useUpdatePromptLibrary(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const update = useAtomCommand(serverEnvironment.updatePromptLibrary, {
    label: "prompt library update",
  });
  return async (change: PromptLibraryChange): Promise<boolean> => {
    if (environmentId === null) return false;
    const result = await update({ environmentId, input: { change } });
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save prompts and closings`,
          description: failure instanceof Error ? failure.message : String(failure),
        }),
      );
    }
    return false;
  };
}
