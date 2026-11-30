import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/prompt-suggestion";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";

import { orchestrationEnvironment } from "./orchestration";
import { useEnvironmentQuery } from "./query";
import { useQuietThreadStructure } from "./use-thread-detail";

/** The provider's predicted next prompt, while the run that produced it is the thread's latest completed run. */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell,
  serverConfig: ServerConfig | null,
): string | null {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = serverConfig?.settings.promptSuggestionsEnabled === true;
  const structure = useQuietThreadStructure(
    enabled ? scopeThreadRef(environmentId, thread.id) : null,
  );
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    enabled && thread.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  return (
    offeredPromptSuggestion(data, thread.latestRun, structure?.projection.runs ?? [])?.text ?? null
  );
}
