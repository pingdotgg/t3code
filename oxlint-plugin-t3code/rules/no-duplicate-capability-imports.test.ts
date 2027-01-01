import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-duplicate-capability-imports", {
  filename: "apps/web/src/components/Example.tsx",
});

const scopedRule = createOxlintRuleHarness("t3code/no-duplicate-capability-imports", {
  filename: "apps/web/src/lib/toolCallDiff.ts",
  ruleOptions: [
    {
      bannedPackages: [
        {
          package: "diff",
          canonical: "@pierre/diffs",
          allowedFiles: ["apps/web/src/lib/toolCallDiff.ts"],
        },
      ],
    },
  ],
});

describe("t3code/no-duplicate-capability-imports", () => {
  rule.valid(
    "allows named icon imports and canonical packages",
    `
      import { BotIcon, FolderIcon } from "lucide-react";
      import { format } from "date-fns";
      import { DndContext } from "@dnd-kit/core";
      import type * as LucideTypes from "lucide-react";
      export const x = [BotIcon, FolderIcon, format, DndContext];
    `,
  );

  rule.invalid(
    "reports namespace imports of lucide-react",
    `import * as Lucide from "lucide-react"; export const x = Lucide;`,
  );

  rule.invalid(
    "reports default barrel imports of lucide-react",
    `import Lucide from "lucide-react"; export const x = Lucide;`,
  );

  rule.invalid(
    "reports lodash and subpath imports",
    `import debounce from "lodash/debounce"; export const x = debounce;`,
  );

  rule.invalid("reports moment imports", `import moment from "moment"; export const x = moment;`);

  rule.invalid(
    "reports duplicate capability libraries",
    `import { marked } from "marked"; export const x = marked;`,
  );

  rule.invalid(
    "reports dynamic imports of banned packages",
    `export const load = () => import("react-beautiful-dnd");`,
  );

  rule.invalid(
    "reports wildcard re-exports of banned barrel packages",
    `export * from "lucide-react";`,
  );

  scopedRule.valid(
    "respects per-package allowedFiles baseline entries",
    `import { structuredPatch } from "diff"; export const x = structuredPatch;`,
  );
});
