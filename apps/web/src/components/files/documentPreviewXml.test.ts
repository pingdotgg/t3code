import { describe, expect, it } from "vite-plus/test";
import { find, parseXml } from "./documentPreviewXml";

describe("parseXml", () => {
  it("scopes nested default and prefixed namespaces to their declaring element", () => {
    const root = parseXml(
      '<a xmlns="A" xmlns:p="P"><b><c xmlns="C" xmlns:p="Q"><p:x/></c><p:y/></b><d/></a>',
    );
    const [b, d] = root.children[0]!.children;
    expect(b?.name).toBe("{A}b");
    expect(b?.children[0]?.name).toBe("{C}c");
    expect(b?.children[0]?.children[0]?.name).toBe("{Q}x");
    expect(b?.children[1]?.name).toBe("{P}y");
    expect(d?.name).toBe("{A}d");
  });
});

describe("find", () => {
  it("returns matches in document order, skipping excluded subtrees and not descending into matches", () => {
    const root = parseXml(
      `<root><text:p id="1"><text:p id="nested"/></text:p><skip><text:p id="skipped"/></skip><a><b><p id="2"/></b></a><text:p id="3"/></root>`,
    );
    expect(find(root, "p", "skip").map((node) => node.attrs.id)).toEqual(["1", "2", "3"]);
    expect(find(root, "text:p").map((node) => node.attrs.id)).toEqual(["1", "skipped", "3"]);
  });
});
