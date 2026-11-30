import { describe, expect, it } from "vite-plus/test";

import { issueRawQueryListSort, issueRawQuerySortQualifier } from "./issue.ts";

describe("issueRawQueryListSort", () => {
  it("maps known orders, preserves custom ones, and ignores quoted text", () => {
    expect(issueRawQueryListSort("org:acme sort:updated-desc", "created")).toBe("updated");
    expect(issueRawQueryListSort("org:acme SORT:created-desc")).toBe("created");
    expect(issueRawQueryListSort("org:acme sort:comments-desc")).toBe("preserve");
    expect(issueRawQueryListSort("org:acme")).toBe("updated");
    expect(issueRawQueryListSort('"array sort:asc"', "created")).toBe("created");
    expect(issueRawQuerySortQualifier('"array sort:asc" sort:created-asc')).toBe("created-asc");
    expect(issueRawQuerySortQualifier(String.raw`"say \"x\" sort:asc"`)).toBeNull();
  });
});
