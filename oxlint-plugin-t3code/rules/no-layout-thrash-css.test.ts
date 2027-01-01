import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-layout-thrash-css", {
  filename: "apps/web/src/components/sidebar/ExampleRow.tsx",
});

describe("t3code/no-layout-thrash-css", () => {
  rule.valid(
    "allows compositor-friendly transitions",
    `
      import { cn } from "~/lib/utils";
      const ROW_CLASS = "flex items-center transition-[transform,opacity] duration-150";
      export function Row({ active }: { active: boolean }) {
        return (
          <div
            className={cn(
              ROW_CLASS,
              "transition-colors duration-100",
              active && "transition-opacity",
            )}
          />
        );
      }
    `,
  );

  rule.valid(
    "ignores prose strings outside class contexts",
    `const helpText = "Avoid transition-all in hot rows"; export const x = helpText;`,
  );

  rule.invalid(
    "reports transition-all in JSX className string",
    `export const Row = () => <div className="flex transition-all duration-150" />;`,
  );

  rule.invalid(
    "reports variant-prefixed transition-all inside cn()",
    `
      import { cn } from "~/lib/utils";
      export const Row = () => <div className={cn("hover:transition-all duration-200")} />;
    `,
  );

  rule.invalid(
    "reports arbitrary-variant transition-all in template literal",
    'export const Row = ({ open }: { open: boolean }) => <div className={`flex [[data-open=true]_&]:transition-all ${open ? "opacity-100" : "opacity-0"}`} />;',
  );

  rule.invalid(
    "reports transition-all in exported class constant",
    `export const BACKDROP_CLASS = "fixed inset-0 transition-all duration-200";`,
  );
});
