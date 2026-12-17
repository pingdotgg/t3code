import { describe, expect, it } from "vite-plus/test";
import { find, parseXml } from "./documentPreviewXml";

describe("find", () => {
  it("returns matches in document order, skipping excluded subtrees and not descending into matches", () => {
    const root = parseXml(
      `<root><text:p id="1"><text:p id="nested"/></text:p><skip><text:p id="skipped"/></skip><a><b><p id="2"/></b></a><text:p id="3"/></root>`,
    );
    expect(find(root, "p", "skip").map((node) => node.attrs.id)).toEqual(["1", "2", "3"]);
    expect(find(root, "text:p").map((node) => node.attrs.id)).toEqual(["1", "skipped", "3"]);
  });
});
