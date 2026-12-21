import { WS_METHODS } from "@t3tools/contracts";
import { answer } from "@t3tools/client-runtime/testkit/Wire";

import { usageBucket, usageSummary } from "../fixtures/Usage.ts";
import type { ServerContext } from "./Context.ts";

/** The token usage the server reads from its agents' logs. */
export interface UsageOptions {
  /**
   * The buckets every summary holds, whatever days it asks for; one Claude and one Codex model on
   * the last day asked for unless set.
   */
  readonly buckets?: ReadonlyArray<Parameters<typeof usageBucket>[0]>;
}

/** Usage summaries over the days asked for, as the server reads them. */
export const install = (ctx: ServerContext, options: UsageOptions = {}) => {
  const summaries = answer(ctx.host, WS_METHODS.serverGetUsageSummary, (input) =>
    usageSummary({
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      timeZone: input.timeZone,
      buckets: (
        options.buckets ?? [
          { day: input.untilDay, provider: "claude", model: "claude-opus-4-5" },
          { day: input.untilDay, provider: "codex", model: "gpt-5.5", costUsd: 1.7 },
        ]
      ).map(usageBucket),
    }),
  );
  return { summaries };
};

export type FakeUsage = ReturnType<typeof install>;
