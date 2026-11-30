import { describe, expect, it } from "vite-plus/test";
import { editorDocument, editorHtml } from "./richEditor.ts";

describe("Jira visual editing", () => {
  it("keeps protected ADF and preserves the other blocks and marks through an edit", () => {
    const doc = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Before", marks: [{ type: "strong" }] }],
        },
        {
          type: "table",
          attrs: { layout: "wide", isNumberColumnEnabled: false },
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: { colspan: 2, colwidth: [160, 220], background: "#eee" },
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Merged" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "expand",
          attrs: { title: "Instructions", localId: "fixture-expand" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "Inner text" }] }],
        },
        {
          type: "mediaSingle",
          attrs: { layout: "center" },
          content: [{ type: "media", attrs: { id: "fixture-image", type: "file" } }],
        },
      ],
    };
    const html = editorHtml(doc)!;
    expect(html).toContain("<strong>Before</strong>");
    expect(html).toContain('<th colspan="2" data-jira-attrs=');
    expect(html).toContain("<details open data-jira-attrs=");
    expect(html).not.toContain("fixture-image");
    const after = editorDocument(
      html.replace("Before", "After").replace("Inner text", "Changed"),
      doc,
    );
    expect(after?.content).toEqual([
      {
        type: "paragraph",
        content: [{ type: "text", text: "After", marks: [{ type: "strong" }] }],
      },
      doc.content[1],
      {
        ...doc.content[2],
        content: [{ type: "paragraph", content: [{ type: "text", text: "Changed" }] }],
      },
      doc.content[3],
    ]);
    expect(editorDocument("<p>Removed the image by accident</p>", doc)).toBeNull();
    expect(
      editorDocument(html, {
        ...doc,
        content: doc.content.map((block) =>
          block.type === "table" ? { ...block, attrs: { layout: "default" } } : block,
        ),
      }),
    ).toBeNull();
  });

  it("saves visual formatting and restricts pasted HTML to Jira document nodes", () => {
    expect(
      editorDocument(
        '<div><b>Bold</b> <i>italic</i></div><ul><li>Item</li></ul><div><a href="javascript:alert(1)">link</a><script>alert(1)</script></div>',
      ),
    ).toEqual({
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Bold", marks: [{ type: "strong" }] },
            { type: "text", text: " " },
            { type: "text", text: "italic", marks: [{ type: "em" }] },
          ],
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [{ type: "text", text: "Item" }] }],
            },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "link" }] },
      ],
    });
  });

  it("retains expand summaries in positions where Jira cannot store an expand", () => {
    const paragraph = (text: string) => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    });
    const details =
      "<details><summary>Important instructions</summary><p>Read this first</p></details>";
    const document = editorDocument(
      `<ul><li><p>List item</p>${details}</li></ul><details><summary>Outer</summary>${details}</details>`,
    );
    const expandedText = [paragraph("Important instructions"), paragraph("Read this first")];
    expect(document?.content).toEqual([
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [paragraph("List item"), ...expandedText] }],
      },
      { type: "expand", attrs: { title: "Outer" }, content: expandedText },
    ]);
  });

  it("honors explicit defaults and removed HTML attributes while keeping Jira metadata", () => {
    const doc = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "orderedList",
          attrs: { order: 1_000_000, localId: "numbered-list" },
          content: [{ type: "listItem", content: [{ type: "paragraph" }] }],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { colspan: 2, rowspan: 2, colwidth: [160, 220], background: "#eee" },
                  content: [{ type: "paragraph" }],
                },
              ],
            },
          ],
        },
        {
          type: "codeBlock",
          attrs: { language: "typescript", localId: "code-block" },
          content: [{ type: "text", text: "const count = 2" }],
        },
      ],
    };
    const html = editorHtml(doc)!;
    const after = editorDocument(
      html
        .replace('start="1000000"', 'start="0"')
        .replace('colspan="2"', 'colspan="1"')
        .replace(' rowspan="2"', "")
        .replace(' data-language="typescript"', ""),
      doc,
    );
    expect(after?.content?.[0]?.attrs).toEqual({ order: 0, localId: "numbered-list" });
    expect(after?.content?.[1]?.content?.[0]?.content?.[0]?.attrs).toEqual({
      colspan: 1,
      background: "#eee",
    });
    expect(after?.content?.[2]?.attrs).toEqual({ localId: "code-block" });
    expect(editorDocument(editorHtml(after)!, after)).toEqual(after);
  });

  it("keeps text in unrecognized HTML elements without creating a mark", () => {
    expect(editorDocument("<p><constructor>Plain text</constructor></p>")?.content).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "Plain text" }] },
    ]);
  });
});
