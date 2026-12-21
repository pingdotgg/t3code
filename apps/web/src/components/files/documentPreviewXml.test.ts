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

  it("handles comments, literal CDATA, EOL normalization, entities, and namespace collisions", () => {
    const doc = parseXml(
      '<?xml version="1.0" encoding="UTF-8"?>\n<a x="1\r\n2\r3\t4">hi<!-- c -->there<![CDATA[<x>&amp;\r\ny]]>a\r\nb\rc</a>',
    );
    const a = doc.children[1]!;
    expect(a.attrs.x).toBe("1\n2\n3\t4");
    expect(a.children.map((node) => node.text)).toEqual(["hithere", "<x>&amp;\ny", "a\nb\nc"]);

    expect(parseXml("<a>&abcdefghijklmnopqrst;</a>").children[0]?.children[0]?.text).toBe(
      "&abcdefghijklmnopqrst;",
    );
    expect(
      parseXml('<a xmlns:p="urn:x" xmlns:q="urn:x" p:k="1" q:k="2"/>').children[0]?.attrs,
    ).toEqual({
      "xmlns:p": "urn:x",
      "xmlns:q": "urn:x",
      "{urn:x}k": "2",
    });
    expect(parseXml('<?xml-stylesheet type="text/css" href="a.css"?><a/>').children[0]?.name).toBe(
      "?xml-stylesheet",
    );
    expect(parseXml('<a x="a & b"/>').children[0]?.attrs.x).toBe("a & b");
  });

  it.each([
    ["named entity over 20 chars", "<a>&DoubleLongLeftRightArrow;</a>"],
    ["declaration terminator inside quoted attr", '<?xml version="?>"?><a/>'],
    ["raw ampersand in text", "<a>a & b</a>"],
    ["raw < in attribute", '<a x="1<2"/>'],
    ["duplicate raw attribute", '<a x="1" x="2"/>'],
    ["reserved prototype tag", "<prototype/>"],
    ["mismatched closing tag", "<a></b>"],
    ["unclosed CDATA", "<a><![CDATA[x</a>"],
  ])("rejects invalid XML via fallback: %s", (_, xml) => {
    expect(() => parseXml(xml)).toThrowError(expect.objectContaining({ code: "xml-invalid" }));
  });

  it("enforces nesting depth and node limits via fallback", () => {
    expect(() => parseXml(`${"<a>".repeat(100)}x${"</a>".repeat(100)}`)).not.toThrow();
    expect(() => parseXml(`${"<a>".repeat(101)}x${"</a>".repeat(101)}`)).toThrowError(
      expect.objectContaining({ code: "xml-too-deep" }),
    );
    expect(() => parseXml(`<root>${"<a/>".repeat(100_000)}</root>`)).toThrowError(
      expect.objectContaining({ code: "xml-too-much-content" }),
    );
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
