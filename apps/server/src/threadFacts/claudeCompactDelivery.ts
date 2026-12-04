import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";

import { THREAD_FACTS_APP_CONTEXT_KEY } from "./threadFacts.ts";

type AppContext = NonNullable<ProviderAdapterV2TurnInput["appContext"]>;

export function makeThreadFactsCompactDelivery() {
  let entry: AppContext[number] | undefined;
  let pending: { key: string; digest: string } | undefined;

  return {
    onTurnStart(appContext: AppContext | undefined) {
      entry = appContext?.find(({ key }) => key === THREAD_FACTS_APP_CONTEXT_KEY);
      pending = undefined;
    },
    sessionStartHook(
      delivered: Map<string, string>,
      digest: (text: string) => string,
    ): HookCallbackMatcher {
      return {
        hooks: [
          (input) => {
            if (
              input.hook_event_name !== "SessionStart" ||
              input.source !== "compact" ||
              entry === undefined
            ) {
              return Promise.resolve({});
            }
            const { key, text } = entry;
            const entryDigest = digest(text);
            delivered.set(key, entryDigest);
            pending = { key, digest: entryDigest };
            return Promise.resolve({
              hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: `<external_${key}>${text}</external_${key}>`,
              },
            });
          },
        ],
      };
    },
    onCompactBoundary(delivered: Map<string, string>) {
      if (pending === undefined) return;
      delivered.set(pending.key, pending.digest);
      pending = undefined;
    },
  };
}
