import { UsageDay } from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { baseDirFlag } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./usage.ts"));

const CalendarDay = UsageDay.check(
  Schema.makeFilter(
    (day) => {
      const date = DateTime.make(`${day}T00:00:00Z`);
      return Option.isSome(date) && DateTime.formatIsoDate(date.value) === day;
    },
    { message: "Expected a valid calendar date (YYYY-MM-DD)." },
  ),
);

export const usageCommand = Command.make("usage").pipe(
  Command.withDescription(
    "Read usage and subscription limits as JSON from the running local server.",
  ),
  Command.withSubcommands([
    Command.make("limits", { baseDir: baseDirFlag }).pipe(
      Command.withDescription(
        "Read cached subscription limits, including their checked/reset times. Never consumes resets.",
      ),
      Command.withHandler((flags) =>
        Effect.flatMap(handlers, (module) => module.runUsage("limits", flags)),
      ),
    ),
    ...(["tokens", "cost"] as const).map((name) =>
      Command.make(name, {
        baseDir: baseDirFlag,
        since: Flag.String("since").pipe(
          Flag.withSchema(CalendarDay),
          Flag.withDescription("Inclusive first UTC day (YYYY-MM-DD). Defaults to today."),
          Flag.optional,
        ),
        until: Flag.String("until").pipe(
          Flag.withSchema(CalendarDay),
          Flag.withDescription("Inclusive last UTC day (YYYY-MM-DD). Defaults to today."),
          Flag.optional,
        ),
      }).pipe(
        Command.withDescription(
          name === "tokens"
            ? "Read token totals and per-model daily buckets."
            : "Read estimated API-equivalent cost, not subscription charges.",
        ),
        Command.withHandler((flags) =>
          Effect.flatMap(handlers, (module) => module.runUsage(name, flags)),
        ),
      ),
    ),
  ]),
);
