import { describe, expect, it } from "@effect/vitest";

import type { MuseItem } from "./protocol.ts";
import { museCommandLabel, museItemStatus, museToolPresentation } from "./itemPresentation.ts";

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

  it.each(["rejected"])("does not report native %s activity as successful", (status) => {
    const native = item({ tool: "search_files", status, fallbackText: "Native explanation" });
    expect(museItemStatus(native)).toBe("failed");
    expect(museToolPresentation(native)).toMatchObject({
      status: "failed",
      output: `Muse reported ${status}.\nNative explanation`,
    });
  });

  it("names a backgrounded bash command from its description before falling back to the command", () => {
    expect(
      museCommandLabel(
        item({
          tool: "bash",
          args: JSON.stringify({ command: "sleep 12", description: "Wait for Greptile" }),
          commandText: "sleep 12",
        }),
      ),
    ).toBe("Wait for Greptile");
    expect(
      museCommandLabel(
        item({
          tool: "bash",
          args: JSON.stringify({ command: "sleep 12" }),
          commandText: "sleep 12 && echo ok",
        }),
      ),
    ).toBe("sleep 12 && echo ok");
    expect(
      museCommandLabel(
        item({
          tool: "bash",
          args: JSON.stringify({ command: "sleep 12" }),
        }),
      ),
    ).toBe("sleep 12");
  });
});
