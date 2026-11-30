import { useAtomValue } from "@effect/atom-react";
import {
  offeredPromptSuggestion,
  promptSuggestionToShow,
} from "@t3tools/client-runtime/state/prompt-suggestion";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { orchestrationEnvironment } from "./orchestration";
import { mobilePreferencesAtom } from "./preferences";
import { useEnvironmentQuery } from "./query";
import { useQuietThreadStructure } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";

const NO_DISMISSALS: ReadonlySet<string> = new Set();

/**
 * The provider's predicted next prompt while the run that produced it is the thread's latest
 * completed run; otherwise, after any turn, the user's quick prompt.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell,
  serverConfig: ServerConfig | null,
  running: boolean,
): string | null {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const quickPrompt = AsyncResult.isSuccess(preferences)
    ? (preferences.value.quickPrompt ?? "")
    : "";
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = serverConfig?.settings.promptSuggestionsEnabled === true;
  // The detail ref stays null until the server acknowledges a new thread; an early read caches it as deleted.
  const { selectedThreadDetailRef } = useThreadSelection();
  const ref =
    enabled &&
    thread.latestRun !== null &&
    selectedThreadDetailRef?.environmentId === environmentId &&
    selectedThreadDetailRef.threadId === thread.id
      ? selectedThreadDetailRef
      : null;
  const structure = useQuietThreadStructure(ref);
  const { data } = useEnvironmentQuery(
    ref === null
      ? null
      : orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        }),
  );
  const shown = promptSuggestionToShow({
    environmentId,
    predicted: offeredPromptSuggestion(data, thread.latestRun, structure?.projection.runs ?? []),
    running,
    latestRunId: thread.latestRun?.runId,
    quickPrompt,
    dismissed: NO_DISMISSALS,
  });
  return shown === null ? null : shown.text;
}
