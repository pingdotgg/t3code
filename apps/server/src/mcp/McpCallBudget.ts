import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/** ADR-0047's budget for one service token, applied to each caller of the audited MCP tools. */
export const CALLS_PER_MINUTE = 120;
const WINDOW_MS = 60_000;
const MAX_CALLERS = 1024;

export const makeCallBudget = (callsPerMinute: number) => {
  // Insertion order is recency, so the first key is the caller heard from longest ago.
  const callsByCaller = new Map<string, Array<number>>();
  return {
    /**
     * Counts one call and returns 0, or, when the caller already made `callsPerMinute` in the
     * last minute, counts nothing and returns the milliseconds until its oldest call ages out.
     */
    take: (caller: string, now: number): number => {
      const recent = (callsByCaller.get(caller) ?? []).filter((at) => now - at < WINDOW_MS);
      callsByCaller.delete(caller);
      if (recent.length >= callsPerMinute) {
        callsByCaller.set(caller, recent);
        return WINDOW_MS - (now - recent[recent.length - callsPerMinute]!);
      }
      callsByCaller.set(caller, [...recent, now]);
      if (callsByCaller.size > MAX_CALLERS)
        callsByCaller.delete(callsByCaller.keys().next().value!);
      return 0;
    },
  };
};

/** Per-caller call budget for audited tools; unlimited without `layer`. */
export const McpCallBudget = Context.Reference<ReturnType<typeof makeCallBudget>>(
  "t3/mcp/McpCallBudget",
  { defaultValue: () => ({ take: () => 0 }) },
);

export const layer = Layer.sync(McpCallBudget, () => makeCallBudget(CALLS_PER_MINUTE));
