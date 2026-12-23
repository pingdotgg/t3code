import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { baseDirFlag } from "./serverFlags.ts";
import { DurationFromString } from "./durationFlag.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./trace.ts"));

const traceSummaryFlags = {
  baseDir: baseDirFlag,
  since: Flag.String("since").pipe(
    Flag.withSchema(DurationFromString),
    Flag.withDescription("Only count spans that ended in this window, for example 30m or 2h."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("Number of span names to show, busiest first."),
    Flag.withDefault(25),
  ),
};
export type SummarizeTraceFlags = Command.Command.Config.Infer<typeof traceSummaryFlags>;

const traceSummaryCommand = Command.make("summary", traceSummaryFlags).pipe(
  Command.withDescription("Summarize the local server trace file: counts, rates, and latency."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.summarizeTrace(flags)),
  ),
);

export const traceCommand = Command.make("trace").pipe(
  Command.withDescription("Inspect the local server trace file."),
  Command.withSubcommands([traceSummaryCommand]),
);
