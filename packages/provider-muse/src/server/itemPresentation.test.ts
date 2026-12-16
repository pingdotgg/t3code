import { describe, expect, it } from "@effect/vitest";

import type { MuseItem } from "./protocol.ts";
import { museItemStatus, museToolPresentation } from "./itemPresentation.ts";

const item = (fields: Partial<MuseItem>): MuseItem => ({
  itemId: "native-item",
  kind: "toolCall",
  status: "completed",
  revision: 1,
  ...fields,
});

describe("Muse item presentation", () => {
  it("keeps requested fetch URLs separate from links in the response", () => {
    const call = item({
      tool: "web_fetch",
      args: JSON.stringify({
        urls: [
          " https://one.example/docs ",
          null,
          "file:///private",
          "https://user:pass@two.example/news?token=secret#section",
        ],
      }),
    });
    const patterns = ["https://one.example/docs", "https://two.example/news"];
    const visibleOutput = "Related link: https://other.example/post";
    expect(museToolPresentation({ ...call, status: "inProgress" })).toMatchObject({
      type: "web_search",
      patterns,
    });
    expect(museToolPresentation({ ...call, visibleOutput })).toEqual({
      title: "web_fetch",
      status: "completed",
      type: "web_search",
      patterns,
      results: [{ snippet: visibleOutput }],
    });
  });

  it("preserves an edit's file and exact old/new text for the shared diff UI", () => {
    expect(
      museToolPresentation(
        item({
          tool: "edit_file",
          args: JSON.stringify({ file_path: "src/index.ts", old_string: "old\n", new_string: "" }),
        }),
      ),
    ).toMatchObject({
      type: "file_change",
      status: "completed",
      fileName: "src/index.ts",
      oldStr: "old\n",
      newStr: "",
    });
  });

  it("preserves write content and provider-supplied patches", () => {
    expect(
      museToolPresentation(
        item({
          tool: "write_file",
          args: JSON.stringify({ path: "README.md", content: "Hello\n" }),
        }),
      ),
    ).toMatchObject({ type: "file_change", newStr: "Hello\n" });
    expect(
      museToolPresentation(
        item({
          tool: "apply_patch",
          args: JSON.stringify({ path: "README.md", patch: "@@ -1 +1 @@\n-old\n+new" }),
        }),
      ),
    ).toMatchObject({ type: "file_change", diffStr: "@@ -1 +1 @@\n-old\n+new" });
  });

  it.each(["rejected", "timedOut", "handedOff"])(
    "does not report native %s activity as successful",
    (status) => {
      const native = item({ tool: "search_files", status, fallbackText: "Native explanation" });
      expect(museItemStatus(native)).toBe("failed");
      expect(museToolPresentation(native)).toMatchObject({
        status: "failed",
        output: `Muse reported ${status}.\nNative explanation`,
      });
    },
  );

  it("lists each web search hit and links a fetched page", () => {
    const search = item({
      tool: "web_search",
      args: JSON.stringify({ query: "node lts" }),
      visibleOutput: JSON.stringify({
        query: "node lts",
        results: [
          { url: "https://nodejs.org/", title: "Node.js", snippet: "Node 24 is LTS", extra: 1 },
          { url: "", title: "", snippet: "No link" },
        ],
      }),
    });
    expect(museToolPresentation(search)).toEqual({
      status: "completed",
      title: "web_search",
      type: "web_search",
      patterns: ["node lts"],
      results: [
        { url: "https://nodejs.org/", title: "Node.js", snippet: "Node 24 is LTS" },
        { snippet: "No link" },
      ],
    });
    const fetch = item({
      tool: "web_fetch",
      args: JSON.stringify({ url: "https://nodejs.org/en/about" }),
      visibleOutput: "About Node.js",
    });
    expect(museToolPresentation(fetch)).toMatchObject({
      type: "web_search",
      results: [{ url: "https://nodejs.org/en/about", snippet: "About Node.js" }],
    });
  });
});
