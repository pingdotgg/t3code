import { describe, expect, it, vi } from "vite-plus/test";
import {
  type ComposerContextClipboardFragment,
  type ComposerContextId,
  EnvironmentId,
} from "@t3tools/contracts";
import { formatLeadingSlashSkillHref } from "../lib/enrichedLinkPresentation";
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

  it("restores rewritten leading slash skill markdown without leaking the synthetic URL", () => {
    const attach = vi.fn().mockResolvedValue(undefined);
    const rewrite = vi.fn();
    const stored = `[Ponytail-Review](${formatLeadingSlashSkillHref("/Ponytail-Review")})`;
    const copied = `Check ${stored} and [short](t3-context://v1/file/file_1)`;
    const canonical = "Check /Ponytail-Review and [index.ts](t3-context://v1/file/file_1)";

    expect(
      writeCopiedSelectionComposerContext(
        { format: "markdown", text: copied },
        fragment,
        attach,
        rewrite,
      ),
    ).toBe(true);
    expect(rewrite).toHaveBeenCalledWith(canonical, copied);
    expect(attach).not.toHaveBeenCalled();
    expect(canonical).not.toContain("t3-slash-skill://");

    attach.mockClear();
    expect(
      writeCopiedSelectionComposerContext({ format: "markdown", text: copied }, fragment, attach),
    ).toBe(true);
    expect(attach).toHaveBeenCalledWith(canonical, fragment, copied);
    expect(attach.mock.calls[0]?.[0]).not.toContain("t3-slash-skill://");
  });

  it("rewrites a selection containing only a leading slash skill link", () => {
    const rewrite = vi.fn();
    const copied = `[Ponytail-Review](${formatLeadingSlashSkillHref("/Ponytail-Review")})`;
    expect(
      writeCopiedSelectionComposerContext(
        { format: "markdown", text: copied },
        fragment,
        vi.fn(),
        rewrite,
      ),
    ).toBe(true);
    expect(rewrite).toHaveBeenCalledWith("/Ponytail-Review", copied);
  });
});
