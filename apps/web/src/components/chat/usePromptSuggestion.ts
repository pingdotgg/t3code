import type { EnvironmentId, OrchestrationV2Run } from "@t3tools/contracts";
import {
  offeredPromptSuggestion,
  promptSuggestionToShow,
} from "@t3tools/client-runtime/state/prompt-suggestion";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

// Dismissed suggestions, shared by every mounted composer and kept across remounts.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;

/**
 * The provider's predicted next prompt, while the run that produced it is the thread's latest
 * completed run and Escape has not dismissed it. Without one, the user's quick prompt, until
 * Escape dismisses it for that run.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
  quickPrompt: string,
  running: boolean,
): { readonly suggestion: string | null; readonly dismiss: () => void } {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = useServerConfigs().get(environmentId)?.settings.promptSuggestionsEnabled === true;
  // Suggestions target keyboard and mouse setups, so skip devices with no mouse or trackpad at all.
  const hasFinePointer = useMediaQuery("(any-pointer: fine)");
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    enabled && hasFinePointer && thread?.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const shown = promptSuggestionToShow({
    environmentId,
    predicted: offeredPromptSuggestion(data, thread?.latestRun, runs),
    running,
    latestRunId: thread?.latestRun?.runId,
    quickPrompt,
    dismissed,
  });
  return {
    suggestion: shown?.text ?? null,
    dismiss: () => {
      if (shown === null) return;
      dismissedKeys = new Set(dismissedKeys).add(shown.key);
      for (const listener of listeners) listener();
    },
  };
}
