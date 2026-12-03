import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-command-failure-string", {
  filename: "apps/web/src/components/settings/Example.tsx",
});

describe("t3code/no-raw-command-failure-string", () => {
  rule.valid(
    "allows atomCommandFailureMessage",
    `const text = atomCommandFailureMessage(result, m);`,
  );

  rule.valid(
    "allows passing squashed error to a helper or throwing it",
    `
      const error = squashAtomCommandFailure(result);
      const message = errorDisplayMessage(error, m);
      if (!message) throw squashAtomCommandFailure(result);
    `,
  );

  rule.valid("allows String on non-squash values", `const text = String(errorCode);`);

  rule.invalid(
    "reports String(squashAtomCommandFailure(result))",
    `const text = String(squashAtomCommandFailure(result));`,
  );

  rule.invalid(
    "reports String(Cause.squash(result.cause))",
    `const text = String(Cause.squash(result.cause));`,
  );

  rule.invalid(
    "reports squashAtomCommandFailure(result).toString()",
    `const text = squashAtomCommandFailure(result).toString();`,
  );

  rule.invalid(
    "reports Cause.squash(result.cause).toString()",
    `const text = Cause.squash(result.cause).toString();`,
  );

  rule.invalid(
    "reports template interpolation of squashAtomCommandFailure",
    "const text = `Failed: ${squashAtomCommandFailure(result)}`;",
  );

  rule.invalid(
    "reports template interpolation of Cause.squash",
    "const text = `Failed: ${Cause.squash(result.cause)}`;",
  );
});
