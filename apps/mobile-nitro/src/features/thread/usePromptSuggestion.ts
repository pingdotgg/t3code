import { threadPromptSuggestionsEnabled } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/thread-activity-announcement";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PromptSuggestion,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/environments.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";

const NO_SUGGESTION = Atom.make(AsyncResult.initial<OrchestrationV2PromptSuggestion>()).pipe(
  Atom.withLabel("nitro-prompt-suggestion:none"),
);

/** The provider's predicted next prompt, while the run that produced it is the latest completed one. */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  shell: EnvironmentThreadShell | null,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2PromptSuggestion | null {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      shell !== null &&
      threadPromptSuggestionsEnabled(
        presentations.get(environmentId)?.serverConfig?.settings,
        shell.id,
      ),
  );
  const result = useAtomValue(
    enabled && shell?.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: shell.id },
        })
      : NO_SUGGESTION,
  );
  return offeredPromptSuggestion(
    AsyncResult.getOrElse(result, () => null),
    shell?.latestRun,
    runs,
  );
}
