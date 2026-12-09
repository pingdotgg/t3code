import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/prefer-catch-tags");

describe("t3code/prefer-catch-tags", () => {
  rule.valid(
    "allows Effect.catchTags",
    `
      import * as Effect from "effect/Effect";

      export const program = Effect.fail({ _tag: "A" } as const).pipe(
        Effect.catchTags({ A: () => Effect.void }),
      );
    `,
  );

  rule.valid(
    "ignores catchTag on other modules",
    `
      import * as Stream from "effect/Stream";

      export const recover = Stream.catchTag("A", () => Stream.empty);
    `,
  );

  rule.invalid(
    "reports Effect.catchTag",
    `
      import * as Effect from "effect/Effect";

      export const program = Effect.fail({ _tag: "A" } as const).pipe(
        Effect.catchTag("A", () => Effect.void),
      );
    `,
    (output) => {
      assert.match(output, /Effect\.catchTags\(\{ Tag: handler \}\)/);
    },
  );

  rule.invalid("reports a named catchTag import", `import { catchTag } from "effect/Effect";`);
});
