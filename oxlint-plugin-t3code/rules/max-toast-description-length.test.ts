import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/max-toast-description-length", {
  filename: "apps/web/src/components/Example.tsx",
});

const long = "Agents ".repeat(30);

describe("t3code/max-toast-description-length", () => {
  rule.valid(
    "allows short descriptions on every toast entry point",
    `
      toastManager.add({ type: "error", title: "Failed", description: "Try again." });
      anchoredToastManager.add({ title: "Copied", description: gt\`Link copied.\` });
      stackedThreadToast({ type: "info", title: "Done", description: m(msg("Saved.")) });
      toastManager.update(id, { type: "success", description: "Updated." });
    `,
  );

  rule.valid(
    "does not count dynamic text",
    `
      toastManager.add({ type: "error", title: "Failed", description: errorMessage });
      toastManager.add({ title: "Failed", description: \`${long.slice(0, 150)}\${detail}\` });
      toastManager.add({ title: "Failed", description: formatError("${long}") });
    `,
  );

  rule.valid(
    "ignores description on unrelated calls",
    `showDialog({ title: "Help", description: "${long}" });`,
  );

  rule.invalid(
    "reports a long string literal",
    `toastManager.add({ type: "error", title: "Failed", description: "${long}" });`,
  );

  rule.invalid(
    "reports a long gt tagged template",
    `anchoredToastManager.add({ title: "Failed", description: gt\`${long}\` });`,
  );

  rule.invalid(
    "reports a long translated message",
    `toastManager.update(id, { title: "Failed", description: m(msg("${long}")) });`,
  );

  rule.invalid(
    "reports a long JSX description",
    `
      toastManager.add({
        title: "Failed",
        description: (
          <>
            ${long.slice(0, 120)}{" "}
            <a href="/docs">${long.slice(0, 60)}</a>
          </>
        ),
      });
    `,
  );

  rule.invalid(
    "reports the longer branch of a conditional",
    `toastManager.add({ title: "Failed", description: failed ? "Try again." : "${long}" });`,
  );

  rule.valid(
    "ignores long left-hand operand of && when right-hand text is short",
    `toastManager.add({ title: "Done", description: "${long}" && "Saved." });`,
  );

  rule.valid(
    "ignores over-limit right-hand operand of && when left-hand is an empty template literal",
    `toastManager.add({ title: "Done", description: \`\` && "${long}" });`,
  );

  rule.invalid(
    "unwraps TypeScript assertion wrappers when measuring static descriptions",
    `
      toastManager.add({ title: "Failed", description: "${long}" as const });
      toastManager.add({ title: "Failed", description: ("${long}" satisfies string) });
    `,
    (output) => assert.match(output, /Found 0 warnings and 2 errors/u),
  );

  rule.invalid(
    "compares normalized lengths so indentation does not hide an over-limit branch",
    `toastManager.add({ title: "Failed", description: failed ? "${" ".repeat(200)}" : "${long}" });`,
  );

  rule.invalid(
    "reports a stacked thread toast inside toastManager.add once",
    `toastManager.add(stackedThreadToast({ type: "error", title: "Failed", description: "${long}" }));`,
    (output) => assert.match(output, /Found 0 warnings and 1 error/u),
  );
});
