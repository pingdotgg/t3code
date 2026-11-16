import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { ComposerContextId } from "@t2code/contracts/composerContext";
import type { ComposerContextClipboardFragment } from "@t2code/contracts/composerContextClipboard";
import { writeCopiedSelectionComposerContext } from "./selectionCopyComposerContext";

const fragment: ComposerContextClipboardFragment = {
  version: 1,
  source: { environmentId: EnvironmentId.make("env-1") },
  records: [
    {
      version: 1,
      kind: "file",
      contextId: "file_1" as ComposerContextId,
      label: "index.ts",
      name: "index.ts",
      mimeType: "text/typescript",
      sizeBytes: 120,
      attachmentId: "att-1",
    },
  ],
};

describe("writeCopiedSelectionComposerContext", () => {
  it("attaches context metadata and canonicalizes matched record labels for plain and markdown copies", () => {
    const attach = vi.fn().mockResolvedValue(undefined);
    const copied =
      "Check [short](t2-context://v1/file/file_1) and [other](t2-context://v1/file/unknown_id)";
    const canonical =
      "Check [index.ts](t2-context://v1/file/file_1) and [other](t2-context://v1/file/unknown_id)";

    expect(
      writeCopiedSelectionComposerContext({ format: "plain", text: copied }, fragment, attach),
    ).toBe(true);
    expect(
      writeCopiedSelectionComposerContext({ format: "markdown", text: copied }, fragment, attach),
    ).toBe(true);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(attach).toHaveBeenNthCalledWith(1, canonical, fragment, copied);
    expect(attach).toHaveBeenNthCalledWith(2, canonical, fragment, copied);
  });

  it("leaves the native clipboard untouched for image URL copies or selections without matching records", () => {
    const attach = vi.fn().mockResolvedValue(undefined);

    expect(
      writeCopiedSelectionComposerContext(
        { format: "imageUrls", text: "[index.ts](t2-context://v1/file/file_1)" },
        fragment,
        attach,
      ),
    ).toBe(false);
    expect(
      writeCopiedSelectionComposerContext(
        { format: "plain", text: "Just plain prose with [docs](https://example.com)" },
        fragment,
        attach,
      ),
    ).toBe(false);
    expect(
      writeCopiedSelectionComposerContext(
        { format: "plain", text: "Unknown [other.ts](t2-context://v1/file/other_id)" },
        fragment,
        attach,
      ),
    ).toBe(false);
    expect(attach).not.toHaveBeenCalled();
  });
});
