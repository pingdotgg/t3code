import { assert, it } from "@effect/vitest";
import { ComposerContextId } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";

import { unsentDraftSummary } from "./draftPreview.ts";

it("reads a draft's references as their labels and counts its terminal excerpts", () => {
  const image = formatComposerContextReference({
    kind: "image",
    contextId: ComposerContextId.make("image_a"),
    label: "a.png",
  });
  const terminal = formatComposerContextReference({
    kind: "terminal",
    contextId: ComposerContextId.make("terminal_1"),
    label: "Terminal 1 lines 2-4",
  });
  assert.deepStrictEqual(
    unsentDraftSummary({ text: `Look at ${image}\n${terminal}`, attachments: [{}] }),
    { preview: "Look at a.png", attachments: 2 },
  );
});
