import { describe, expect, it } from "vite-plus/test";

import { parseAssistantCitationHref } from "./assistantCitations.ts";
import { collectComposerContextReferences } from "./composerContextReferences.ts";
import { resolveL3McpToolId } from "./l3McpToolPresentation.ts";
import {
  fromLegacyLink,
  fromLegacyToolName,
  legacyBranchConfigKey,
  legacyGitRef,
} from "./legacyT3.ts";
import { RESERVED_THEME_IDS } from "./themePalettes.ts";
import { hasThreadLinks, parseThreadLinkHref } from "./threadLinks.ts";
import { compactDynamicToolOutput } from "./toolOutput.ts";

describe("legacyT3", () => {
  it("maps checkpoint refs to the namespaces T3 Code wrote", () => {
    expect(legacyGitRef("refs/l3/orchestration-v2/checkpoints/a/ordinal/1")).toBe(
      "refs/t3/orchestration-v2/checkpoints/a/ordinal/1",
    );
    expect(legacyGitRef("refs/l3code/pre-refresh")).toBe("refs/t3code/pre-refresh");
    expect(legacyGitRef("refs/heads/main")).toBeNull();
  });

  it("maps merge-base config keys to the ones T3 Code wrote", () => {
    expect(legacyBranchConfigKey("branch.a.l3-merge-base")).toBe("branch.a.t3-merge-base");
    expect(legacyBranchConfigKey("branch.l3-x.l3-merge-base-ref")).toBe(
      "branch.l3-x.t3-merge-base-ref",
    );
    expect(legacyBranchConfigKey("branch.a.remote")).toBeNull();
  });

  it("rewrites legacy link schemes without moving offsets", () => {
    const text = "[a](t3-thread://v1/x) [b](t3-context://v1/file/f) t3-citation://v1/";
    expect(fromLegacyLink(text)).toBe(
      "[a](l3-thread://v1/x) [b](l3-context://v1/file/f) l3-citation://v1/",
    );
    expect(fromLegacyLink("not-t3-thread://x")).toBe("not-t3-thread://x");
  });

  it("reads thread, context and citation links T3 Code stored", () => {
    expect(hasThreadLinks("see [x](t3-thread://v1/thread-1)")).toBe(true);
    expect(parseThreadLinkHref("t3-thread://v1/thread-1")).toEqual(
      parseThreadLinkHref("l3-thread://v1/thread-1"),
    );
    expect(
      collectComposerContextReferences("[f](t3-context://v1/file/file_1)").map(
        (reference) => reference.contextId,
      ),
    ).toEqual(["file_1"]);
    const href = "l3-citation://v1/env/thread/message?text=x&start=0&end=1&prefix=&suffix=";
    expect(parseAssistantCitationHref(href)).not.toBeNull();
    expect(parseAssistantCitationHref(href.replace("l3-", "t3-"))).toEqual(
      parseAssistantCitationHref(href),
    );
  });

  it("resolves tool names T3 Code stored", () => {
    expect(fromLegacyToolName("mcp__t3-code__t3_thread_read")).toBe("mcp__l3-code__l3_thread_read");
    expect(resolveL3McpToolId("mcp__t3-code__t3_thread_read")).toBe("l3_thread_read");
    expect(resolveL3McpToolId("mcp__t3_code__send_to_user")).toBe("send_to_user");
  });

  it("reads the MCP app output key T3 Code stored", () => {
    const app = { attachmentId: "a", server: "s", tool: "t", resourceUri: "ui://x" };
    expect(compactDynamicToolOutput({ t3McpApp: app })?.l3McpApp).toEqual(app);
  });

  it("reserves the legacy built-in theme ids", () => {
    expect(RESERVED_THEME_IDS.has("t3-grove")).toBe(true);
  });
});
