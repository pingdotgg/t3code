import { useAtomValue } from "@effect/atom-react";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/thread-activity-announcement";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  OrchestrationPromptSuggestion,
  OrchestrationRun,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";

const NO_SUGGESTION = Atom.make(AsyncResult.initial<OrchestrationPromptSuggestion>()).pipe(
  Atom.withLabel("nitro-prompt-suggestion:none"),
);

/** The provider's predicted next prompt, while the run that produced it is the latest completed one. */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  shell: EnvironmentThreadShell | null,
  runs: ReadonlyArray<OrchestrationRun>,
): string | null {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      presentations.get(environmentId)?.serverConfig?.settings.promptSuggestionsEnabled === true,
  );
  const result = useAtomValue(
    enabled && shell?.latestRun
      ? orchestrationEnvironment.promptSuggestion({
          environmentId,
          input: { threadId: shell.id },
        })
      : NO_SUGGESTION,
  );
  return (
    offeredPromptSuggestion(
      AsyncResult.getOrElse(result, () => null),
      shell?.latestRun,
      runs,
    )?.text ?? null
  );
}
