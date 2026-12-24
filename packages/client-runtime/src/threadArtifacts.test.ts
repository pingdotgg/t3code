import type { ThreadArtifact } from "@t3tools/contracts/threadArtifact";
import { describe, expect, it } from "vite-plus/test";

import { sortThreadArtifacts, threadArtifactHref } from "./threadArtifacts.ts";

const artifact = (artifactId: string, updatedAt: string): ThreadArtifact => ({
  url: `https://claude.ai/code/artifact/${artifactId}`,
  artifactId,
  title: artifactId,
  publishedAt: "2026-12-01T00:00:00.000Z",
  updatedAt,
});

describe("threadArtifacts", () => {
  it("lists the last updated artifact first without reordering the thread's own list", () => {
    const artifacts = [
      artifact("first", "2026-12-02T10:00:00Z"),
      artifact("republished", "2026-12-02T10:00:00.500Z"),
      artifact("oldest", "2026-12-01T10:00:00.000Z"),
    ];
    expect(sortThreadArtifacts(artifacts).map((entry) => entry.artifactId)).toEqual([
      "republished",
      "first",
      "oldest",
    ]);
    expect(artifacts[0]?.artifactId).toBe("first");
  });

  it.each([
    ["https://claude.ai/code/artifact/a", "https://claude.ai/code/artifact/a"],
    ["http://claude.ai/code/artifact/a", null],
    ["javascript:alert(1)", null],
    ["not a url", null],
  ])("opens only https links: %s", (url, href) => {
    expect(threadArtifactHref(url)).toBe(href);
  });
});
