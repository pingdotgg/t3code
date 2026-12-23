import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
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
      "Check [short](t3-context://v1/file/file_1) and [other](t3-context://v1/file/unknown_id)";
    const canonical =
      "Check [index.ts](t3-context://v1/file/file_1) and [other](t3-context://v1/file/unknown_id)";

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

  it("copies a shown group chip as the references it stood for", () => {
    const attach = vi.fn().mockResolvedValue(undefined);
    const copied = "See [Release](t3-context://v1/thread-group/group-0)";
    const source = "[short](t3-context://v1/file/file_1) [x](t3-context://v1/file/file_1)";
    writeCopiedSelectionComposerContext(
      { format: "markdown", text: copied },
      fragment,
      attach,
      (ref) => (ref.kind === "thread-group" ? source : undefined),
    );
    expect(attach).toHaveBeenCalledWith(
      "See [index.ts](t3-context://v1/file/file_1) [index.ts](t3-context://v1/file/file_1)",
      fragment,
      copied,
    );
  });
});
