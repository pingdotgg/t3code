import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PreviewAnnotationContextRecord } from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { importPastedContext } from "./contextPaste.ts";

const here = EnvironmentId.make("local");

it("a pasted older annotation keeps the regions and drawings only its summary counts, capped, as apps/web (#53725)", () => {
  const annotation = (
    targetSummary: string,
    strokeCount?: number,
  ): PreviewAnnotationContextRecord => ({
    version: 1,
    kind: "preview-annotation",
    contextId: toKindScopedComposerContextId("preview-annotation", "ann-1"),
    label: "Preview annotation",
    annotationId: "ann-1",
    pageUrl: "http://localhost:3000/",
    pageTitle: "Home",
    comment: "Fix this",
    targetSummary,
    styleChanges: [],
    ...(strokeCount === undefined ? {} : { strokeCount }),
  });
  const pasted = (record: PreviewAnnotationContextRecord) => {
    const [imported] = importPastedContext({
      paste: {
        text: formatComposerContextReference(record),
        context: { version: 1, source: { environmentId: here }, records: [record] },
      },
      environmentId: here,
      linked: new Set(),
      existing: new Map(),
      ids: ["fresh-1"],
    }).annotations;
    return imported?.kind === "preview-annotation"
      ? [imported.regionCount, imported.strokeCount]
      : null;
  };
  assert.deepStrictEqual(pasted(annotation("2 marked regions, 3 drawings.")), [2, 3]);
  assert.deepStrictEqual(
    pasted(annotation(`${"9".repeat(400)} marked regions`, 2 ** 31)),
    [500, 500],
  );
});
