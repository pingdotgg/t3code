import * as Context from "effect/Context";

/**
 * How many of the newest user turns a thread's first window asks for. Unset, the server picks
 * its default; a client that opens threads on slow hardware asks for fewer and pages the rest in.
 */
export class ThreadFirstWindowTurns extends Context.Reference<number | undefined>(
  "@t3tools/client-runtime/ThreadFirstWindowTurns",
  { defaultValue: () => undefined },
) {}
