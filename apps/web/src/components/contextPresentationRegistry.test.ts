import { COMPOSER_CONTEXT_KINDS } from "@t3tools/contracts/composerContext";
import { describe, expect, it } from "vite-plus/test";

import { ComposerContextReferenceChip } from "./composerContextPresentation";
import { createContextPresentationRegistry } from "./contextPresentationRegistry";
import { UserMessageContextReferenceChip } from "./chat/UserMessageContextChips";

describe("contextPresentationRegistry", () => {
  it("defines presentation capabilities for every known composer context kind", () => {
    const registry = createContextPresentationRegistry({
      handlers: [],
      fallback: () => null,
    });

    for (const kind of COMPOSER_CONTEXT_KINDS) {
      const definition = registry.definition(kind);
      expect(definition).toBeDefined();
      expect(definition.kind).toBe(kind);
      expect(definition.capabilities).toEqual({
        details: expect.stringMatching(/^(none|tooltip|popover)$/),
        expanded: expect.stringMatching(/^(none|inline-block|modal)$/),
        defaultDraftView: expect.stringMatching(/^(compact|expanded)$/),
      });
    }

    expect(registry.definition("thread-group")).toEqual({
      kind: "thread-group",
      capabilities: {
        details: "tooltip",
        expanded: "none",
        defaultDraftView: "compact",
      },
    });
  });

  it("imports composer and user message context chip registries without throwing", () => {
    expect(ComposerContextReferenceChip).toBeDefined();
    expect(UserMessageContextReferenceChip).toBeDefined();
  });
});
