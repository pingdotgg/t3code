import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unbounded-retry");

describe("t3code/no-unbounded-retry", () => {
  rule.invalid(
    "reports a schedule that recurs forever",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(Effect.retry(Schedule.spaced("1 second")));
    `,
  );

  rule.invalid(
    "follows a const schedule in a policy object",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const BACKOFF = Schedule.exponential("100 millis");

      export const program = connect.pipe(Effect.retry({ schedule: BACKOFF, while: () => true }));
    `,
  );

  rule.invalid(
    "follows a destructured schedule",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const { backoff } = { backoff: Schedule.spaced("1 second") };

      export const program = connect.pipe(Effect.retry(backoff));
    `,
  );

  rule.valid(
    "allows a count or duration bound",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const counted = connect.pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 3 }),
      );
      export const limited = connect.pipe(
        Effect.retry(Schedule.exponential("100 millis").pipe(Schedule.upTo({ duration: "1 minute" }))),
      );
    `,
  );

  rule.valid(
    "allows a later timeout in the same pipeline",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(
        Effect.retry(Schedule.spaced("1 second")),
        Effect.timeout("30 seconds"),
      );
      export const dataFirst = Effect.retry(connect, Schedule.spaced("1 second")).pipe(
        Effect.timeout("30 seconds"),
      );
    `,
  );

  rule.invalid(
    "does not take a later argument of an unrelated call for a timeout",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      declare const first: <A>(a: A, b: unknown) => A;

      export const program = first(
        Effect.retry(connect, Schedule.spaced("1 second")),
        Effect.timeout("30 seconds"),
      );
    `,
  );
});
