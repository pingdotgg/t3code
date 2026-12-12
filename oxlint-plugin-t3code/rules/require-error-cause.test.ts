import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/require-error-cause");

describe("t3code/require-error-cause", () => {
  rule.invalid(
    "reports a mapError that drops the failure",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly path: string }) {} }

      export const program = read.pipe(Effect.mapError(() => new ReadFailed({ path: "a" })));
    `,
  );

  rule.invalid(
    "reports a catch that fails with a new error from an Effect.gen body",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly path: string }) {} }

      export const program = read.pipe(
        Effect.catch((_error) =>
          Effect.gen(function* () {
            yield* Effect.log("failed");
            return yield* Effect.fail(new ReadFailed({ path: "a" }));
          }),
        ),
      );
    `,
  );

  rule.valid(
    "allows passing the failure as cause",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly cause: unknown }) {} }

      export const program = read.pipe(Effect.mapError((cause) => new ReadFailed({ cause })));
    `,
  );

  rule.valid(
    "allows a handler that reads the failure",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly detail: string }) {} }

      export const program = read.pipe(
        Effect.mapError((error) => new ReadFailed({ detail: error.message })),
      );
    `,
  );

  rule.valid(
    "allows dropping the failure after logging it",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed {}

      export const program = read.pipe(
        Effect.tapError(Effect.logWarning),
        Effect.mapError(() => new ReadFailed()),
      );
    `,
  );

  rule.valid(
    "ignores a value an Effect.gen recovery succeeds with",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<Map<string, string>, Error>;

      export const program = read.pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            yield* Effect.log("recovering");
            return new Map<string, string>();
          }),
        ),
      );
    `,
  );

  rule.invalid(
    "reports when the logging step is not the one directly before",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed {}

      export const program = read.pipe(
        Effect.tapError(Effect.logWarning),
        Effect.flatMap(() => Effect.fail(new Error("write"))),
        Effect.mapError(() => new ReadFailed()),
      );
    `,
  );

  rule.valid(
    "ignores values a handler builds without failing with them",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<Map<string, string>, Error>;

      export const program = read.pipe(Effect.catch(() => Effect.succeed(new Map())));
    `,
  );
});
