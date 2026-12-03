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

  it("sets viewedImagePath only on image reads", () => {
    const imageRead = museToolPresentation(
      item({
        tool: "read_file",
        args: JSON.stringify({ file_path: "/tmp/shot.png" }),
      }),
    );
    const viewImage = museToolPresentation(
      item({
        tool: "view_image",
        args: JSON.stringify({ path: "screens/preview.webp" }),
      }),
    );
    const textRead = museToolPresentation(
      item({
        tool: "read_file",
        args: JSON.stringify({ file_path: "src/index.ts" }),
      }),
    );
    const otherTool = museToolPresentation(
      item({
        tool: "search_files",
        args: JSON.stringify({ path: "/tmp/shot.png" }),
      }),
    );
    const mcpRead = museToolPresentation(
      item({
        tool: "mcp__custom__read_file",
        args: JSON.stringify({ path: "/tmp/shot.png" }),
      }),
    );
    expect(imageRead).toMatchObject({ type: "dynamic_tool", viewedImagePath: "/tmp/shot.png" });
    expect(viewImage).toMatchObject({
      type: "dynamic_tool",
      viewedImagePath: "screens/preview.webp",
    });
    expect(textRead.type === "dynamic_tool" ? textRead.viewedImagePath : undefined).toBeUndefined();
    expect(
      otherTool.type === "dynamic_tool" ? otherTool.viewedImagePath : undefined,
    ).toBeUndefined();
    expect(mcpRead.type === "dynamic_tool" ? mcpRead.viewedImagePath : undefined).toBeUndefined();
  });
});
