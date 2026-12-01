import { describe, expect, it, vi } from "vite-plus/test";
import {
  type ComposerContextClipboardFragment,
  type ComposerContextId,
  EnvironmentId,
} from "@t3tools/contracts";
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
  it("attaches context metadata when a plain or markdown copy includes a referenced record", () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const text = "Check [index.ts](t3-context://v1/file/file_1) please";

    expect(writeCopiedSelectionComposerContext({ format: "plain", text }, fragment, write)).toBe(
      true,
    );
    expect(writeCopiedSelectionComposerContext({ format: "markdown", text }, fragment, write)).toBe(
      true,
    );
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(1, text, fragment);
    expect(write).toHaveBeenNthCalledWith(2, text, fragment);
  });

  it("leaves the native clipboard untouched for image URL copies or selections without matching records", () => {
    const write = vi.fn().mockResolvedValue(undefined);

    expect(
      writeCopiedSelectionComposerContext(
        { format: "imageUrls", text: "[index.ts](t3-context://v1/file/file_1)" },
        fragment,
        write,
      ),
    ).toBe(false);
    expect(
      writeCopiedSelectionComposerContext(
        { format: "plain", text: "Just plain prose with [docs](https://example.com)" },
        fragment,
        write,
      ),
    ).toBe(false);
    expect(
      writeCopiedSelectionComposerContext(
        { format: "plain", text: "Unknown [other.ts](t3-context://v1/file/other_id)" },
        fragment,
        write,
      ),
    ).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});
