import { useAtomValue } from "@effect/atom-react";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/prompt-suggestion";
import type {
  OrchestrationV2PromptSuggestion,
  OrchestrationV2Run,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";

const NO_SUGGESTION = Atom.make(AsyncResult.initial<OrchestrationV2PromptSuggestion>()).pipe(
  Atom.withLabel("nitro:prompt-suggestion:none"),
);
const NO_RUNS: ReadonlyArray<OrchestrationV2Run> = [];

/** apps/mobile's usePromptSuggestion: the predicted next prompt for the latest completed run. */
export function usePromptSuggestion(ref: ScopedThreadRef, enabled: boolean): string | null {
  const latestRun = useAtomValue(
    environmentThreadShells.threadShellAtom(ref),
    (shell) => shell?.latestRun ?? null,
  );
  const runs = useAtomValue(
    environmentThreadDetails.quietThreadAtom(ref),
    (thread) => thread?.projection.runs ?? NO_RUNS,
  );
  const result = useAtomValue(
    // A thread with no run has no suggestion, so it opens no subscription.
    enabled && latestRun !== null
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        })
      : NO_SUGGESTION,
  );
  const suggestion = AsyncResult.getOrElse(result, () => null);
  return offeredPromptSuggestion(suggestion, latestRun, runs)?.text ?? null;
}
