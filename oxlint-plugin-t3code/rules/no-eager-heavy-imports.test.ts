import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-eager-heavy-imports", {
  filename: "apps/web/src/routes/_chat.tsx",
});

describe("t3code/no-eager-heavy-imports", () => {
  rule.valid(
    "allows dynamic import() and type-only imports of heavy packages",
    `
      import type { FileDiffMetadata } from "@pierre/diffs";
      import { type PDFDocumentProxy } from "pdfjs-dist";

      export async function loadPdf() {
        return import("pdfjs-dist");
      }

      export async function loadMermaid() {
        return import("mermaid");
      }

      export type { FileDiffMetadata, PDFDocumentProxy };
    `,
  );

  rule.valid(
    "allows lightweight runtime imports",
    `
      import { useState } from "react";
      export const x = useState;
    `,
  );

  rule.invalid(
    "reports static import of pdfjs-dist",
    `import { getDocument } from "pdfjs-dist"; export const x = getDocument;`,
  );

  rule.invalid(
    "reports static subpath import of @pierre/diffs",
    `import { FileDiff } from "@pierre/diffs/react"; export const x = FileDiff;`,
  );

  rule.invalid("reports side-effect import of mermaid", `import "mermaid";`);

  rule.invalid(
    "reports static import of three",
    `import * as THREE from "three"; export const x = THREE;`,
  );

  rule.invalid("reports static re-export of shiki", `export { createHighlighter } from "shiki";`);

  rule.invalid(
    "reports mixed value and type import from heavy package",
    `import { type DiffsTheme, registerCustomTheme } from "@pierre/diffs"; export const x = registerCustomTheme;`,
  );
});
