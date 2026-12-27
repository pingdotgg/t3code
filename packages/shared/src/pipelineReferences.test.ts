import { describe, expect, it } from "@effect/vitest";

import {
  extractReferences,
  extractReferenceUris,
  formatFileUri,
  formatMessageUri,
  formatReferenceToken,
  fuzzyScore,
  parsePickerQuery,
  parseReferenceUri,
  rankReferenceCandidates,
  replaceReferenceTokens,
} from "./pipelineReferences.ts";

describe("Pipeline reference grammar", () => {
  it("canonicalizes Alma and direct message aliases and escapes segments", () => {
    const message = formatMessageUri("thread id", "message(1)");
    expect(message).toBe("pipeline://thread/thread%20id/message/message%281%29");
    expect(parseReferenceUri("alma://message/thread%20id/message%281%29")).toMatchObject({
      kind: "message",
      segments: ["thread id", "message(1)"],
      uri: message,
    });
    expect(parseReferenceUri(formatFileUri("repo", "src/中文 (1).ts"))?.id).toBe(
      "repo/src/中文 (1).ts",
    );
    for (const uri of [
      "alma://thread/new",
      "pipeline://thread/a/message",
      "pipeline://bws/a/b",
      "https://example.com",
      "pipeline://crystal/%Z",
    ]) {
      expect(parseReferenceUri(uri)).toBeNull();
    }
  });

  it("preserves exact spans and deduplicates canonical references in document order", () => {
    const a = formatReferenceToken("Ring [new]", "alma://crystal/cry_a");
    const b = "@[Key](pipeline://bws/KEY)";
    const text = `before ${a}, ${b}, @[repeat](alma://crystal/cry_a) after`;
    expect(a).toBe("@[Ring new](pipeline://crystal/cry_a)");
    expect(extractReferenceUris(text)).toEqual(["pipeline://crystal/cry_a", "pipeline://bws/KEY"]);
    expect(extractReferences(text).map((hit) => text.slice(hit.start, hit.end))).toEqual([
      a,
      b,
      "@[repeat](alma://crystal/cry_a)",
    ]);
    expect(replaceReferenceTokens(text)).toBe("before @Ring new, @Key, @repeat after");
  });

  it("parses English and Chinese prefixes and keeps unknown prefixes in the query", () => {
    expect(parsePickerQuery("@CrYsTaL:mirror")).toEqual({ kind: "crystal", query: "mirror" });
    expect(parsePickerQuery("@密钥：PAY")).toEqual({ kind: "bws", query: "PAY" });
    expect(parsePickerQuery("飞书:")).toEqual({ kind: "feishu", query: "" });
    expect(parsePickerQuery("unknown:x")).toEqual({ kind: null, query: "unknown:x" });
  });

  it("ranks CJK substring and intent bigrams, then uses recency and backlink count", () => {
    expect(fuzzyScore("随机换主题", "随机切换暗色主题")).toBeGreaterThan(0);
    expect(fuzzyScore("随机换主题", "内置随机换主题按钮")).toBeGreaterThan(
      fuzzyScore("随机换主题", "随机切换暗色主题"),
    );
    expect(fuzzyScore("read", "reading", "read")).toBeGreaterThan(fuzzyScore("read", "bread"));
    expect(
      rankReferenceCandidates(
        [
          { uri: "popular", score: 20, updatedAt: "2026-12-28", backlinkCount: 99 },
          { uri: "older", score: 80, updatedAt: "2026-12-26", backlinkCount: 99 },
          { uri: "recent", score: 80, updatedAt: "2026-12-27", backlinkCount: 0 },
          { uri: "recent-linked", score: 80, updatedAt: "2026-12-27", backlinkCount: 4 },
        ],
        10,
      ).map((candidate) => candidate.uri),
    ).toEqual(["recent-linked", "recent", "older", "popular"]);
  });
});
