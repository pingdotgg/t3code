// @effect-diagnostics-next-line nodeBuiltinImport:off -- reads one binary test fixture.
import * as NodeFS from "node:fs";
import JSZip from "jszip";
import { openRtf, openNotebook, openDocument } from "./extendedDocumentPreview";
import { openEpub } from "./epubPreview";
import { parseXml } from "./documentPreviewXml";
import { unlockOpenDocument } from "./openDocumentEncryption";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ProjectReadFileError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  promptFileCommentEntries,
  remapFileCommentAnnotations,
  restoreFileCommentAnnotations,
} from "./fileCommentAnnotations";
import { buildFileReviewComment } from "~/reviewCommentContext";
import {
  filePreviewReadErrorMessage,
  isMarkdownPreviewFile,
  resolveFilePreviewPath,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";

const decodeReadError = Schema.decodeSync(ProjectReadFileError);

describe("file preview read errors", () => {
  // regression: #15628 read errors from servers without attempted paths keep their own message
  it("preserves the public message from older servers", () => {
    const error = decodeReadError({
      _tag: "ProjectReadFileError",
      message: "Legacy file read failure.",
    });
    expect(filePreviewReadErrorMessage(error)).toBe("Legacy file read failure.");
  });
});

describe("file comment annotations", () => {
  it("restores this file's comments under their last line, without quotes", () => {
    const comment = (id: string, filePath: string, startLine: number, text: string) =>
      buildFileReviewComment({ id, filePath, startLine, endLine: 3, text, contents: "a\nb\nc\n" });

    expect(
      restoreFileCommentAnnotations(
        [
          comment("range", "a.ts", 1, "First"),
          comment("quote", "a.ts", 3, ""),
          comment("other-file", "b.ts", 3, "Elsewhere"),
          { ...comment("diff", "a.ts", 3, "In a diff"), sectionId: "turn:1" },
          comment("single", "a.ts", 3, "Second"),
          { ...comment("changed", "a.ts", 3, "Code changed"), diff: "old" },
        ],
        "a.ts",
        "a\nb\nc\n",
      ),
    ).toEqual([
      {
        lineNumber: 3,
        metadata: {
          entries: [
            {
              id: "range",
              kind: "comment",
              startLine: 1,
              endLine: 3,
              text: "First",
            },
            {
              id: "single",
              kind: "comment",
              startLine: 3,
              endLine: 3,
              text: "Second",
            },
          ],
        },
      },
    ]);
  });

  it("keeps an annotation range attached when Pierre remaps its anchor line", () => {
    expect(
      remapFileCommentAnnotations([
        {
          lineNumber: 20,
          metadata: {
            entries: [
              {
                id: "comment-1",
                kind: "comment",
                startLine: 7,
                endLine: 16,
                text: "Keep this guarded.",
              },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        lineNumber: 20,
        metadata: {
          entries: [
            {
              id: "comment-1",
              kind: "comment",
              startLine: 11,
              endLine: 20,
              text: "Keep this guarded.",
            },
          ],
        },
      },
    ]);
  });

  it("shows only drafts and comments still in the prompt", () => {
    const entry = (id: string, kind: "draft" | "comment") => ({
      id,
      kind,
      startLine: 3,
      endLine: 3,
      text: "",
    });
    expect(
      promptFileCommentEntries(
        [entry("sent", "comment"), entry("new", "draft"), entry("kept", "comment")],
        new Set(["kept"]),
      ),
    ).toEqual([entry("new", "draft"), entry("kept", "comment")]);
  });
});

describe("isMarkdownPreviewFile", () => {
  it("recognizes markdown and MDX files case-insensitively", () => {
    expect(isMarkdownPreviewFile("README.md")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.MDX")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.MARKDOWN")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.mdown")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.mkd")).toBe(true);
  });
});

describe("resolveFilePreviewPath", () => {
  it.each([
    ["/repo/project", null],
    ["/repo/project/", null],
    [".", null],
    [null, null],
    ["/repo/project/src", "/repo/project/src"],
    ["/repo/project/src/main.ts", "/repo/project/src/main.ts"],
    ["src/main.ts", "src/main.ts"],
    ["/repo/project-other", "/repo/project-other"],
  ])("opens %s in the appropriate workspace surface", (path, expected) => {
    const relativePath = resolveFilePreviewPath(path, "/repo/project");
    expect(relativePath).toBe(expected);
    if (expected === null) {
      expect(
        shouldShowFileExplorer({ relativePath, explorerOpen: false, attachmentOpen: false }),
      ).toBe(true);
    }
  });
});

describe("workspaceAssetResource", () => {
  const input = {
    kind: "workspace-file" as const,
    threadRef: {
      environmentId: "env" as ScopedThreadRef["environmentId"],
      threadId: "thread-1" as ScopedThreadRef["threadId"],
    },
    workspaceRoot: "/repo",
    absolutePath: "/repo/docs/index.html",
  };

  // regression: #21067 images outside the workspace load through the host media resource
  it("serves a file outside the workspace as host media and keeps workspace files on workspace access", () => {
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: false }),
    ).toEqual({ _tag: "media-file", threadId: "thread-1", path: "/tmp/screenshots/shot.png" });
    expect(workspaceAssetResource({ ...input, draft: false })).toEqual({
      _tag: "workspace-file",
      threadId: "thread-1",
      path: "/repo/docs/index.html",
    });
  });

  it("names the workspace root for a draft, which the server cannot resolve from a thread", () => {
    expect(workspaceAssetResource({ ...input, draft: true })).toEqual({
      _tag: "draft-workspace-file",
      cwd: "/repo",
      path: "/repo/docs/index.html",
    });
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: true }),
    ).toEqual({ _tag: "draft-workspace-file", cwd: "/repo", path: "/tmp/screenshots/shot.png" });
  });
});

describe("document preview contents", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;

  it.each([
    ["control symbols", String.raw`{\rtf1 Jean\_Luc\-X\~Y}`, "Jean\u2011Luc\u00adX\u00a0Y"],
    [
      "named spaces, joiners and direction marks",
      String.raw`{\rtf1 A\tab B\emspace C\enspace D\qmspace E\zwj F\zwnj G\zwbo H\ltrmark I\rtlmark J}`,
      "A\tB\u2003C\u2002D\u2005E\u200dF\u200cG\u200bH\u200eI\u200fJ",
    ],
    ["a Unicode fallback", String.raw`{\rtf1 Jean\u8209\_Luc}`, "Jean\u2011Luc"],
    [
      "visible text around hidden character formatting",
      String.raw`{\rtf1 A{\v hidden{\v0 B}hidden}C\v hidden\v0 D\v hidden\plain E}`,
      "ABCDE",
    ],
    ["a tracked replacement", String.raw`{\rtf1 aaa{\deleted bbb}{\revised BBB}ccc}`, "aaaBBBccc"],
    [
      "text after a deletion reset",
      String.raw`{\rtf1 A\deleted old\deleted0 B\deleted old\plain C}`,
      "ABC",
    ],
    [
      "text around a deleted Unicode span",
      String.raw`{\rtf1 A{\deleted\uc1\u945\deleted0 old}B}`,
      "AB",
    ],
    [
      "nested table cells",
      String.raw`{\rtf1\ansi\trowd\cellx3000\pard\intbl\itap2 Inner A\nestcell\pard\intbl\itap2 Inner B\nestcell{\*\nesttableprops\trowd\cellx1500\cellx3000\nestrow}\pard\intbl\itap1\cell\row}`,
      "Inner A\tInner B\t",
    ],
  ])("keeps the text of %s", (_name, source, expected) => {
    const result = openRtf(bytes(source));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html.replaceAll(/<[^>]*>/g, "")).toBe(expected);
  });

  it("keeps page breaks and the body table state out of RTF footnotes", () => {
    const pages = (source: string) => {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages.map((page) => page.html);
    };
    expect(pages(String.raw`{\rtf1\ansi Body{\footnote First\par\page Second}}`)).toEqual([
      "<p data-rtf-whitespace>Body</p><hr><p data-rtf-whitespace>First<br>Second</p>",
    ]);
    expect(
      pages(
        String.raw`{\rtf1\ansi\trowd\cellx2000\intbl Body{\footnote First\par\page Second}\line Continued\cell\row}`,
      ),
    ).toEqual([
      "<p data-rtf-whitespace>Body Continued\t<br></p><hr><p data-rtf-whitespace>First<br>Second</p>",
    ]);
    expect(pages(String.raw`{\rtf1\ansi Body\page{\footnote First\page Second}}`)).toEqual([
      "<p data-rtf-whitespace>Body</p>",
      "<p data-rtf-whitespace></p><hr><p data-rtf-whitespace>First<br>Second</p>",
    ]);
  });

  it("starts an RTF page at every paragraph that still has page break before", () => {
    const pages = (source: string) => {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages.map((page) => page.html.replaceAll(/<[^>]*>/g, ""));
    };
    for (const [source, expected] of [
      // The property lasts until \pard, so later paragraphs also start new pages.
      [
        String.raw`\pard\pagebb One\par Two\par{\b Three}\par\pard Close\par`,
        ["One", "Two", "ThreeClose"],
      ],
      [String.raw`\pard\pagebb A\par\line B\par\par\pard C\par`, ["A", "B", "C"]],
      [String.raw`\pard\pagebb A\par\chftn{\footnote\pard N}B\par`, ["A", "1BN"]],
      [String.raw`\pard\pagebb A\par\pagebb0 B\par`, ["AB"]],
      // A group scopes the property, so the paragraph after the group keeps its page.
      [String.raw`\pard A\par{\pagebb B\par}C\par`, ["A", "BC"]],
      [String.raw`\pard\pagebb A\par{\pard B\par}C\par`, ["AB", "C"]],
      [String.raw`\pard\pagebb A\par{\pard}B\par`, ["A", "B"]],
      // A group that sets the property and closes before any text breaks no page.
      [String.raw`\pard A\par{\pagebb}B\par C\par`, ["ABC"]],
      [String.raw`\pard X\par\pard\pagebb A{\pagebb}B\par`, ["X", "AB"]],
      // A row, section or column break has no \par, so its next paragraph still breaks.
      [String.raw`\pard A\sect\sectd\pard\pagebb B\par`, ["A", "B"]],
      [String.raw`\pard A\column\pard\pagebb B\par`, ["A", "B"]],
      [String.raw`\pard\intbl A\cell\row\pard\pagebb B\par`, ["A\t", "B"]],
    ] as const)
      expect(pages(`{\\rtf1${source}}`), source).toEqual(expected);
  });

  it("shows RTF footnotes after the page text", () => {
    // LibreOffice Writer marks the footnote destination with \*; Word does not.
    const libreOffice = String.raw`{\rtf1\ansi{\pard The north region}{{\super \chftn{\*\footnote \chftn\pard\plain \s24\fi-340\li340{
\tab Hold the obsolete value apart.}
}}
}{
 is ready.}
\par }`;
    const word = String.raw`{\rtf1\ansi\pard The shipment left.{\cs16\super \chftn }{\footnote \pard\plain \s15 {\cs16\super \chftn } Inspect the seals.} Finance booked revenue.\par}`;
    const html = (source: string) => {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    expect(html(libreOffice)).toBe(
      "<p data-rtf-whitespace>The north region<sup>1</sup> is ready.<br></p><hr><p data-rtf-whitespace><sup>1</sup>\tHold the obsolete value apart.</p>",
    );
    expect(html(word)).toBe(
      "<p data-rtf-whitespace>The shipment left.<sup>1</sup> Finance booked revenue.<br></p><hr><p data-rtf-whitespace><sup>1</sup> Inspect the seals.</p>",
    );
  });

  it.each(["?", String.raw`\'3f`, String.raw`\\`])(
    "consumes skipped rich text Unicode fallback %s",
    (fallback) => {
      const result = openRtf(bytes(String.raw`{\rtf1{\*\unknown\u945` + fallback + "}Hello}"));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>Hello</p>");
    },
  );

  it("keeps successive rows of a nested RTF table on separate lines", () => {
    const source = String.raw`{\rtf1\ansi
\pard Before table\par
\trowd\cellx3000
\pard\intbl\itap2 Item\nestcell\pard\intbl\itap2 Quantity\nestcell
{\*\nesttableprops\trowd\cellx1500\cellx3000\nestrow}{\nonesttables\par}
\pard\intbl\itap2 Bolts\nestcell\pard\intbl\itap2 Four\nestcell
{\*\nesttableprops\trowd\cellx1500\cellx3000\nestrow}{\nonesttables\par}
\pard\intbl\itap1\cell\row
\pard After table\par
}`;
    const result = openRtf(bytes(source));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Before table<br>Item\tQuantity\t<br>Bolts\tFour\t<br>After table<br></p>",
    );
  });

  it.each([
    ["a child destination", String.raw`A{\*\nesttableprops{\*\vendor\nestrow}\nestrow}B`, "A<br>B"],
    [
      "a compatibility paragraph",
      String.raw`{\intbl\itap2 A\nestcell}{\*\nesttableprops\nestrow}{\nonesttables\par}{\intbl\itap2 B\nestcell}{\*\nesttableprops\nestrow}`,
      "A\t<br>B\t<br>",
    ],
    [
      "an ungrouped row marker",
      String.raw`\intbl A\nestcell\nestrow B\nestcell\nestrow`,
      "A\t<br>B\t<br>",
    ],
  ])("keeps nested row boundaries with %s", (_name, source, expected) => {
    const result = openRtf(bytes(String.raw`{\rtf1\ansi ` + source + "}"));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${expected}</p>`);
  });

  it("reads EPUB chapters independently of the total rendered size", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine>' +
          '<itemref idref="a"/>'.repeat(30) +
          "</spine></package>",
      )
      .file("chapter.xhtml", "<html><body>" + "<figcaption/>".repeat(30_000) + "</body></html>");
    const book = await openEpub(archive);
    expect(book.chapters).toHaveLength(30);
    expect((await book.page(29)).html).toBe("<figcaption></figcaption>".repeat(30_000));
  });

  it("links EPUB hrefs to a spine item rendered through its manifest fallback", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="intro" href="intro.xhtml" media-type="application/xhtml+xml"/>
          <item id="chapter" href="chapter.txt" media-type="text/plain" fallback="fallback"/>
          <item id="fallback" href="fallback.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="intro"/><itemref idref="chapter"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="intro.xhtml">Intro</a></li>
          <li><a href="chapter.txt">Reference</a></li>
        </ol></nav></body></html>`,
      )
      .file("intro.xhtml", '<html><body><a href="chapter.txt">Read Reference</a></body></html>')
      .file("chapter.txt", "Reference details")
      .file("fallback.xhtml", "<html><body><p>Reference details</p></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Intro" },
      { index: 1, title: "Reference" },
    ]);
    expect((await book.page(0)).html).toBe('<a href="#" data-epub-index="1">Read Reference</a>');
    expect((await book.page(1)).html).toBe("<p>Reference details</p>");
  });

  it("keeps same-page EPUB links and prefers the explicit spine entry", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="foreign" href="foreign.txt" media-type="text/plain" fallback="shared"/>
          <item id="shared" href="shared.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="foreign"/><itemref idref="shared"/></spine></package>`,
      )
      .file("foreign.txt", "Foreign")
      .file(
        "shared.xhtml",
        '<html><body><p id="note">Note</p><a href="#note">here</a><a href="shared.xhtml">shared</a></body></html>',
      );
    const book = await openEpub(archive);
    expect((await book.page(0)).html).toContain(
      '<a href="#" data-epub-index="0" data-epub-anchor="note">here</a><a href="#" data-epub-index="1">shared</a>',
    );
  });

  it("links EPUB anchors with a query and no path to the current chapter", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "chapter.xhtml",
        '<html><body><p id="note">Hi</p><a href="#note">control</a><a href="?x=1#note">query</a></body></html>',
      );
    const { html } = await (await openEpub(archive)).page(0);
    expect(html).toContain('<a href="#" data-epub-index="0" data-epub-anchor="note">query</a>');
  });

  it("skips broken EPUB encryption metadata and reports declared DRM", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file("chapter.xhtml", "<html><body><p>Hello</p></body></html>");
    const namespace = 'xmlns="http://www.w3.org/2001/04/xmlenc#"';
    for (const metadata of ["<encryption>", `<EncryptedData ${namespace}/>`]) {
      archive.file("META-INF/encryption.xml", metadata);
      expect((await (await openEpub(archive)).page(0)).html).toBe("<p>Hello</p>");
    }
    archive.file(
      "META-INF/encryption.xml",
      `<EncryptedData ${namespace}><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/></EncryptedData>`,
    );
    await expect(openEpub(archive)).rejects.toMatchObject({ code: "epub-drm" });
  });

  it("reports the aggregate OpenDocument decryption limit for supported encryption", async () => {
    const parts = Array.from(
      { length: 3 },
      (_, index) => `<m:file-entry m:full-path="part-${index}.xml" m:size="1">
        <m:encryption-data m:checksum-type="SHA1/1K" m:checksum="AA==">
          <m:algorithm m:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc" m:initialisation-vector="AA=="/>
          <m:key-derivation m:key-derivation-name="PBKDF2" m:iteration-count="1000000" m:salt="AA=="/>
        </m:encryption-data>
      </m:file-entry>`,
    );
    const archive = new JSZip().file(
      "META-INF/manifest.xml",
      `<m:manifest xmlns:m="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">${parts.join("")}</m:manifest>`,
    );
    await expect(unlockOpenDocument(archive, "open me")).rejects.toMatchObject({
      code: "office-decryption-limit",
    });
  });

  it("decodes rich text formatting and Unicode without showing hidden destinations", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\fonttbl{\f0 Hidden font;}}Hello \b bold\b0\par Unicode: \u945?{\*\unknown hidden\_\emspace\zwj}{\field{\*\fldinst HYPERLINK "https://example.com"}{\fldrslt visible}}}`,
      ),
    );
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    const html = result.pages[0]!.html;
    expect(html.replaceAll(/<[^>]*>/g, "")).toBe("Hello boldUnicode: αvisible");
    expect(html).toContain("<strong>");
    expect(html).not.toContain("https:");
    const styled = openRtf(
      bytes(
        "{\\rtf1\\ansi\\b \\uc0\\u55357 \\u56960  Launch\\b0  \\i\\uc1\\u-10187?\\u-8904?\\i0}",
      ),
    );
    if (styled.type !== "document") throw new Error("Expected document");
    expect(styled.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><strong>🚀 Launch</strong> <em>𝔸</em></p>",
    );
    const fallbacks = openRtf(bytes("{\\rtf1\\b\\uc1\\u-10179\\_\\uc0\\u-8576 }"));
    if (fallbacks.type !== "document") throw new Error("Expected document");
    expect(fallbacks.pages[0]!.html).toBe("<p data-rtf-whitespace><strong>🚀</strong></p>");
    const longFallback = openRtf(bytes(String.raw`{\rtf1\ansi\uc11\u945abcdefghijkZ}`));
    if (longFallback.type !== "document") throw new Error("Expected document");
    expect(longFallback.pages[0]!.html).toBe("<p data-rtf-whitespace>αZ</p>");
    const joined = openRtf(bytes(String.raw`{\rtf1\ansi kit 42-\zwnbo A}`));
    if (joined.type !== "document") throw new Error("Expected document");
    expect(joined.pages[0]!.html).toBe("<p data-rtf-whitespace>kit 42-\u2060A</p>");
    const escapedBreak = openRtf(bytes("{\\rtf1\\b A\\u66\\\nC\\par D}"));
    if (escapedBreak.type !== "document") throw new Error("Expected document");
    expect(escapedBreak.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><strong>ABC</strong><br><strong>D</strong></p>",
    );
    const separators = openRtf(bytes(String.raw`{\rtf1\uc0 A\u8232 B\u8233 \pagebb C}`));
    if (separators.type !== "document") throw new Error("Expected document");
    expect(separators.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>A<br>B<br></p>",
      "<p data-rtf-whitespace>C</p>",
    ]);
    // \pard and \intbl can follow the lines they format, even past a hidden footnote.
    const lateTableProperties = openRtf(
      bytes(
        String.raw`{\rtf1\trowd\cellx2000\pard A\'0aB\line C{\v\footnote hidden}\intbl\par D\u10?E\cell\row F\'0a{\b G}\line H\pard\par}`,
      ),
    );
    if (lateTableProperties.type !== "document") throw new Error("Expected document");
    expect(lateTableProperties.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A B C D E\t<br>F\n<strong>G</strong><br>H<br></p>",
    );
    // A nested group's own table state stays out of the lines around it, and a text box keeps its own.
    const nestedTableState = openRtf(
      bytes(
        String.raw`{\rtf1\trowd\pard\intbl A\line B{\pard}\cell\row\pard {\shp{\*\shpinst{\shptxt\pard C\line D}}}{\intbl E\cell\row}\par}`,
      ),
    );
    if (nestedTableState.type !== "document") throw new Error("Expected document");
    expect(nestedTableState.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A B\t<br>C<br>DE\t<br><br></p>",
    );
    const textBoxParagraph = openRtf(
      bytes(String.raw`{\rtf1 A\line B{\shptxt inner\par}\intbl\cell\row}`),
    );
    if (textBoxParagraph.type !== "document") throw new Error("Expected document");
    expect(textBoxParagraph.pages[0]!.html).toBe("<p data-rtf-whitespace>A Binner<br>\t<br></p>");
    const boxPage = openRtf(
      bytes(String.raw`{\rtf1 A\line B{\shptxt C\page D\line E}F\line G\intbl\cell\row}`),
    );
    if (boxPage.type !== "document") throw new Error("Expected document");
    expect(boxPage.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>A<br>BC</p>",
      "<p data-rtf-whitespace>D<br>EF G\t<br></p>",
    ]);
    const unfinishedParagraph = openRtf(bytes(String.raw`{\rtf1 First\page Last\line}`));
    if (unfinishedParagraph.type !== "document") throw new Error("Expected document");
    expect(unfinishedParagraph.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>First</p>",
      "<p data-rtf-whitespace>Last<br></p>",
    ]);
    const underlines = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\ul single} {\uldb double\uldb0  plain} {\ulw words} {\uld dotted} {\ulwave wave} {\ulc1 color}}`,
      ),
    );
    if (underlines.type !== "document") throw new Error("Expected document");
    expect(underlines.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><u>single</u> <u>double</u> plain <u>words</u> <u>dotted</u> <u>wave</u> color</p>",
    );
    const scripts = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\strike old} \strike on\strike0  off \striked1 dbl\striked0  plain x\super 2\nosupersub+H\sub 2\super+\nosupersub O {\sub scoped} \strike\super both\plain  reset}`,
      ),
    );
    if (scripts.type !== "document") throw new Error("Expected document");
    expect(scripts.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><s>old</s> <s>on</s> off <s>dbl</s> plain x<sup>2</sup>+H<sub>2</sub><sup>+</sup>O <sub>scoped</sub> <sup><s>both</s></sup> reset</p>",
    );
    // Word starts each paragraph of a text box with \pard, even in a table cell.
    const cellTextBox = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\trowd\cellx2000\cellx4000\pard\intbl Pears {\shp{\*\shpinst{\sp{\sn shapeType}{\sv 202}}{\shptxt\pard\plain Box one.\par \pard\plain Box two.}}}\cell 5\cell\row}`,
      ),
    );
    if (cellTextBox.type !== "document") throw new Error("Expected document");
    expect(cellTextBox.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Pears Box one. Box two.\t5\t<br></p>",
    );
  });

  it("shows LibreOffice's Symbol and Wingdings list bullets, however the marker names its font", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff4{\fonttbl{\f4 Calibri;}{\f6 Wingdings;}{\f8 Symbol;}}{\listtext\pard\plain \rtlch\af8 \ltrch\dbch\af8 \u61623\'3f\tab}one\par{\listtext\pard\plain  \u61607\'3f\tab}two\par{\listtext\pard\plain \f6 \u-3929\'3f\tab}three\par body \u61623\'3f}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br> \u25aa\ttwo<br>\u25aa\tthree<br>body \uf0b7</p>",
    );
  });

  it("shows Word's own Symbol and Wingdings list bullets, written as symbol font bytes", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Times New Roman;}{\f3\fcharset2 Symbol;}{\f10\fnil\fcharset2 Wingdings;}{\f11\fcharset0 Courier New;}}{\listtext\pard\plain \f3\loch\af3\hich\f3 \'b7\tab}one\par{\listtext\pard\plain \f11 o\tab}two\par{\listtext\pard\plain \f10\loch\af10\hich\f10 \'a7\tab}three\par body {\f3 \'b7}}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br>o\ttwo<br>\u25aa\tthree<br>body \u00b7</p>",
    );
  });

  it("keeps unescaped high bytes in RTF list markers and text", () => {
    const source = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}{\f3\fcharset2 Symbol;}}{\listtext\f3 ${"\xb7"}\tab}one\par{\listtext\f0 ${"\x95"}\tab}two ${"\x80\xe9"}}`;
    const result = openRtf(Uint8Array.from(source, (char) => char.charCodeAt(0)).buffer);
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br>\u2022\ttwo \u20ac\u00e9</p>",
    );
  });

  it("shows characters LibreOffice saved in the Symbol font as the symbols, not private-use boxes", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\froman\fprq2\fcharset0 Times New Roman;}{\f1\froman\fprq2\fcharset2{\*\panose 05050102010706020507}Symbol;}{\f6\fnil\fprq2\fcharset2 Wingdings;}}Angle {\rtlch\af7\ltrch\hich\af1\dbch\af7\loch\f1 \u-3999\'3f} = 5{\loch\f1 \u-3919\'b1}2 {\f1 \u-3968\'3f} {\f6 \u-3999\'3f}}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Angle \u03b1 = 5\u00b12 \uf080 \uf061</p>",
    );
  });

  it("shows WordPad's Symbol list bullets, written in its older pntext markers", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\fswiss\fcharset0 Arial;}{\f1\fnil\fcharset2 Symbol;}}\pard{\pntext\f1\'B7\tab}{\*\pn\pnlvlblt\pnf1\pnindent0{\pntxtb\'B7}}\fi-720\li720 one\par{\pntext\f0 1.\tab}two\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>\u2022\tone<br>1.\ttwo<br></p>");
  });

  it("shows the characters Word saved as Symbol fields with an empty result", () => {
    const symbol = (code: string, result: string) =>
      String.raw`{\field{\*\fldinst SYMBOL ${code} \\s 12}{\fldrslt${result}}}`;
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Times New Roman;}{\f3\fcharset2 Symbol;}}` +
          // Word wraps long lines inside the field code.
          String.raw`TdS ${symbol(String.raw`179 \\f "Symbol"`, String.raw`\f3\fs24`)} dQ, {\b ${symbol('109 \\\\f "S\r\nymbol"', String.raw`\f3\fs17`)}}-law, ` +
          // A result that writes its own character is not doubled, and hidden fields stay hidden.
          symbol(String.raw`179 \\f "Symbol"`, String.raw`\uc0\u8805`) +
          String.raw`{\v ${symbol(String.raw`98 \\f "Symbol"`, String.raw`\f3`)}} end}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>TdS \u2265 dQ, <strong>\u03bc</strong>-law, \u2265 end</p>",
    );
  });

  it("shows ruby text saved as an RTF EQ field with an empty result", () => {
    const eq = (code: string, result = "{}") =>
      String.raw`{\field{\*\fldinst { EQ ${code}}}{\fldrslt ${result}}}`;
    const ruby = String.raw`\\* jc2 \\* "Font:Arial" \\* hps12 \\o\\ad(\\s\\up 10(\u12363\'3f\u12435\'3f),\u28450\'3f)`;
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Arial;}{\f1\fcharset128 MS Mincho;}}A${eq(ruby)}B ` +
          // Centred ruby has no \a switch, and other runs can split the field code.
          String.raw`{\b ${eq(String.raw`\\* jc0 \\o(\\s\\up 11(}{\f1\fs12 \'82\'a9}{),}{\f1\b R&D}{)`)}} ` +
          // A result is not doubled, and hidden ruby and other equations stay out.
          String.raw`${eq(ruby, "shown")}{\v ${eq(ruby)}}${eq(String.raw`\\f(1,2)`)} ` +
          // A code with a break in it is left out and the text around it stays.
          String.raw`${eq(ruby.replace("),", String.raw`),\par `))}end` +
          // Many formatting words stay quick to read.
          eq(String.raw`\cs1\langfe1\insrsid1 `.repeat(60) + ruby, "shown") +
          "}",
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A<ruby>漢<rt>かん</rt></ruby>B " +
        "<strong><ruby>R&amp;D<rt>か</rt></ruby></strong> shown endshown</p>",
    );
  });

  it("shows the text of LibreOffice placeholder fields saved as MACROBUTTON", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi Name: {\field{\*\fldinst MACROBUTTON  None ${"\r\n"} fill me}} {\field{\*\fldinst MACROBUTTON  None caf\u233\'e9 \u1048\'3f\u1084\'3f\u1103\'3f \u21517\'3f\u21069\'3f a \{b\} c\\d}} {\v{\field{\*\fldinst MACROBUTTON  None secret}}}{\field{\*\fldinst MACROBUTTON NoMacro [old]}{\fldrslt [shown]}}{\field{\*\fldinst MACROBUTTON NoMacro}{\fldrslt  once}}\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Name: fill me caf\u00e9 \u0418\u043c\u044f \u540d\u524d a {b} c\\d [shown] once<br></p>",
    );
  });

  it("shows the chosen entry of an RTF drop-down form field that caches no result", () => {
    const field = (form: string, result: string) =>
      String.raw`{\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2${form}}}}}{\fldrslt ${result}}}`;
    const html = (source: string) => {
      const result = openRtf(bytes(String.raw`{\rtf1\ansi ${source}\par}`));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    expect(
      html(
        [
          `Colour ${field(String.raw`\ffhaslistbox1\ffres1{\*\ffl Red}{\*\ffl Gr\'fcn}`, "{}")}`,
          `size ${field(String.raw`\ffres25\ffdefres1{\*\ffl Small}{\*\ffl Large}`, "")}`,
          `cached ${field(String.raw`\ffres0{\*\ffl Old}{\*\ffl New}`, String.raw`{\b New}`)}`,
          `hidden {\\v${field(String.raw`\ffres0{\*\ffl secret}`, "")}}end`,
        ].join(", "),
      ),
    ).toBe(
      "<p data-rtf-whitespace>Colour Grün, size Large, cached <strong>New</strong>, hidden end<br></p>",
    );
    // A damaged length in the cached result is reported, as it is outside a drop-down field.
    expect(() => html(field(String.raw`\ffres0{\*\ffl Red}`, String.raw`\bin-6 `))).toThrow(
      expect.objectContaining({ code: "rtf-binary-data" }),
    );
  });

  it("breaks lines at the paragraph and line breaks TextEdit writes", () => {
    const html = (rtf: string) => {
      const result = openRtf(bytes(rtf));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages.map((page) => page.html);
    };
    const textEdit = String.raw`{\rtf1\ansi{\fonttbl\f0\fswiss Helvetica;}
\pard\f0\fs24 \cf0 First\
Second\
\
Third}`;
    const expected = html(
      String.raw`{\rtf1\ansi{\fonttbl\f0\fswiss Helvetica;}\pard\f0\fs24 \cf0 First\par Second\par \par Third}`,
    );
    expect(html(textEdit)).toEqual(expected);
    expect(html(textEdit.replaceAll("\n", "\r\n"))).toEqual(expected);
    const lineBreak = html(String.raw`{\rtf1\ansi First line\line Second line}`);
    expect(lineBreak).toEqual(["<p data-rtf-whitespace>First line<br>Second line</p>"]);
    expect(html(String.raw`{\rtf1\ansi{\v\line\line\line}First line\line Second line}`)).toEqual(
      lineBreak,
    );
    expect(html(String.raw`{\rtf1\ansi First line\uc0\u8232 Second line}`)).toEqual(lineBreak);
    expect(html(String.raw`{\rtf1\ansi First line\u8232?Second line{\deleted\u8232?}}`)).toEqual(
      lineBreak,
    );
  });

  it.each([
    ["LibreOffice", ""],
    // Word adds a drawing that repeats the box for older readers.
    [
      "Word",
      String.raw`{\shprslt{\*\do\dobxcolumn{\dptxbx{\dptxbxtext\pard Trucks leave at noon\par}}}}`,
    ],
    ["a plain fallback", String.raw`{\shprslt\pard Trucks leave at noon\par}`],
  ])("shows the text of a %s rich text box once, without shape properties", (_writer, result) => {
    const html = openRtf(
      bytes(
        String.raw`{\rtf1\ansi Before\par{\shp{\*\shpinst\shpleft0{\sp{\sn shapeType}{\sv 202}}{\shptxt\pard Trucks leave at noon\par}}` +
          result +
          String.raw`}After\par}`,
      ),
    );
    if (html.type !== "document") throw new Error("Expected document");
    expect(html.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Before<br>Trucks leave at noon<br>After<br></p>",
    );
  });

  it("shows RTF runs that star their character style unless the style hides them", () => {
    const html = (source: string) => {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    // OpenOffice and StarWriter write `\*\csN` inside a text run, not only in the stylesheet.
    expect(
      html(
        String.raw`{\rtf1\ansi{\stylesheet{\*\cs7\b Strong;}}\pard\plain Payment due {\loch\i0\b0\*\cs7\cf0 within 14 days}.{\*\csother skipped}\par}`,
      ),
    ).toBe("<p data-rtf-whitespace>Payment due within 14 days.<br></p>");
    expect(
      html(
        String.raw`{\rtf1\ansi{\stylesheet{\*\cs8\v Hidden;}{\*\cs9\deleted Deleted;}{\*\cs10\sbasedon8 Based;}{\*\cs11\sbasedon8\v0 Shown;}}Total: {\*\cs8 draft }{\*\cs9 $500 }{\*\cs10 note }{\cs8\v0 $700}{\*\cs11  net}\cs8{ gone}\cs7 .}`,
      ),
    ).toBe("<p data-rtf-whitespace>Total: $700 net.</p>");
  });

  it("decodes Mac Cyrillic RTF text with the Microsoft CP10007 mapping", () => {
    const macCyrillic = String.raw`\'8f\'f0\'e8 \'a2\'b6\'ff`;
    for (const source of [
      String.raw`{\rtf1\ansi\ansicpg10007 ${macCyrillic}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset89 Mac;}}\f0 ${macCyrillic}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg10007 Mac;}}\f0 ${macCyrillic}}`,
    ]) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>При ¢∂¤</p>");
    }
  });

  it("decodes KOI8-R and KOI8-U RTF text from document and font code pages", () => {
    for (const [source, text] of [
      [String.raw`{\rtf1\ansi\ansicpg20866 \'f0\'d2\'c9}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg20866 K;}}\f0 \'f0\'d2\'c9}`, "При"],
      [String.raw`{\rtf1\ansi\ansicpg21866 \'a6\'a7}`, "ії"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg21866 K;}}\f0 \'a6\'a7}`, "ії"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("decodes DOS PC-8 (437) and PC-850 RTF text like LibreOffice", () => {
    const dos = String.raw`R\'82sum\'82: Price 10\'9b`;
    for (const [source, text] of [
      [String.raw`{\rtf1\pc ${dos}}`, "Résumé: Price 10¢"],
      [String.raw`{\rtf1\ansi\ansicpg437 ${dos}}`, "Résumé: Price 10¢"],
      [String.raw`{\rtf1\pca ${dos}}`, "Résumé: Price 10ø"],
      [String.raw`{\rtf1\ansi\ansicpg850 ${dos}}`, "Résumé: Price 10ø"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg850 D;}}\f0 ${dos}}`, "Résumé: Price 10ø"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it.each([
    ["paragraphs", String.raw`\pard\intbl Apples\par\pard\intbl green\cell`],
    // TextEdit ends a paragraph with a backslash before the line break.
    ["TextEdit paragraphs", "\\pard\\intbl\\itap1 Apples\\\ngreen\\cell "],
    ["line breaks", String.raw`\pard\intbl Apples\line green\cell`],
    ["TextEdit line breaks", String.raw`\pard\intbl Apples\uc0\u8232 green\cell`],
  ])("keeps the %s of a rich text table cell in its row", (_kind, cell) => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\trowd\cellx1000\cellx2000` +
          cell +
          String.raw`\pard\intbl 3\cell\row\pard After\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>Apples green\t3\t<br>After<br></p>");
  });

  it("preserves rich text page breaks and formatting without splitting hidden destinations", () => {
    const result = openRtf(
      bytes(String.raw`{\rtf1\b First\page Second\b0{\*\unknown \page hidden}\page Third\page}`),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.navigation).toBe("page");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace><strong>First</strong></p>",
      "<p data-rtf-whitespace><strong>Second</strong></p>",
      "<p data-rtf-whitespace>Third</p>",
    ]);
    expect(() => openRtf(bytes(String.raw`{\rtf1 ` + String.raw`\page`.repeat(501) + "}"))).toThrow(
      expect.objectContaining({ code: "rtf-too-many-pages" }),
    );
  });

  it("starts a new line at rich text section and column breaks", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\sectd\cols2\pard North quota: 120\column South quota: 240\page East quota: 360\sect\sectd\pard West quota: 480\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>North quota: 120<br>South quota: 240</p>",
      "<p data-rtf-whitespace>East quota: 360<br>West quota: 480<br></p>",
    ]);
    const written = openRtf(
      bytes(String.raw`{\rtf1\ansi First\par\sect\sectd Second\par\column Third\page\sect Fourth}`),
    );
    if (written.type !== "document") throw new Error("Expected document");
    expect(written.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>First<br>Second<br>Third</p>",
      "<p data-rtf-whitespace>Fourth</p>",
    ]);
  });

  it("decodes declared rich text code pages for raw bytes and escaped byte runs", () => {
    const input = new TextEncoder().encode(
      String.raw`{\rtf1\ansi\ansicpg1251 A \'c0\par\ansicpg932\'82\'a0}`,
    );
    input[input.indexOf(65)] = 0xc0;
    const result = openRtf(input.buffer);
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>А А<br>あ</p>");
    for (const header of [String.raw`\mac`, String.raw`\mac\ansicpg10000`]) {
      const mac = openRtf(bytes(String.raw`{\rtf1` + header + String.raw` Caf\'8e Cr\'8fme}`));
      if (mac.type !== "document") throw new Error("Expected document");
      expect(mac.pages[0]!.html).toBe("<p data-rtf-whitespace>Café Crème</p>");
    }
    for (const [rtf, expected] of [
      [String.raw`{\rtf1\ansi\ansicpg0 Caf\'e9}`, "<p data-rtf-whitespace>Café</p>"],
      [
        String.raw`{\rtf1\ansi\ansicpg866 \'8f\'e0\'a8\'a2\'a5\'e2}`,
        "<p data-rtf-whitespace>Привет</p>",
      ],
      [
        String.raw`{\rtf1\ansi\ansicpg1251{\fonttbl\f0\froman\fcharset0 Times-Roman;}\f0 \'805 caf\'e9}`,
        "<p data-rtf-whitespace>€5 café</p>",
      ],
      [
        String.raw`{\rtf1\mac\ansicpg10000{\fonttbl\f0\fnil\fcharset0 LucidaGrande;}\f0 pridr\'9eana}`,
        "<p data-rtf-whitespace>pridržana</p>",
      ],
      [
        String.raw`{\rtf1\ansi\ansicpg1251{\fonttbl{\f0\fnil\fcharset0\cpg1251 Arial;}{\f1\fnil\fcharset204 Arial{\*\fontfile\cpg1252 arial.ttf};}}\f0 \'cf\'f0\'e8\f1\'e2\'e5\'f2}`,
        "<p data-rtf-whitespace>Привет</p>",
      ],
      [
        String.raw`{\rtf1\ansi\ansicpg54936 Quarterly notes: \'d6\'d0\'ce\'c4 \'95\'32\'82\'36 \'82\'35\'8f\'33 \uc2\u20320\'c4\'e3 done\par}`,
        "<p data-rtf-whitespace>Quarterly notes: 中文 𠀀 龦 你 done<br></p>",
      ],
      [
        String.raw`{\rtf1\ansi{\fonttbl{\f0\fnil\fcharset0\cpg54936 SimSun;}}\f0 \'d6\'d0\'ce\'c4}`,
        "<p data-rtf-whitespace>中文</p>",
      ],
    ] as const) {
      const decoded = openRtf(bytes(rtf));
      if (decoded.type !== "document") throw new Error("Expected document");
      expect(decoded.pages[0]!.html).toBe(expected);
    }
    expect(() => openRtf(bytes(String.raw`{\rtf1\ansicpg99999 text}`))).toThrow(
      expect.objectContaining({ code: "rtf-code-page" }),
    );
  });

  it("resolves scoped ODF namespaces and explicit spreadsheet whitespace", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:t="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><o:body><o:spreadsheet><t:table t:name="Accounts &amp; names"><t:table-row><t:table-cell><p xmlns="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:x="urn:oasis:names:tc:opendocument:xmlns:text:1.0">Account<s/>Name<s x:c="3"/>A<tab/>B<line-break/>C &amp; <![CDATA[&amp;]]></p></t:table-cell></t:table-row></t:table></o:spreadsheet></o:body></o:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.name).toBe("Accounts & names");
    expect(result.sheets[0]!.rows[0]).toEqual(["Account Name   A\tB\nC & &amp;"]);
  });

  it("stops repeated slide images before encoding beyond the output budget", async () => {
    const pixels = new Uint8Array(4 * 1024 * 1024);
    pixels.set(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const archive = new JSZip()
      .file(
        "content.xml",
        '<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:d="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:l="http://www.w3.org/1999/xlink"><o:body>' +
          '<d:page><d:image l:href="picture.png"/></d:page>'.repeat(500) +
          "</o:body></o:document-content>",
      )
      .file("picture.png", pixels);
    const image = archive.file("picture.png")!;
    const read = vi.spyOn(image, "async");
    await expect(openDocument(archive, "odp")).rejects.toMatchObject({
      code: "rendered-too-large",
    });
    expect(read.mock.calls.filter(([type]) => type === "base64")).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("keeps a UTF-8 U+FEFF that starts a formatted run", () => {
    for (const source of [
      String.raw`{\rtf1\ansi\ansicpg65001 A{\b \'ef\'bb\'bfB}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg65001 U;}}\f0 A{\b \'ef\'bb\'bfB}}`,
      String.raw`{\rtf1\ansi\ansicpg65001{\fonttbl{\f0\fcharset1 U;}}\f0 A{\b \'ef\'bb\'bfB}}`,
    ]) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>A<strong>\uFEFFB</strong></p>");
    }
  });

  it("resolves RTF font and document code pages", () => {
    for (const [source, text] of [
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset1 A;}}\ansicpg1251\f0 \'cf\'f0\'e8}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset204\fcharset1 A;}}\ansicpg1250\f0 \'e8}`, "č"],
      [String.raw`{\rtf1\ansi\ansicpg1251{\fonttbl{\f0\fcharset0 A;}}\f0 \'cf\'f0\'e8}`, "Ïðè"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251\fcharset1 A;}}\f0 \'df}`, "Я"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251 A;}{\f0\fcharset0 B;}}\f0 \'df}`, "ß"],
      [String.raw`{\rtf1\ansi\ansicpg28595 \'bf\'e0\'d8}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg28592 I;}}\f0 \'e8}`, "č"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("reads saved notebook cells and preferred outputs without executing code", () => {
    const result = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          metadata: { language_info: { name: "python" } },
          cells: [
            { cell_type: "markdown", source: ["# Results"] },
            {
              cell_type: "code",
              source: ["print(42)"],
              outputs: [
                { output_type: "stream", text: ["\n  "] },
                { output_type: "display_data", data: {} },
                { data: { "text/html": [""] } },
                { data: { "text/html": [], "text/plain": "array fallback" } },
                { data: { "text/html": "", "text/plain": "\u001b[1mstring fallback\u001b[0m" } },
                { data: { "text/html": "  ", "text/plain": "space fallback" } },
                { output_type: "stream", text: ["\u001b[", "32m42\u001b[0m\n"] },
                {
                  output_type: "stream",
                  name: "stderr",
                  text: ["\r 10%|#         |", "\r100%|##########|\n", "done\r\n", "🚀 ready\rX\n"],
                },
                { data: { "text/html": ["<b>Results</b>"], "text/plain": ["Results"] } },
                {
                  data: {
                    "image/svg+xml": ['<svg xmlns="http://www.w3.org/2000/svg">', "<g/></svg>"],
                    "text/plain": "<graphviz.graphs.Digraph>",
                  },
                },
                {
                  data: {
                    "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg"><g>',
                    "text/plain": "cut-off SVG label",
                  },
                },
                { output_type: "display_data", data: { "text/markdown": ["| a |\n", "|---|"] } },
                { data: { "text/plain": "plain wins", "text/markdown": "**markdown**" } },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": "**saved markdown**",
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": " ",
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": "a".repeat(256_001),
                  },
                },
                { data: { "text/plain": "", "text/markdown": "**ready**" } },
                { output_type: "stream", name: "stdout", text: "Status: 10%" },
                { output_type: "stream", name: "stdout", text: ["\r", "Status: Done\n"] },
                { output_type: "stream", name: "stderr", text: "\rDiagnostic" },
                { output_type: "stream", name: "stdout", text: "Keep this" },
                { output_type: "display_data", data: { "text/plain": "Saved result" } },
                { output_type: "stream", name: "stdout", text: "\rNext" },
              ],
            },
          ],
        }),
      ),
    );
    expect(result).toEqual({
      type: "notebook",
      language: "python",
      cells: [
        { kind: "markdown", source: "# Results", outputs: [] },
        {
          kind: "code",
          source: "print(42)",
          outputs: [
            { kind: "text", text: "array fallback" },
            { kind: "text", text: "string fallback" },
            { kind: "text", text: "space fallback" },
            { kind: "text", text: "42\n" },
            { kind: "text", text: "100%|##########|\ndone\nX ready\n" },
            { kind: "html", text: "<b>Results</b>" },
            {
              kind: "image",
              text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>')}`,
              fallback: "<graphviz.graphs.Digraph>",
            },
            { kind: "text", text: "cut-off SVG label" },
            { kind: "text", text: "| a |\n|---|" },
            { kind: "text", text: "plain wins" },
            { kind: "text", text: "**saved markdown**" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            { kind: "text", text: "**ready**" },
            { kind: "text", text: "Status: Done\n" },
            { kind: "text", text: "Diagnostic" },
            { kind: "text", text: "Keep this" },
            { kind: "text", text: "Saved result" },
            { kind: "text", text: "Next" },
          ],
        },
      ],
    });
    for (const name of ["", "Питон"]) {
      const blank = { nbformat: 4, metadata: { language_info: { name } }, cells: [] };
      expect(openNotebook(bytes(JSON.stringify(blank)))).toMatchObject({ language: "text" });
    }
    const kernelspec = { name: "python3", display_name: "Python 3", language: "python" };
    for (const [metadata, language] of [
      [{ kernelspec }, "python"],
      [{ language_info: { name: "" }, kernelspec }, "python"],
      [{ language_info: { name: "python" }, kernelspec: { language: "r" } }, "python"],
      [{ kernelspec: { name: "Python3" } }, "python"],
      [{ kernelspec: { name: "julia-1.11", display_name: "Julia 1.11" } }, "julia"],
      [{ kernelspec: { name: "Julia" } }, "julia"],
      [{ language_info: { name: "python" }, kernelspec: { name: "julia-1.11" } }, "python"],
      [{ kernelspec: { name: "juliaish-1.0" } }, "text"],
      [{ kernelspec: { name: { toString: null } } }, "text"],
      [{ language_info: { name: { toString: null } }, kernelspec: { language: "r" } }, "r"],
    ] as const) {
      expect(
        openNotebook(bytes(JSON.stringify({ nbformat: 4, metadata, cells: [] }))),
      ).toMatchObject({ language });
    }
    // IPython traceback frames can omit trailing newlines or place ANSI resets after them.
    const failed = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          cells: [
            {
              cell_type: "code",
              source: "fail()",
              outputs: [
                {
                  output_type: "error",
                  traceback: [
                    "-----",
                    "ValueError    Traceback (most recent call last)",
                    "Cell In[1], line 4\n----> 4 fail()\n",
                    "Cell In[1], line 2, in fail()\n----> 2     raise ValueError()\n",
                    "ValueError: preview proof",
                  ],
                },
                {
                  output_type: "error",
                  traceback: [
                    "Traceback (most recent call last):\n",
                    "  Cell In[2], line 5\n    fail()\n",
                    "ValueError: preview proof\n",
                  ],
                },
                {
                  output_type: "error",
                  traceback: [
                    "\u001b[31mTraceback (most recent call last):\n\u001b[0m",
                    "\u001b[38:2::255:0:0mCell In[3], line 1\n----> 1 fail()\n\u001b[0m\u001b[39m",
                    "\u001b[31mValueError: preview proof\u001b[0m",
                    "final entry",
                  ],
                },
                {
                  output_type: "error",
                  ename: "ZeroDivisionError",
                  evalue: "division by zero",
                  traceback: [],
                },
                {
                  output_type: "error",
                  evalue: "\u001b[31mbad input\u001b[0m",
                  traceback: [],
                },
                {
                  output_type: "error",
                  ename: "RuntimeError",
                  evalue: "kernel reset",
                  traceback: ["\u001b[31m\u001b[0m", "  \n"],
                },
              ],
            },
          ],
        }),
      ),
    );
    if (failed.type !== "notebook") throw new Error("Expected notebook");
    expect(failed.cells[0]!.outputs).toEqual([
      {
        kind: "text",
        text: "-----\nValueError    Traceback (most recent call last)\nCell In[1], line 4\n----> 4 fail()\nCell In[1], line 2, in fail()\n----> 2     raise ValueError()\nValueError: preview proof",
      },
      {
        kind: "text",
        text: "Traceback (most recent call last):\n  Cell In[2], line 5\n    fail()\nValueError: preview proof\n",
      },
      {
        kind: "text",
        text: "Traceback (most recent call last):\nCell In[3], line 1\n----> 1 fail()\nValueError: preview proof\nfinal entry",
      },
      { kind: "text", text: "ZeroDivisionError: division by zero" },
      { kind: "text", text: "bad input" },
      { kind: "text", text: "RuntimeError: kernel reset" },
    ]);
    expect(() => openNotebook(bytes('{"nbformat":3,"cells":[]}'))).toThrow(
      expect.objectContaining({ code: "notebook-unsupported" }),
    );
    expect(() =>
      openNotebook(
        bytes(JSON.stringify({ nbformat: 4, cells: Array.from({ length: 501 }, () => ({})) })),
      ),
    ).toThrow(expect.objectContaining({ code: "notebook-unsupported" }));
  });

  it("applies saved line erases to notebook streams and results", () => {
    const result = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          cells: [
            {
              cell_type: "code",
              source: "train()",
              outputs: [
                {
                  output_type: "stream",
                  name: "stderr",
                  text: [
                    "\u001b[?25lepoch 10\repoch 1\u001b[K\n",
                    "\u001b[Aepoch 2\u001b[",
                    "2K\u001b[?25h\n",
                    "abcde\rX\u001b[1K\n",
                  ],
                },
                {
                  output_type: "execute_result",
                  data: { "text/plain": "loading\u001b[2K\u001b[1Gready" },
                },
              ],
            },
          ],
        }),
      ),
    );
    if (result.type !== "notebook") throw new Error("Expected notebook");
    expect(result.cells[0]!.outputs).toEqual([
      { kind: "text", text: "epoch 1\n\n  cde\n" },
      { kind: "text", text: "ready" },
    ]);
  });

  it("counts a run of saved stream records as one notebook output", () => {
    // nbclient (papermill, nbconvert --execute) saves each kernel flush as its own record.
    const records = Array.from({ length: 150 }, (_, index) => ({
      output_type: "stream",
      name: "stdout",
      text: `step ${index}\n`,
    }));
    const notebook = (outputs: unknown[]) =>
      bytes(JSON.stringify({ nbformat: 4, cells: [{ cell_type: "code", source: "", outputs }] }));
    const result = openNotebook(notebook(records));
    if (result.type !== "notebook") throw new Error("Expected notebook");
    expect(result.cells[0]!.outputs).toEqual([
      { kind: "text", text: records.map((record) => record.text).join("") },
    ]);
    const results = Array.from({ length: 101 }, () => ({
      output_type: "display_data",
      data: { "text/plain": "x" },
    }));
    expect(() => openNotebook(notebook(results))).toThrow(
      expect.objectContaining({ code: "notebook-too-many-outputs" }),
    );
  });

  it("keeps ODS column addresses after a hidden run wider than 1,024 columns", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document><table:table><table:table-column table:number-columns-repeated="1025" table:visibility="collapse"/><table:table-column/><table:table-row><table:table-cell table:number-columns-repeated="1025"/><table:table-cell office:string-value="In stock"/></table:table-row></table:table></office:document>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([["In stock"]]);
    expect(result.sheets[0]!.columnIndexes?.[0]).toBe(1025);
  });

  it.each([
    {
      name: "a populated hidden run",
      count: 1025,
      cells:
        '<table:table-cell table:number-columns-repeated="1025" office:string-value="Hidden"/>',
    },
    {
      name: "an oversized hidden cell",
      count: 1101,
      cells: `<table:table-cell table:number-columns-repeated="1100"/><table:table-cell office:string-value="${"x".repeat(10001)}"/>`,
    },
  ])("excludes $name from ODS preview limits", async ({ count, cells }) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document><table:table><table:table-column table:number-columns-repeated="${count}" table:visibility="collapse"/><table:table-row>${cells}<table:table-cell office:string-value="Visible"/></table:table-row></table:table></office:document>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]).toMatchObject({ rows: [["Visible"]], truncated: false });
  });

  it.each([
    {
      name: "column declarations",
      columns: `<table:table-column table:number-columns-repeated="${Number.MAX_SAFE_INTEGER}" table:visibility="collapse"/><table:table-column/>`,
      cells: "",
    },
    {
      name: "row cells",
      columns: "",
      cells: `<table:table-cell table:number-columns-repeated="${Number.MAX_SAFE_INTEGER}"/>`,
    },
  ])("rejects overflowing ODS $name", async ({ columns, cells }) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document><table:table>${columns}<table:table-row>${cells}<table:table-cell office:string-value="Visible"/></table:table-row></table:table></office:document>`,
    );
    await expect(openDocument(archive, "ods")).rejects.toMatchObject({
      code: "repeated-content-invalid",
    });
  });

  it("bounds repeated OpenDocument spreadsheet cells and keeps sheet names and values", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row table:number-rows-repeated="999999999"><table:table-cell table:number-columns-repeated="999999999"><text:p>Research<text:s text:c="0"/> &amp; design</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    expect(result.type).toBe("ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.name).toBe("Budget");
    expect(result.sheets[0]!.truncated).toBe(true);
    expect(result.sheets[0]!.rows).toHaveLength(500);
    expect(result.sheets[0]!.rows[0]).toHaveLength(50);
    expect(result.sheets[0]!.rows[0]![0]).toBe("Research & design");
    for (const invalid of ['table:number-columns-repeated="0"', 'text:c=""', 'text:c="-1"']) {
      const cell = invalid.startsWith("text:")
        ? `<table:table-cell><text:p>A<text:s ${invalid}/>B</text:p></table:table-cell>`
        : `<table:table-cell ${invalid}><text:p>A</text:p></table:table-cell>`;
      archive.file(
        "content.xml",
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row>${cell}</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
      );
      await expect(openDocument(archive, "ods")).rejects.toMatchObject({
        code: "repeated-content-invalid",
      });
    }
  });

  it("hides ODS values kept in cells a merge covers", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Merged">' +
        '<table:table-row><table:table-cell table:number-columns-spanned="4" table:number-rows-spanned="2"><text:p>Total</text:p></table:table-cell><table:covered-table-cell office:value-type="float" office:value="2"><text:p>2</text:p></table:covered-table-cell><table:covered-table-cell table:number-columns-repeated="2"/><table:table-cell><text:p>Lead</text:p></table:table-cell></table:table-row>' +
        '<table:table-row><table:covered-table-cell office:value-type="string" office:string-value="Below"/><table:covered-table-cell table:number-columns-repeated="3"/><table:table-cell><text:p>Q2</text:p></table:table-cell></table:table-row>' +
        "</table:table></office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([
      ["Total", "", "", "", "Lead"],
      ["", "", "", "", "Q2"],
    ]);
  });

  it("keeps the text of shapes anchored to an ODS cell out of its value", async () => {
    const inlineShape =
      '<draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Recount on Monday</text:p></draw:text-box></draw:frame>';
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><office:spreadsheet><table:table table:name="Stock">' +
        '<table:table-row><table:table-cell><text:p>Apples</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p><draw:custom-shape table:end-cell-address="Stock.D4"><text:p>Recount on Monday</text:p></draw:custom-shape></table:table-cell></table:table-row>' +
        '<table:table-row><table:table-cell><text:p>Pears</text:p></table:table-cell><table:table-cell><draw:frame table:end-cell-address="Stock.D6"><draw:text-box><text:p>Supplier late</text:p></draw:text-box></draw:frame></table:table-cell></table:table-row>' +
        `<table:table-row><table:table-cell><text:p>Plums</text:p></table:table-cell><table:table-cell><text:list><text:list-item><text:p>Low<text:s/><text:span>${inlineShape}stock</text:span></text:p></text:list-item></text:list></table:table-cell></table:table-row>` +
        `<table:table-row><table:table-cell><text:p>Figs</text:p></table:table-cell><table:table-cell office:value-type="string" office:string-value="Available"><text:p>${inlineShape}</text:p><text:p>${inlineShape}</text:p></table:table-cell></table:table-row>` +
        "</table:table></office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([
      ["Apples", "42"],
      ["Pears"],
      ["Plums", "Low stock"],
      ["Figs", "Available"],
    ]);
  });

  it("reads an ODS time cell that has no display paragraph", async () => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:spreadsheet><table:table table:name="Values"><table:table-row><table:table-cell office:value-type="time" office:time-value="PT03H30M00S"></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([["PT03H30M00S"]]);
  });

  it("reports zero columns for an empty ODS sheet", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet>' +
        '<table:table table:name="Empty"><table:table-row table:number-rows-repeated="1048576"><table:table-cell table:number-columns-repeated="1024"/></table:table-row></table:table>' +
        '<table:table table:name="Data"><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell><text:p>B</text:p></table:table-cell><table:table-cell><text:p>C</text:p></table:table-cell></table:table-row></table:table>' +
        '<table:table table:name="Late"><table:table-row table:number-rows-repeated="500"><table:table-cell/></table:table-row><table:table-row><table:table-cell><text:p>Z</text:p></table:table-cell></table:table-row></table:table>' +
        "</office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]).toMatchObject({ rowCount: 0, columns: 0 });
    expect(result.sheets[1]).toMatchObject({ rowCount: 1, columns: 3 });
    expect(result.sheets[2]).toMatchObject({ rowCount: 500, columns: 1, truncated: true });
  });

  it.each([1, 500])("ignores styled ODS filler after %s populated rows", async (count) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document><table:table><table:table-row table:number-rows-repeated="${count}"><table:table-cell><text:p>North</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1024"/></table:table-row><table:table-row table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="1024"/></table:table-row></table:table></office:document>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]).toMatchObject({ rowCount: count, columns: 1, truncated: false });
    expect(result.sheets[0]!.rows).toEqual(Array.from({ length: count }, () => ["North"]));
  });

  it.each([2, 999999])(
    "preserves internal ODS gaps of %s rows and reports real overflow",
    async (gap) => {
      const archive = new JSZip().file(
        "content.xml",
        `<office:document><table:table><table:table-row><table:table-cell><text:p>First</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="${gap}"><table:table-cell/></table:table-row><table:table-row><table:table-cell table:number-columns-repeated="2"/><table:table-cell><text:p>Last</text:p></table:table-cell></table:table-row></table:table></office:document>`,
      );
      const result = await openDocument(archive, "ods");
      if (result.type !== "ods") throw new Error("Expected workbook");
      expect(result.sheets[0]).toMatchObject({
        rowCount: Math.min(gap + 2, 500),
        columns: gap === 2 ? 3 : 1,
        truncated: gap !== 2,
      });
      expect(result.sheets[0]!.rows[1]).toEqual([]);
      if (gap === 2) expect(result.sheets[0]!.rows[3]).toEqual(["", "", "Last"]);
    },
  );

  it("hides ODS rows and columns that Calc hides or filters out", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Staff">' +
        '<table:table-column/><table:table-column table:visibility="collapse"/><table:table-column table:number-columns-repeated="2"/>' +
        "<table:table-row><table:table-cell><text:p>Name</text:p></table:table-cell><table:table-cell><text:p>Salary</text:p></table:table-cell><table:table-cell><text:p>Team</text:p></table:table-cell></table:table-row>" +
        "<table:table-row><table:table-cell><text:p>Ada</text:p></table:table-cell><table:table-cell><text:p>900</text:p></table:table-cell><table:table-cell><text:p>North</text:p></table:table-cell></table:table-row>" +
        '<table:table-row table:visibility="collapse"><table:table-cell><text:p>Draft</text:p></table:table-cell></table:table-row>' +
        '<table:table-row table:visibility="filter"><table:table-cell><text:p>Bob</text:p></table:table-cell><table:table-cell><text:p>800</text:p></table:table-cell><table:table-cell><text:p>South</text:p></table:table-cell></table:table-row>' +
        "<table:table-row><table:table-cell><text:p>Cy</text:p></table:table-cell><table:table-cell><text:p>700</text:p></table:table-cell><table:table-cell><text:p>East</text:p></table:table-cell></table:table-row>" +
        "</table:table></office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    const sheet = result.sheets[0]!;
    expect(sheet.rows).toEqual([
      ["Name", "Team"],
      ["Ada", "North"],
      ["Cy", "East"],
    ]);
    // Labels keep Calc's addresses: Team stays in column C, Cy in row 5.
    expect(sheet.columnIndexes?.slice(0, 2)).toEqual([0, 2]);
    expect(sheet.rowIndexes).toEqual([0, 1, 4]);
  });

  it("hides ODS sheets whose table style sets table:display to false", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>` +
        '<style:style style:name="ta1" style:family="table"><style:table-properties table:display="true"/></style:style>' +
        '<style:style style:name="ta2" style:family="table"><style:table-properties table:display="false"/></style:style>' +
        '<style:style style:name="ta_extref" style:family="table"><style:table-properties table:display="false"/></style:style>' +
        "</office:automatic-styles><office:body><office:spreadsheet>" +
        '<table:table table:name="Summary" table:style-name="ta1"><table:table-row><table:table-cell><text:p>Visible</text:p></table:table-cell></table:table-row></table:table>' +
        '<table:table table:name="Private" table:style-name="ta2"><table:table-row><table:table-cell><text:p>Secret</text:p></table:table-cell></table:table-row></table:table>' +
        '<table:table table:name="Notes"><table:table-row><table:table-cell><text:p>Plain</text:p></table:table-cell></table:table-row></table:table>' +
        `<table:table table:name="'file:///rates.ods'#Rates" table:style-name="ta_extref"><table:table-source table:mode="copy-results-only" table:table-name="Rates"/><table:table-row><table:table-cell><text:p>Cached</text:p></table:table-cell></table:table-row></table:table>` +
        "</office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets.map((sheet) => sheet.name)).toEqual(["Summary", "Notes"]);
    expect(result.sheets[0]!.rows).toEqual([["Visible"]]);
    const hiddenOnly = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>` +
        '<style:style style:name="ta2" style:family="table"><style:table-properties table:display="false"/></style:style>' +
        '</office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Only" table:style-name="ta2"/></office:spreadsheet></office:body></office:document-content>',
    );
    await expect(openDocument(hiddenOnly, "ods")).rejects.toMatchObject({
      _tag: "PreviewError",
      code: "ods-sheet-count",
    });
  });

  const approved = "<text:p>Approved <text:span>now</text:span></text:p>";
  const approvedRow = `<tr>${"<td><p>Approved <span>now</span></p></td>".repeat(2)}</tr>`;
  it.each([
    [
      "expands",
      `<table:table-row>${`<table:table-cell>${approved}</table:table-cell>`.repeat(2)}</table:table-row><table:table-row table:number-rows-repeated="2"><table:table-cell table:number-columns-repeated="2">${approved}</table:table-cell></table:table-row>`,
      approvedRow.repeat(3),
    ],
    [
      "bounds",
      '<table:table-row table:number-rows-repeated="999999999"><table:table-cell table:number-columns-repeated="999999999"><text:p>x</text:p></table:table-cell></table:table-row>',
      `<tr>${"<td><p>x</p></td>".repeat(50)}</tr>`.repeat(500),
    ],
  ])("%s repeated ODT table rows and cells", async (_, rows, html) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><table:table><table:table-column table:number-columns-repeated="2"/>${rows}</table:table></office:text></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(`<table>${html}</table>`);
  });

  it("preserves ODT table colspan and rowspan on merged cells", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><table:table><table:table-column table:number-columns-repeated="3"/>' +
        '<table:table-row><table:table-cell table:number-columns-spanned="2"><text:p>Quarter</text:p></table:table-cell><table:covered-table-cell/><table:table-cell><text:p>Lead</text:p></table:table-cell></table:table-row>' +
        '<table:table-row><table:table-cell table:number-rows-spanned="2"><text:p>North</text:p></table:table-cell><table:table-cell><text:p>Q1</text:p></table:table-cell><table:table-cell><text:p>Lead A</text:p></table:table-cell></table:table-row>' +
        "<table:table-row><table:covered-table-cell><text:p>Hidden</text:p></table:covered-table-cell><table:table-cell><text:p>Q2</text:p></table:table-cell><table:table-cell><text:p>Lead B</text:p></table:table-cell></table:table-row>" +
        '<table:table-row><table:table-cell table:number-columns-spanned="9999" table:number-rows-spanned="0"><text:p>Total</text:p></table:table-cell><table:table-cell table:number-columns-spanned="Infinity" table:number-rows-spanned="50.5"/></table:table-row>' +
        '<table:table-row table:number-rows-repeated="2"><table:table-cell table:number-columns-spanned="2" table:number-rows-spanned="2"><table:table><table:table-row><table:table-cell table:number-rows-spanned="2"/></table:table-row></table:table></table:table-cell><table:table-cell table:number-columns-repeated="2" table:number-columns-spanned="2"/></table:table-row>' +
        "</table:table></office:text></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      `<table><tr><td colspan="2"><p>Quarter</p></td><td><p>Lead</p></td></tr><tr><td rowspan="2"><p>North</p></td><td><p>Q1</p></td><td><p>Lead A</p></td></tr><tr><td><p>Q2</p></td><td><p>Lead B</p></td></tr><tr><td colspan="50"><p>Total</p></td><td></td></tr>${'<tr><td colspan="2"><table><tr><td rowspan="2"></td></tr></table></td><td></td><td></td></tr>'.repeat(2)}</table>`,
    );
  });

  it("omits hidden ODT sections", async () => {
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Visible intro.</text:p><text:section text:style-name="Sect1" text:name="Internal" text:display="none"><text:p>Internal margin 42%.</text:p></text:section><text:section text:name="Shown" text:display="true"><text:p>Shown section.</text:p></text:section><text:p>Visible end.</text:p></office:text></office:body></office:document-content>';
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Visible intro.</p><p>Shown section.</p><p>Visible end.</p>",
    );
  });

  it("omits ODT text hidden by character styles", async () => {
    const xml = [
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">',
      '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties text:display="none"/></style:style>',
      '<style:style style:name="T2" style:family="text" style:parent-style-name="Retired"/>',
      '<style:style style:name="Base" style:family="text"><style:text-properties text:display="none"/></style:style>',
      '<style:style style:name="Derived" style:family="text" style:parent-style-name="Base"/></office:automatic-styles>',
      "<office:body><office:text>",
      '<text:p>Use <text:span text:style-name="T1">the obsolete west or<text:line-break/></text:span> the north entrance.</text:p>',
      '<text:p>Wait near the <text:span text:style-name="T2">old blue or </text:span>red marker.</text:p>',
      '<text:p>Shown <text:span text:style-name="Shown">again</text:span>.</text:p>',
      '<text:p>Bring your <text:span text:style-name="Retired">draft or permit</text:span>badge.</text:p>',
      '<text:p>Take <text:span text:style-name="Retired">the old <text:span text:style-name="Shown">the new</text:span><text:span> stairs</text:span></text:span> up.</text:p>',
      '<text:p>Keep <text:span text:style-name="Derived">visible</text:span>.</text:p>',
      "</office:text></office:body></office:document-content>",
    ].join("");
    const styles =
      '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:styles>' +
      '<style:style style:name="Retired" style:family="text"><style:text-properties text:display="none"/></style:style>' +
      '<style:style style:name="Shown" style:family="text" style:parent-style-name="Retired"><style:text-properties text:display="true"/></style:style>' +
      '<style:style style:name="Base" style:family="text"><style:text-properties text:display="true"/></style:style>' +
      "</office:styles></office:document-styles>";
    const result = await openDocument(
      new JSZip().file("content.xml", xml).file("styles.xml", styles),
      "odt",
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Use  the north entrance.</p><p>Wait near the red marker.</p><p>Shown <span>again</span>.</p><p>Bring your badge.</p><p>Take <span>the new</span> up.</p><p>Keep <span>visible</span>.</p>",
    );
  });

  it("keeps ODT ruby readings apart from their base text", async () => {
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>' +
      '<text:p>Read <text:ruby text:style-name="Ru1"><text:ruby-base>漢字</text:ruby-base><text:ruby-text>かんじ</text:ruby-text></text:ruby> here.</text:p>' +
      "</office:text></office:body></office:document-content>";
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Read <ruby>漢字<rt>かんじ</rt></ruby> here.</p>");
  });

  it("respects ODT hidden text and hidden paragraph fields", async () => {
    // Field markup as LibreOffice Writer 24.2 saves it: no text:is-hidden, and the field text only in
    // text:string-value.
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><office:text>' +
      '<text:p>Gate code <text:hidden-text text:condition="ooow:1" text:string-value="4471 (staff only)"/>is posted.</text:p>' +
      '<text:p>Shown field <text:hidden-text text:condition="ooow:0" text:string-value="visible note"/><text:s/>end.</text:p>' +
      '<text:p><text:hidden-paragraph text:condition="ooow:1"/>Internal margin is 42%.</text:p>' +
      '<text:p><text:hidden-paragraph text:condition="ooow:0" text:is-hidden="true"/>Kept paragraph.</text:p>' +
      '<text:p>Outer <draw:frame><draw:text-box><text:p><text:hidden-paragraph text:condition="ooow:1"/>Boxed.</text:p></draw:text-box></draw:frame>stays.</text:p>' +
      "</office:text></office:body></office:document-content>";
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Gate code is posted.</p><p>Shown field visible note<span data-odf-whitespace> </span>end.</p><p>Kept paragraph.</p><p>Outer stays.</p>",
    );
  });

  it("omits ODT text hidden by paragraph styles", async () => {
    const xml = [
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">',
      '<office:automatic-styles><style:style style:name="P1" style:family="paragraph"><style:text-properties text:display="none"/></style:style>',
      '<style:style style:name="P2" style:family="paragraph" style:parent-style-name="Retired"/>',
      '<style:style style:name="Shown" style:family="text"><style:text-properties text:display="true"/></style:style></office:automatic-styles>',
      "<office:body><office:text>",
      '<text:p text:style-name="P1">Use the obsolete west entrance.</text:p>',
      '<text:h text:outline-level="2" text:style-name="Retired">Retired section</text:h>',
      '<text:p text:style-name="P2">Draft <text:span text:style-name="Shown">North entrance</text:span> only.</text:p>',
      '<text:p text:style-name="TextOnly">Paragraph ignores text family.</text:p>',
      "<text:p>Keep this.</text:p>",
      "</office:text></office:body></office:document-content>",
    ].join("");
    const styles =
      '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:styles>' +
      '<style:style style:name="Retired" style:family="paragraph"><style:text-properties text:display="none"/></style:style>' +
      '<style:style style:name="TextOnly" style:family="text"><style:text-properties text:display="none"/></style:style>' +
      "</office:styles></office:document-styles>";
    const result = await openDocument(
      new JSZip().file("content.xml", xml).file("styles.xml", styles),
      "odt",
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p><span>North entrance</span></p><p>Paragraph ignores text family.</p><p>Keep this.</p>",
    );
  });

  it("maps ODT heading outline levels to HTML heading tags", async () => {
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:h text:outline-level="1">1</text:h><text:h text:outline-level="2">2</text:h><text:h text:outline-level="3">3</text:h><text:h text:outline-level="6">6</text:h><text:h text:outline-level="10">10</text:h><text:h text:outline-level="0">0</text:h><text:h text:outline-level="1.5">1.5</text:h><text:h text:outline-level="abc">abc</text:h><text:h>none</text:h></office:text></office:body></office:document-content>';
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<h1>1</h1><h2>2</h2><h3>3</h3><h6>6</h6><h6>10</h6><h2>0</h2><h2>1.5</h2><h2>abc</h2><h2>none</h2>",
    );
  });

  it("maps ODT numbered list styles to ordered lists and preserves nested levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const content =
      `<office:document-content ${ns}>` +
      '<office:automatic-styles><text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/><text:list-level-style-bullet text:level="2"/></text:list-style><text:list-style style:name="L2"><text:list-level-style-bullet text:level="1"/></text:list-style><text:list-style style:name="L3"><text:list-level-style-number text:level="1" style:num-format=""/><text:list-level-style-number text:level="2"/></text:list-style><text:list-style><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style></office:automatic-styles>' +
      '<office:body><office:text><text:list text:style-name="L1"><text:list-item><text:p>One</text:p><text:list><text:list-item><text:p>Sub</text:p></text:list-item></text:list></text:list-item><text:list-item><text:p><draw:frame><draw:text-box><text:list text:style-name="L1"><text:list-item><text:p>Boxed</text:p></text:list-item></text:list></draw:text-box></draw:frame></text:p></text:list-item></text:list><text:list text:style-name="L2"><text:list-item><text:p>Bullet</text:p></text:list-item></text:list><text:list text:style-name="M1"><text:list-item><text:p>Header style</text:p></text:list-item></text:list><text:list text:style-name="Numbering_20_123"><text:list-item><text:p>First</text:p><text:list><text:list-item><text:p>Nested</text:p></text:list-item></text:list></text:list-item></text:list><text:list text:style-name="Numbering_20_123"><text:list-header><text:list><text:list-item><text:p>Under header</text:p></text:list-item></text:list></text:list-header></text:list><text:list text:style-name="L3"><text:list-item><text:p>No number</text:p><text:list><text:list-item><text:p>No format</text:p></text:list-item></text:list></text:list-item></text:list><text:list><text:list-item><text:p>Plain</text:p></text:list-item></text:list></office:text></office:body></office:document-content>';
    const styles = `<office:document-styles ${ns}><office:styles><text:list-style style:name="L2"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style><text:list-style style:name="Numbering_20_123"><text:list-level-style-number text:level="1" style:num-format="1"/><text:list-level-style-number text:level="2" style:num-format="1"/></text:list-style></office:styles><office:automatic-styles><text:list-style style:name="M1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style></office:automatic-styles></office:document-styles>`;
    const html = async (styles: string) => {
      const result = await openDocument(
        new JSZip().file("content.xml", content).file("styles.xml", styles),
        "odt",
      );
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    expect(await html(styles)).toBe(
      "<ol><li><p>One</p><ul><li><p>Sub</p></li></ul></li><li><p><ol><li><p>Boxed</p></li></ol></p></li></ol><ul><li><p>Bullet</p></li></ul><ul><li><p>Header style</p></li></ul><ol><li><p>First</p><ol><li><p>Nested</p></li></ol></li></ol><ol><ol><li><p>Under header</p></li></ol></ol><ul data-odf-unmarked><li><p>No number</p><ul><li><p>No format</p></li></ul></li></ul><ul><li><p>Plain</p></li></ul>",
    );
    expect(await html("<office:document-styles>")).toBe(
      "<ol><li><p>One</p><ul><li><p>Sub</p></li></ul></li><li><p><ol><li><p>Boxed</p></li></ol></p></li></ol><ul><li><p>Bullet</p></li></ul><ul><li><p>Header style</p></li></ul><ul><li><p>First</p><ul><li><p>Nested</p></li></ul></li></ul><ul><ul><li><p>Under header</p></li></ul></ul><ul data-odf-unmarked><li><p>No number</p><ul><li><p>No format</p></li></ul></li></ul><ul><li><p>Plain</p></li></ul>",
    );
  });

  it.each([
    { styleStart: "5", itemStart: undefined, expected: '<ol start="5"><li>' },
    { styleStart: "0", itemStart: "4", expected: '<ol start="0"><li value="4">' },
    { styleStart: "7", itemStart: "1.5", expected: '<ol start="7"><li>' },
    { styleStart: "3", itemStart: undefined, format: "I", expected: '<ol start="3" type="I"><li>' },
    { styleStart: "1", itemStart: undefined, format: "a", expected: '<ol start="1" type="a"><li>' },
  ])(
    "keeps ODT list numbers for style start $styleStart and item start $itemStart",
    async ({ styleStart, itemStart, format = "1", expected }) => {
      const item = itemStart === undefined ? "" : ` text:start-value="${itemStart}"`;
      const content =
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
        `<office:automatic-styles><text:list-style style:name="Steps"><text:list-level-style-number text:level="1" style:num-format="${format}" text:start-value="${styleStart}"/></text:list-style></office:automatic-styles>` +
        `<office:body><office:text><text:list text:style-name="Steps"><text:list-item${item}><text:p>Review</text:p></text:list-item><text:list-item><text:p>Send</text:p></text:list-item></text:list></office:text></office:body></office:document-content>`;
      const result = await openDocument(new JSZip().file("content.xml", content), "odt");
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`${expected}<p>Review</p></li><li><p>Send</p></li></ol>`);
    },
  );

  it.each([
    { continued: 'text:continue-numbering="true"', expected: '<ol start="3">' },
    { continued: 'text:continue-list="list1"', expected: '<ol start="3">' },
    { continued: "", expected: "<ol>" },
  ])(
    "numbers a continued ODT list after the paragraph that splits it ($continued)",
    async ({ continued, expected }) => {
      // LibreOffice splits a numbered list around a plain paragraph and marks the second part as continued.
      const list = (id: string, items: string[], attrs = "") =>
        `<text:list xml:id="${id}" ${attrs} text:style-name="Steps">${items.map((item) => `<text:list-item><text:p>${item}</text:p></text:list-item>`).join("")}</text:list>`;
      const content =
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:xml="http://www.w3.org/XML/1998/namespace">' +
        '<office:automatic-styles><text:list-style style:name="Steps"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style></office:automatic-styles>' +
        `<office:body><office:text>${list("list1", ["Review", "Send"])}<text:p>Wait for a reply.</text:p>${list("list2", ["Merge", "Deploy"], continued)}</office:text></office:body></office:document-content>`;
      const result = await openDocument(new JSZip().file("content.xml", content), "odt");
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(
        `<ol><li><p>Review</p></li><li><p>Send</p></li></ol><p>Wait for a reply.</p>${expected}<li><p>Merge</p></li><li><p>Deploy</p></li></ol>`,
      );
    },
  );

  it("keeps raised and lowered numbers in ODS cells", async () => {
    // LibreOffice Calc saves a raised or lowered character as a span with an automatic text style.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Units"><table:table-row><table:table-cell office:value-type="string"><text:p>10 m<text:span text:style-name="T1">2</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>H<text:span text:style-name="T2">2</text:span>O</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["10 m²", "H₂O"]);
  });

  it("keeps a raised or lowered ODS number whose span ends in a space", async () => {
    // LibreOffice Calc keeps a space formatted with the number inside the same span.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Units"><table:table-row><table:table-cell office:value-type="string"><text:p>10<text:span text:style-name="T1">6 </text:span>requests, H<text:span text:style-name="T2">2 </text:span>gas</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["10⁶ requests, H₂ gas"]);
  });

  it("keeps raised and lowered ion charges in ODS cells", async () => {
    // LibreOffice Calc saves a raised charge such as the 2+ of Ca²⁺ as one span with a text style.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style><style:style style:name="T3" style:family="text"><style:text-properties style:text-position="0% 100%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Ions"><table:table-row><table:table-cell office:value-type="string"><text:p>Ca<text:span text:style-name="T1">2+</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>Na<text:span text:style-name="T1">+</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>SO<text:span text:style-name="T2">4</text:span><text:span text:style-name="T1">2−</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>a<text:span text:style-name="T1"><text:span text:style-name="T3">+</text:span></text:span>b</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>x<text:span text:style-name="T1"><text:span text:style-name="T1">2</text:span><text:span text:style-name="T3">+</text:span></text:span>y</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["Ca²⁺", "Na⁺", "SO₄²⁻", "a+b", "x²+y"]);
  });

  it("keeps ODS ruby readings apart from their cell text", async () => {
    const cells = [
      "<text:p><text:ruby><text:ruby-base>漢字</text:ruby-base><text:ruby-text>かんじ</text:ruby-text></text:ruby>の話</text:p>",
      "<text:p><text:ruby><text:ruby-base>東京</text:ruby-base><text:ruby-text> </text:ruby-text></text:ruby></text:p>",
    ].map((paragraph) => `<table:table-cell>${paragraph}</table:table-cell>`);
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Words"><table:table-row>${cells.join("")}</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["漢字(かんじ)の話", "東京"]);
  });
  // LibreOffice writes every index as the templates it was built from, then the built index.
  const indexes = [
    "table-of-content",
    "illustration-index",
    "table-index",
    "object-index",
    "user-index",
    "alphabetical-index",
    "bibliography",
  ].map(
    (name) =>
      `<text:${name}><text:${name}-source><text:index-title-template>Index</text:index-title-template><text:${name}-entry-template><text:index-entry-text/><text:index-entry-span>: </text:index-entry-span><text:index-entry-page-number/></text:${name}-entry-template></text:${name}-source><text:index-body><text:index-title><text:p>Index</text:p></text:index-title><text:p>Field notes: 1</text:p></text:index-body></text:${name}>`,
  );
  it("leaves out ODP objects on a layer hidden on screen", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const frame = (layer: string, words: string) =>
      `<draw:frame draw:layer="${layer}"><draw:text-box><text:p>${words}</text:p></draw:text-box></draw:frame>`;
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles/><office:master-styles><draw:layer-set><draw:layer draw:name="layout"/><draw:layer draw:name="Draft" draw:display="none"/><draw:layer draw:name="HandoutLayer" draw:display="printer"/></draw:layer-set></office:master-styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:body><office:presentation><draw:page draw:name="page1">${frame("layout", "Visible slide text")}${frame("Draft", "Draft note")}${frame("HandoutLayer", "Printed handout only")}</draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual(["<p>Visible slide text</p>"]);
  });

  it("shows each ODP slide's name for a slide name field", async () => {
    // Impress saves the field as the placeholder "<slide-name>" and an unnamed slide as "page2".
    const field = "<loext:page-name>&lt;slide-name&gt;</loext:page-name>";
    const page = (name: string) =>
      `<draw:page draw:name="${name}"><draw:frame><draw:text-box><text:p>Name ${field}</text:p></draw:text-box></draw:frame></draw:page>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"><office:body><office:presentation>${page("Intro")}${page("page2")}</office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p>Name Intro</p>",
      "<p>Name Slide 2</p>",
    ]);
  });

  it("keeps counting ODP list numbers across adjacent lists until the shape or cell ends", async () => {
    // LibreOffice saves a numbered list from a PowerPoint deck as two lists; Impress shows 1, 2, 3.
    const numbered = (name: string) =>
      `<text:list-style style:name="${name}"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="1"/></text:list-style>`;
    const list = (style: string, ...words: string[]) =>
      `<text:list text:style-name="${style}">${words.map((word) => `<text:list-item><text:p>${word}</text:p></text:list-item>`).join("")}</text:list>`;
    const cell = (content: string) => `<table:table-cell>${content}</table:table-cell>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:automatic-styles>${numbered("L2")}${numbered("L3")}${numbered("L7").replace('text:level="1"', 'text:level="1" text:start-value="7"')}</office:automatic-styles><office:body><office:presentation><draw:page draw:name="Plan"><draw:frame><draw:text-box>${list("L2", "First")}${list("L3", "Second", "Third")}<text:p>Note</text:p>${list("L3", "Fresh")}${list("L3", "Fresh too").replace("<text:list ", '<text:list text:continue-numbering="false" ')}${list("L7", "Seven")}</draw:text-box></draw:frame><draw:custom-shape>${list("L3", "Shape")}</draw:custom-shape><draw:frame><table:table><table:table-row>${cell(list("L2", "A"))}${cell(list("L3", "B"))}</table:table-row></table:table></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]?.html).toBe(
      '<ol><li><p>First</p></li></ol><ol start="2"><li><p>Second</p></li><li><p>Third</p></li></ol><p>Note</p><ol start="4"><li><p>Fresh</p></li></ol><ol><li><p>Fresh too</p></li></ol><ol start="7"><li><p>Seven</p></li></ol><ol><li><p>Shape</p></li></ol><table><tr><td><ol><li><p>A</p></li></ol></td><td><ol><li><p>B</p></li></ol></td></tr></table>',
    );
  });

  it("restarts ODP list numbers when the number format changes in a text box", async () => {
    // Impress shows 1. 2. then a) b) then 1. for these lists, not 1. 2. then c) d).
    const numbered = (name: string, format: string, suffix: string) =>
      `<text:list-style style:name="${name}"><text:list-level-style-number text:level="1" style:num-suffix="${suffix}" style:num-format="${format}"/></text:list-style>`;
    const list = (style: string, ...words: string[]) =>
      `<text:list text:style-name="${style}">${words.map((word) => `<text:list-item><text:p>${word}</text:p></text:list-item>`).join("")}</text:list>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:automatic-styles>${numbered("L2", "1", ".")}${numbered("L3", "a", ")")}${numbered("L4", "1", ".")}</office:automatic-styles><office:body><office:presentation><draw:page draw:name="Plan"><draw:frame><draw:text-box>${list("L2", "One", "Two")}${list("L3", "Alpha", "Beta")}${list("L4", "Three")}</draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]?.html).toBe(
      '<ol><li><p>One</p></li><li><p>Two</p></li></ol><ol type="a"><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="a"><p>Alpha</p></li><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="a"><p>Beta</p></li></ol><ol><li><p>Three</p></li></ol>',
    );
  });

  it("leaves Impress slide comments out of the ODP slide", async () => {
    // Impress saves a slide comment as officeooo:annotation and shows it only as a marker.
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:officeooo="http://openoffice.org/2009/office"><office:body><office:presentation><draw:page draw:name="page1"><draw:frame><draw:text-box><text:p>Slide text</text:p></draw:text-box></draw:frame><officeooo:annotation><dc:creator>Alice</dc:creator><dc:date>2026-12-01T10:00:00</dc:date><text:p>Fix this slide</text:p></officeooo:annotation></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Slide text</p>");
  });

  it("keeps text formatting from the drawing style of an ODP shape", async () => {
    // Impress's Filled and Outlined drawing styles inherit bold text from its Shapes style.
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"';
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles><style:style style:name="Graphic" style:family="graphic"/><style:style style:name="Shapes" style:family="graphic" style:parent-style-name="Graphic"><style:text-properties fo:font-size="18pt" fo:font-weight="bold"/></style:style><style:style style:name="Filled" style:family="graphic" style:parent-style-name="Shapes"><style:graphic-properties draw:fill="gradient"/></style:style><style:style style:name="Filled_20_Blue" style:display-name="Filled Blue" style:family="graphic" style:parent-style-name="Filled"><style:text-properties fo:color="#ffffff"/></style:style></office:styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:automatic-styles><style:style style:name="gr1" style:family="graphic" style:parent-style-name="Filled_20_Blue"><style:graphic-properties fo:min-height="0cm" fo:min-width="0cm"/><style:paragraph-properties style:writing-mode="lr-tb"/></style:style><style:style style:name="gr2" style:family="graphic"><style:text-properties style:text-underline-style="solid" style:text-line-through-style="solid" style:text-position="sub 58%"/></style:style><style:style style:name="P1" style:family="paragraph"><style:text-properties style:text-underline-style="none" style:text-line-through-style="none" style:text-position="0%"/></style:style></office:automatic-styles><office:body><office:presentation><draw:page draw:name="page1"><draw:custom-shape draw:style-name="gr1" draw:layer="layout"><text:p>Filled blue label</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape><draw:custom-shape draw:style-name="gr2"><text:p>Old price</text:p><text:p text:style-name="P1">New price</text:p></draw:custom-shape></draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<strong><p>Filled blue label</p></strong><p><sub><u><s>Old price</s></u></sub></p><p>New price</p>",
    );
  });

  it("keeps bold from the presentation style of an ODP title", async () => {
    // Impress's Sunset template makes titles bold in its title style, after the style's bullet list.
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"';
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles><style:style style:name="Sunset-title" style:family="presentation"><style:graphic-properties draw:fill="none"><text:list-style style:name="Sunset-title"><text:list-level-style-bullet text:level="1" text:bullet-char="●"><style:text-properties fo:font-size="45%"/></text:list-level-style-bullet></text:list-style></style:graphic-properties><style:text-properties fo:font-size="33pt" fo:font-style="normal" fo:font-weight="bold"/></style:style></office:styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:automatic-styles><style:style style:name="pr1" style:family="presentation" style:parent-style-name="Sunset-title"><style:graphic-properties fo:min-height="2.5cm"/></style:style></office:automatic-styles><office:body><office:presentation><draw:page draw:name="page1"><draw:frame presentation:style-name="pr1" draw:layer="layout" presentation:class="title"><draw:text-box><text:p>Quarterly results</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<strong><p>Quarterly results</p></strong>");
  });

  it("leaves the code of an ODT script field out of the preview", async () => {
    // Writer saves Insert > Field > Script with its code inline, and shows only a field mark, not the code.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0"><office:body><office:text><text:p>Total <text:script script:language="JavaScript">alert(1)</text:script>end.</text:p><text:p><text:script script:language="JavaScript">alert(2)</text:script></text:p><text:p>Below</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Total end.</p><p><br></p><p>Below</p>");
  });

  it("keeps the prefix and suffix of ODT list numbers, as in 1) and (i)", async () => {
    // LibreOffice saves a Word list numbered "1)" or "(i)" with the brackets as the level's prefix and suffix.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-suffix=")" style:num-format="1"/></text:list-style><text:list-style style:name="L2"><text:list-level-style-number text:level="1" style:num-prefix="(" style:num-suffix=")" style:num-format="i"/></text:list-style><text:list-style style:name="L3"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="a"/></text:list-style></office:automatic-styles><office:body><office:text><text:list text:style-name="L1"><text:list-item><text:p>One</text:p></text:list-item></text:list><text:list text:style-name="L2"><text:list-item><text:p>Two</text:p></text:list-item></text:list><text:list text:style-name="L3"><text:list-item><text:p>Three</text:p></text:list-item></text:list></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // The browser's own markers always end in "."; a level that ends in "." keeps them.
    expect(result.pages[0]!.html).toBe(
      '<ol><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="1"><p>One</p></li></ol><ol type="i"><li data-odf-prefix="(" data-odf-suffix=")" data-odf-format="i"><p>Two</p></li></ol><ol type="a"><li><p>Three</p></li></ol>',
    );
  });

  it.each(["odt", "odp"] as const)("reads %s text and rejects unsupported XML", async (kind) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"><office:body>${kind === "odt" ? `<office:text><text:p>Field<text:s text:c="0"/> notes<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>\n  <text:p>Sourced on site</text:p></text:note-body></text:note> today<text:note text:id="edn1" text:note-class="endnote"><text:note-citation>i</text:note-citation><text:note-body><text:h>Appendix</text:h></text:note-body></text:note></text:p>${indexes.join("")}</office:text>` : '<draw:page draw:name="Overview"><text:h>Launch plan</text:h><presentation:notes><draw:frame><draw:text-box><text:p>Speaker only</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>'}</office:body></office:document-content>`,
    );
    const result = await openDocument(archive, kind);
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toContain(kind === "odt" ? "Field notes" : "Launch plan");
    expect(result.pages[0]!.html).not.toContain("Speaker only");
    if (kind === "odt")
      expect(result.pages[0]!.html).toBe(
        `<p>Field notes<sup>1</sup> today<sup>i</sup></p>${"<p>Index</p><p>Field notes: 1</p>".repeat(indexes.length)}<hr><p><sup>1</sup>Sourced on site</p><p><sup>i</sup></p><h2>Appendix</h2>`,
      );
    for (const source of [
      '<!DOCTYPE x [<!ENTITY external SYSTEM "file:///etc/passwd">]><x>&external;</x>',
      '<html><body><p title="<!--">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="-->">&e;</b></body></html>',
      '<html><body><p title="<![CDATA[">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="]]>">&e;</b></body></html>',
      '<!DOC<!DOCTYPE a>TYPE x [<!EN<!DOCTYPE a>TITY e "boom">]><x>&e;</x>',
      '<?test <![CDATA[ ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><pre><![CDATA[x]]></pre></body></html>',
      '<?test <!-- ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><!-- x --></body></html>',
      "<html><body>" + "<!--".repeat(80_000) + "</body></html>",
      "<html><body>" + "<![CDATA[".repeat(80_000) + "</body></html>",
      '<html><body><p prototype="x">x</p></body></html>',
    ]) {
      archive.file("content.xml", source);
      await expect(openDocument(archive, kind)).rejects.toMatchObject({ code: "xml-invalid" });
    }
  });

  it("leaves ODP objects hidden on screen out of slides", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:drawooo="http://openoffice.org/2010/draw"><office:body><office:presentation><draw:page>' +
        '<draw:custom-shape draw:name="Visible"><text:p>Visible slide text</text:p></draw:custom-shape>' +
        '<draw:custom-shape draw:name="Draft" drawooo:display="none"><text:p>Unshown slide draft</text:p></draw:custom-shape>' +
        '<draw:frame drawooo:display="printer"><draw:text-box><text:p>Printer-only text</text:p></draw:text-box></draw:frame>' +
        '<draw:frame drawooo:display="screen"><draw:text-box><text:p>Screen-only text</text:p></draw:text-box></draw:frame>' +
        "</draw:page></office:presentation></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Visible slide text</p><p>Screen-only text</p>");
  });

  it("shows ODT characters in the Symbol font as the symbols, not private-use boxes", async () => {
    // Writer saves Symbol characters as U+F020 to U+F0FF; a style names the font directly or through
    // a font-face declaration, which can be called something other than the family.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:font-face-decls><style:font-face style:name="Symbol1" svg:font-family="Symbol" style:font-charset="x-symbol"/></office:font-face-decls><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-family="Symbol" style:font-pitch="variable" style:font-charset="x-symbol"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:font-name="Symbol1"/></style:style><style:style style:name="T3" style:family="text"><style:text-properties style:font-name="Wingdings"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="Standard">Angle <text:span text:style-name="T1">\uf061</text:span> = 5<text:span text:style-name="T2">\uf0b1</text:span>2 <text:span text:style-name="T2"><text:span text:style-name="T3">\uf061</text:span>\uf0ae</text:span> \uf061</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Angle <span>\u03b1</span> = 5<span>\u00b1</span>2 <span><span>\uf061</span>\u2192</span> \uf061</p>",
    );
  });

  it("keeps the blank lines of empty ODT paragraphs", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties text:display="none"/></style:style></office:automatic-styles><office:body><office:text><text:p>Dear team,</text:p><text:p/><text:p><text:soft-page-break/></text:p><text:p><text:bookmark text:name="_GoBack"/></text:p><text:p><text:span text:style-name="T2"/></text:p><text:p><text:span text:style-name="T1">Draft</text:span></text:p><text:p>Thanks</text:p><text:h text:outline-level="1"/></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Dear team,</p><p><br></p><p><br></p><p><br></p><p><br></p><p></p><p>Thanks</p><h1><br></h1>",
    );
  });

  it("counts ODT footnote marks against the preview size limit", async () => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Lead<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>${'"'.repeat(1_450_000)}</text:note-citation><text:note-body><text:p>Body</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>`,
    );
    await expect(openDocument(archive, "odt")).rejects.toMatchObject({
      code: "rendered-too-large",
    });
  });

  it("keeps OpenDocument image descriptions in image alt text", async () => {
    const archive = new JSZip()
      .file(
        "content.xml",
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:l="http://www.w3.org/1999/xlink" xmlns:s="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">' +
          '<office:body><office:text><text:p><draw:frame><draw:image l:href="picture.png"/><s:title>Logo</s:title><s:desc>Research &amp; &quot;Design&quot;</s:desc></draw:frame>Visible caption</text:p></office:text></office:body></office:document-content>',
      )
      .file(
        "picture.png",
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
        { base64: true },
      );

    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toMatch(
      /^<p><img src="data:image\/png;base64,[^"]+" alt="Logo Research &amp; &quot;Design&quot;">Visible caption<\/p>$/,
    );
  });

  it("keeps the blank line after a line break that ends an ODT paragraph", async () => {
    // Writer lays out a paragraph ending in Shift+Enter with one more, empty line; a <br> that ends a block draws nothing.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style></office:automatic-styles><office:body><office:text><text:p>Title<text:line-break/></text:p><text:p>Mid<text:line-break/>dle</text:p><text:p><text:span text:style-name="T1">Bold<text:line-break/></text:span></text:p><text:p><text:line-break/></text:p><text:p>A<draw:frame><draw:text-box><text:p>B<text:line-break/></text:p></draw:text-box></draw:frame></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Title<br><br></p><p>Mid<br>dle</p><p><span><strong>Bold<br></strong></span><br></p><p><br><br></p><p>A<p>B<br><br></p></p>",
    );
  });

  it("leaves ODT words without underline or strikethrough when their span turns them off", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties style:text-line-through-style="solid" style:text-line-through-type="single" style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"/></style:style><style:style style:name="T1" style:family="text"><style:text-properties style:text-line-through-style="none" style:text-line-through-type="none" style:text-underline-style="none"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="P1">Underlined <text:span text:style-name="T1">plain</text:span> end</text:p><text:p text:style-name="P1">Outer <text:span><text:span text:style-name="T1">nested</text:span></text:span></text:p><text:p text:style-name="P1">word<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>note</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // Text decorations reach every descendant in CSS, so plain spans must sit outside <u> and <s> at any depth.
    expect(result.pages[0]!.html).toBe(
      "<p><u><s>Underlined </s></u><span>plain</span><u><s> end</s></u></p><p><u><s>Outer </s></u><span><span>nested</span></span></p><p><u><s>word</s></u><u><s><sup>1</sup></s></u></p><hr><p><sup>1</sup>note</p>",
    );
  });

  it("keeps ODT frame text out of the formatting of its paragraph, also through a link or its own span", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><office:automatic-styles><style:style style:name="P2" style:family="paragraph"><style:text-properties fo:font-weight="bold"/></style:style><style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic"/></style:style><style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color" fo:font-weight="bold"/></style:style><style:style style:name="fr1" style:family="graphic" style:parent-style-name="Frame"><style:graphic-properties style:vertical-pos="top" style:vertical-rel="paragraph-content" style:horizontal-pos="center" style:horizontal-rel="paragraph-content"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="P1"><draw:frame draw:style-name="fr1" draw:name="Frame1" text:anchor-type="paragraph" svg:width="1.9689in" draw:z-index="0"><draw:text-box fo:min-height="0in"><text:p text:style-name="Frame_20_contents">Inside frame</text:p></draw:text-box></draw:frame>Bold intro tail</text:p><text:p text:style-name="P2">Bold <text:a xlink:type="simple" xlink:href="https://example.com/">link <draw:frame draw:name="F1" text:anchor-type="as-char" svg:width="1in"><draw:text-box><text:p text:style-name="Frame_20_contents">In link</text:p></draw:text-box></draw:frame> more</text:a></text:p><text:p text:style-name="P2">Bold <text:span text:style-name="T1"><draw:frame draw:name="F2" text:anchor-type="as-char" svg:width="1in"><draw:text-box><text:p text:style-name="Frame_20_contents">In span</text:p></draw:text-box></draw:frame></text:span> end</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // Inside <strong> or <u>, the browser would rebuild them around the frame's own paragraph.
    expect(result.pages[0]!.html).toBe(
      "<p><p>Inside frame</p><strong><u>Bold intro tail</u></strong></p><p><strong>Bold link </strong><p>In link</p><strong> more</strong></p><p><strong>Bold </strong><span><p>In span</p></span><strong> end</strong></p>",
    );
  });

  it("keeps ODT frame text out of the formatting of the span it sits in", async () => {
    // Writer saves a text box anchored as a character inside the span of the text around it.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic" fo:font-weight="bold"/></style:style><style:style style:name="fr1" style:family="graphic" style:parent-style-name="Frame"><style:graphic-properties style:vertical-pos="top" style:vertical-rel="baseline"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="Standard">Start <text:span text:style-name="T1">bold </text:span><text:span text:style-name="T1"><draw:frame draw:style-name="fr1" draw:name="Frame1" text:anchor-type="as-char" svg:width="2in" draw:z-index="0"><draw:text-box fo:min-height="0.3in"><text:p text:style-name="Standard">Inside frame</text:p></draw:text-box></draw:frame></text:span><text:span text:style-name="T1"><text:s/>after</text:span> end</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // Inside <strong> or <em>, the browser would rebuild them around the frame's own paragraph.
    expect(result.pages[0]!.html).toBe(
      "<p>Start <span><strong><em>bold </em></strong></span><span><p>Inside frame</p></span><span><strong><em><span data-odf-whitespace> </span>after</em></strong></span> end</p>",
    );
  });

  it("continues ODT numbering past markerless nested lists", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const style =
      '<text:list-style style:name="Numbered"><text:list-level-style-number text:level="1" text:start-value="2" style:num-format="1"/><text:list-level-style-number text:level="2" style:num-format="a"/></text:list-style>';
    const nested =
      "<text:list><text:list-item><text:p>Subitem</text:p></text:list-item></text:list>";
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>${style}</office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Numbered">
          <text:list-item>${nested}</text:list-item>
          <text:list-item><text:p>Three</text:p></text:list-item>
          <text:list-item>${nested}</text:list-item>
          <text:list-item><text:p>Four</text:p></text:list-item>
        </text:list>
        <text:list text:style-name="Numbered" text:continue-numbering="true" xml:id="second">
          <text:list-item text:start-value="19">${nested}</text:list-item>
          <text:list-item><text:p>Five</text:p></text:list-item>
        </text:list>
        <text:list text:style-name="Numbered" text:continue-list="second">
          <text:list-item><text:p>Six</text:p></text:list-item>
          <text:list-item text:start-value="7"><text:p>Seven</text:p>${nested}</text:list-item>
        </text:list>
      </office:text></office:body></office:document-content>`.replaceAll(/>\s+</g, "><"),
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    const sublist = '<ol type="a"><li><p>Subitem</p></li></ol>';
    expect(result.pages[0]!.html).toBe(
      `<ol start="3">${sublist}<li><p>Three</p></li>${sublist}<li><p>Four</p></li></ol>` +
        `<ol start="5">${sublist}<li><p>Five</p></li></ol>` +
        `<ol start="6"><li><p>Six</p></li><li value="7"><p>Seven</p>${sublist}</li></ol>`,
    );
  });

  it("hides markers on an ODT list level whose number format is empty, but not on its sub-levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>
        <text:list-style style:name="Steps">
          <text:list-level-style-number text:level="1" style:num-format=""/>
          <text:list-level-style-number text:level="2" style:num-format="a"/>
        </text:list-style>
      </office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Steps"><text:list-item><text:p>Note</text:p>
          <text:list><text:list-item><text:p>Letter</text:p></text:list-item></text:list>
        </text:list-item></text:list>
      </office:text></office:body></office:document-content>`.replaceAll(/>\s+</g, "><"),
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      '<ul data-odf-unmarked><li><p>Note</p><ol type="a"><li><p>Letter</p></li></ol></li></ul>',
    );
  });

  it("keeps an ODP slide's indented bullets at their own levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:body><office:presentation><draw:page draw:name="Slide"><draw:frame><draw:text-box>
        <text:list>
          <text:list-item><text:soft-page-break/><text:list>
            <text:list-item><text:p>Indented first</text:p></text:list-item>
            <text:list-item><text:list><text:list-item><text:p>Deep</text:p></text:list-item></text:list></text:list-item>
          </text:list></text:list-item>
          <text:list-item><text:p>Top</text:p></text:list-item>
        </text:list>
      </draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`.replaceAll(
        />\s+</g,
        "><",
      ),
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<ul><ul><li><p>Indented first</p></li><ul><li><p>Deep</p></li></ul></ul><li><p>Top</p></li></ul>",
    ]);
  });

  it("keeps ODT footnote citations inline on styled paragraphs", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-weight="normal" fo:font-style="normal"/></style:style></office:automatic-styles><office:body><office:text><text:p>Body<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p text:style-name="P1">Note</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Body<sup>1</sup></p><hr><p data-odf-normal-weight data-odf-normal-style><sup>1</sup>Note</p>",
    );
  });

  it("shows the checkboxes of an ODT task list, also on nested and individually ticked items", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>
        <text:list-style style:name="Tasks">
          <text:list-level-style-bullet text:level="1" text:bullet-char="☐"/>
          <text:list-level-style-bullet text:level="2" text:bullet-char="☒"/>
        </text:list-style>
        <text:list-style style:name="Done"><text:list-level-style-bullet text:level="1" text:bullet-char="☑"/></text:list-style>
        <text:list-style style:name="Plain"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/></text:list-style>
      </office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Tasks">
          <text:list-item><text:p>Open</text:p>
            <text:list><text:list-item><text:p>Dropped</text:p></text:list-item></text:list>
          </text:list-item>
          <text:list-item text:style-override="Done"><text:p>Ticked</text:p></text:list-item>
          <text:list-item text:style-override="Plain"><text:p>Bullet</text:p></text:list-item>
        </text:list>
      </office:text></office:body></office:document-content>`.replaceAll(/>\s+</g, "><"),
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      '<ul><li data-odf-bullet="☐"><p>Open</p><ul><li data-odf-bullet="☒"><p>Dropped</p></li></ul></li>' +
        '<li data-odf-bullet="☑"><p>Ticked</p></li><li><p>Bullet</p></li></ul>',
    );
  });

  it("reads EPUB chapters whose manifest media type is not lowercase", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type=" Application/XHTML+XML "/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter text</p></body></html>',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain("Chapter text");
  });
  it("preserves EPUB table column and column group spans", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><table><colgroup><col span="2" style="width:100px"/><col style="width:300px"/></colgroup><colgroup span="2"/></table></body></html>',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain(
      '<colgroup><col span="2" style="width:100px"><col style="width:300px"></colgroup><colgroup span="2"></colgroup>',
    );
  });

  it("keeps EPUB table frame and rules", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><table border="1" frame="hsides" rules="groups"><tbody><tr><td>a</td></tr></tbody></table></body></html>',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain('<table border="1" frame="hsides" rules="groups">');
  });

  it("renders only the first supported EPUB switch case or its fallback", async () => {
    const math = "http://www.w3.org/1998/Math/MathML";
    const svg = "http://www.w3.org/2000/svg";
    const ops = "http://www.idpf.org/2007/ops";
    const cml = "http://www.xml-cml.org/schema";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="${ops}" xmlns:ops="${ops}"><body>
          <epub:switch>
            <epub:case required-namespace="${math}"><math xmlns="${math}"><mi>x</mi></math></epub:case>
            <epub:case required-namespace="${svg}">skip second match</epub:case>
            <epub:default>skip math fallback</epub:default>
          </epub:switch>
          <ops:switch>
            <ops:case required-namespace="${svg}"><svg xmlns="${svg}"><switch><text>SVG switch</text></switch></svg></ops:case>
            <ops:default>skip SVG fallback</ops:default>
          </ops:switch>
          <epub:switch>
            <epub:case required-namespace="${cml}"><cml xmlns="${cml}">skip CML</cml></epub:case>
            <epub:default><span>CML fallback</span></epub:default>
          </epub:switch>
        </body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain(`<math xmlns="${math}"><mi>x</mi></math>`);
    expect(page.html).toContain(
      `<svg xmlns="${svg}"><switch><text>SVG switch</text></switch></svg>`,
    );
    expect(page.html).toContain("<span>CML fallback</span>");
    expect(page.html).not.toContain("skip ");
  });

  it("keeps EPUB ruby readings apart from their base text in titles", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">第一章 <ruby>漢字<rt>かんじ</rt></ruby>の話</a></li>
          <li><a href="b.xhtml"><ruby><rb>旧</rb><rb>金</rb><rb>山</rb><rtc>San Francisco</rtc></ruby></a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第二章 <ruby><rb>東京</rb><rtc><rt>とうきょう</rt></rtc></ruby>と<ruby>京都<rp>(</rp><rt>きょうと</rt><rp>)</rp><rtc>Kyoto</rtc></ruby></h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "第一章 漢字(かんじ)の話" },
      { index: 1, title: "旧金山(San Francisco)" },
    ]);
    expect((await book.page(1)).title).toBe("第二章 東京(とうきょう)と京都(きょうと)(Kyoto)");
  });

  it("names EPUB chapters from only the matching branch of an epub:switch", async () => {
    const math = "http://www.w3.org/1998/Math/MathML";
    const pi = `<epub:switch><epub:case required-namespace="${math}"><math xmlns="${math}"><mi>π</mi></math></epub:case><epub:default>pi</epub:default></epub:switch>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Digits of ${pi}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>Area and ${pi}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Digits of π" }]);
    expect((await book.page(1)).title).toBe("Area and π");
  });

  it("keeps raised and lowered numbers in EPUB chapter titles", async () => {
    // Pandoc writes H~2~O and m^2^ headings into nav.xhtml as <sub> and <sup>.
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Water is H<sub>2</sub>O</a></li>
          <li><a href="b.xhtml">Area in m<sup>2</sup> and Na<sup>+</sup>, 10<sup>6 </sup>rows</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area in m<sup>2</sup></h1></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Water is H₂O" },
      { index: 1, title: "Area in m² and Na⁺, 10⁶ rows" },
    ]);
    expect((await book.page(1)).title).toBe("Area in m²");
  });

  it("keeps raised and lowered MathML numbers in EPUB chapter titles", async () => {
    // Pandoc writes a $x^2 = 4$ heading into nav.xhtml as MathML, not as <sup>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Solving ${math("<mrow><msup><mi>x</mi><mn>2</mn></msup><mo>=</mo><mn>4</mn></mrow>")} for ${math("<msqrt><mn>2</mn></msqrt>")} and ${math("<mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></mfrac>")}</a></li>
          <li><a href="b.xhtml">Terms ${math("<msub><mi>a</mi><mn>1</mn></msub>")}, ${math("<msup><mn>10</mn><mrow><mo>−</mo><mn>3</mn></mrow></msup>")}, ${math("<msup><mi>x</mi><mi>n</mi></msup>")} and ${math("<msup><mi>x</mi><mfrac><mn>1</mn><mn>2</mn></mfrac></msup>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area in ${math("<msup><mi>m</mi><mn>2</mn></msup>")} of side ${math("<msqrt><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></msqrt>")}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Solving x²=4 for √2 and (a+b)/2" },
      { index: 1, title: "Terms a₁, 10⁻³, xn and x1/2" },
    ]);
    expect((await book.page(1)).title).toBe("Area in m² of side √(x+1)");
  });

  it("keeps the index of MathML roots in EPUB chapter titles", async () => {
    // Pandoc writes a $\sqrt[3]{125}$ heading into nav.xhtml and the chapter as <mroot>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
          <item id="c" href="c.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Cube root ${math("<mroot><mn>125</mn><mn>3</mn></mroot>")}</a></li>
          <li><a href="b.xhtml">Fourth root ${math("<mroot><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mn>4</mn></mroot>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Side ${math("<mroot><mn>125</mn><mn>3</mn></mroot>")}</h1></body></html>`,
      )
      // An index that is itself a root is read once, not once per nesting level per level.
      .file(
        "c.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${math(
          "<mroot><mn>2</mn>".repeat(40) + "<mn>3</mn>" + "</mroot>".repeat(40),
        )}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Cube root ³√125" },
      { index: 1, title: "Fourth root ⁴√(x+1)" },
    ]);
    expect((await book.page(1)).title).toBe("Side ³√125");
    expect((await book.page(2)).title).toBe(`${"2".repeat(39)}³√2`);
  });

  it("keeps MathML spaces between words and numbers in EPUB chapter titles", async () => {
    // Pandoc writes $5\,\mathrm{kg}$ and $10\,000$ headings with <mspace width="0.167em"/>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow>${body}</mrow><annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const kg =
      '<mn>5</mn><mspace width="0.167em" /><mrow><mi mathvariant="normal">k</mi><mi mathvariant="normal">g</mi></mrow>';
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Lifting ${math(kg)} and ${math('<mn>10</mn><mspace width="0.167em" /><mn>000</mn>')} stars</a></li>
          <li><a href="b.xhtml">Case ${math('<mi>x</mi><mo>=</mo><mn>1</mn><mspace width="1em" /><mi>y</mi><mo>=</mo><mn>2</mn>')}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      // \quad and \thinspace keep a space between numbers; a zero, negative or missing width joins, and a space
      // beside an operator is left out, as in the document text.
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${math(
          '<mn>1</mn><mspace width="1em"/><mn>2</mn><mspace width="thinmathspace"/><mn>3</mn>' +
            '<mspace width="-0.167em"/><mn>4</mn><mspace width="0em"/><mn>5</mn><mspace/><mn>6</mn>' +
            '<mspace width="5e-1em"/><mn>7</mn>',
        )} ${math('<mi>a</mi><mspace width="0.167em"/><mo>+</mo><mspace width="0.167em"/><mi>b</mi>')}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Lifting 5 kg and 10 000 stars" },
      { index: 1, title: "Case x=1 y=2" },
    ]);
    expect((await book.page(1)).title).toBe("1 2 3456 7 a+b");
  });

  it("keeps both MathML scripts of a number raised and lowered in EPUB chapter titles", async () => {
    // Pandoc writes $\mathrm{SO}_4^{2-}$ and $x_1^2$ headings into nav.xhtml as <msubsup>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Sulfate ${math('<msubsup><mrow><mi mathvariant="normal">S</mi><mi mathvariant="normal">O</mi></mrow><mn>4</mn><mrow><mn>2</mn><mo>−</mo></mrow></msubsup>')}, ${math("<msubsup><mi>x</mi><mn>1</mn><mn>2</mn></msubsup>")} and ${math("<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Sulfate SO₄²⁻, x₁² and xi2" }]);
  });

  it("keeps MathML binomials and matrix rows and cells apart in EPUB chapter titles", async () => {
    // Pandoc writes $\binom{6}{3}$ as a fraction without a bar between stretchy brackets.
    const binomial =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mo stretchy="true" form="prefix">(</mo><mfrac linethickness="0"><mn>6</mn><mn>3</mn></mfrac><mo stretchy="true" form="postfix">)</mo></mrow><annotation encoding="application/x-tex">\\binom{6}{3}</annotation></semantics></math>';
    // Pandoc writes $\begin{pmatrix}1 & 23\\ 4 & 5\end{pmatrix}$ this way.
    const matrix =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mo stretchy="true" form="prefix">(</mo><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>23</mn></mtd></mtr><mtr><mtd><mn>4</mn></mtd><mtd><mn>5</mn></mtd></mtr></mtable><mo stretchy="true" form="postfix">)</mo></mrow><annotation encoding="application/x-tex">A</annotation></semantics></math>';
    // Its $\begin{aligned}a &= b\\ c &= d\end{aligned}$ closes the gap before each equals sign.
    const aligned =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><mtable><mtr><mtd columnalign="right" style="text-align: right; padding-right: 0"><mi>a</mi></mtd><mtd columnalign="left" style="text-align: left; padding-left: 0"><mo>=</mo><mi>b</mi></mtd></mtr><mtr><mtd columnalign="right" style="text-align: right; padding-right: 0"><mi>c</mi></mtd><mtd columnalign="left" style="text-align: left; padding-left: 0"><mo>=</mo><mi>d</mi></mtd></mtr></mtable></math>';
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Choosing ${binomial} from ${matrix} when ${aligned}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Choosing (6 3) from (1 23; 4 5) when a=b; c=d" },
    ]);
  });

  it("ignores formatting whitespace inside MathML scripts in EPUB chapter titles", async () => {
    const power = `<math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mn>10</mn><mrow>
      <mo>−</mo>
      <mn>3</mn>
    </mrow></msup></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Scale ${power}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Scale 10⁻³" }]);
  });

  it("leaves MathML annotations out of EPUB chapter titles", async () => {
    const math = (tex: string, body: string) =>
      `<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">${tex}</annotation></semantics></math>`;
    const energy = math(
      "E=mc^2",
      "<mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow>",
    );
    const pi = math("\\pi", "<mi>π</mi>");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Proof of ${energy}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area and ${pi}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Proof of E=mc²" }]);
    expect((await book.page(1)).title).toBe("Area and π");
  });

  it("leaves the metadata, description and style sheet of an inline SVG out of EPUB chapter titles", async () => {
    // Inkscape saves RDF metadata in every SVG, Sketch a description and Illustrator a style sheet;
    // the page shows none of them.
    const icon = (name: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cc="http://creativecommons.org/ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" viewBox="0 0 10 10"><title>${name}</title><desc>Created with Sketch.</desc><metadata><rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format></cc:Work></rdf:RDF></metadata><defs><style>.cls-1{fill:none}</style></defs><circle class="cls-1" cx="5" cy="5" r="4"/></svg>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">${icon("Star")} Getting started</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${icon("Leaf")} Plants<script>init()</script><noscript>No JS</noscript><template>Tpl</template></h1></body></html>`,
      );
    const book = await openEpub(archive);
    // The SVG's own title names it, as an image's alt text does.
    expect(book.contents).toEqual([{ index: 0, title: "Star Getting started" }]);
    expect((await book.page(1)).title).toBe("Leaf Plants");
  });

  it("keeps the spaces Inkscape preserves on SVG text in EPUB pages", async () => {
    // Inkscape marks each text element, not the drawing, with xml:space="preserve".
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "a.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><text xml:space="preserve" x="0" y="15"><tspan x="0" y="15">Total:    42</tspan></text></svg></body></html>`,
      );
    const book = await openEpub(archive);
    expect((await book.page(0)).html).toContain(
      '<text x="0" y="15" xml:space="preserve"><tspan x="0" y="15">Total:    42</tspan></text>',
    );
  });

  it("names an EPUB chapter from the alt text of an image heading", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
          <item id="img" href="prologue.png" media-type="image/png"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">One</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title></title></head><body>
          <h1><img src="prologue.png" alt="Prologue"/></h1><p>It began at night.</p>
        </body></html>`,
      );
    const book = await openEpub(archive);
    // The chapter picker reads these three in order: the chapter's contents title, the page title
    // of the open chapter, then "Chapter N". The second chapter is missing from the contents.
    expect(book.contents).toEqual([{ index: 0, title: "One" }]);
    expect(book.chapters[1]?.title).toBeUndefined();
    expect((await book.page(1)).title).toBe("Prologue");
  });

  it("names EPUB contents links by the elements their aria-labelledby references", async () => {
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml" aria-labelledby="route north" aria-label="Map"><img alt="Map"/></a></li>
          <li><a href="b.xhtml" aria-labelledby="missing" aria-label="South">Map</a></li>
          <li><a href="a.xhtml#more" aria-labelledby="named">More</a></li>
        </ol></nav><span id="north">North</span><img id="route" aria-hidden="true" alt="Route"/>
        <span id="named" aria-label="Appendix">Ignored</span></body></html>`,
      )
      .file("a.xhtml", '<html><body><p id="more">First</p></body></html>')
      .file("b.xhtml", "<html><body>Second</body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Route North" },
      { index: 1, title: "South" },
      { index: 0, anchor: "more", title: "Appendix" },
    ]);
    expect(book.chapters[0]?.title).toBe("Route North");
  });

  it("leaves aria-hidden icon text out of EPUB contents titles", async () => {
    // Material Symbols draws "menu_book" as an icon; the link's accessible name is "Chapter One".
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml"><span aria-hidden="true" class="icon">menu_book</span> Chapter One</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First</p></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Chapter One" }]);
  });

  it("keeps hidden text inside a hidden element that names an EPUB contents link", async () => {
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml" aria-labelledby="r">Map</a></li>
        </ol></nav><span id="r" aria-hidden="true">Route <b aria-hidden="true">North</b></span></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First</p></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Route North" }]);
  });

  it("keeps a line break in an EPUB contents label as a space", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Chapter One<br/>The Beginning</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file("b.xhtml", "<html><body><h1>Chapter Two<br/>The Storm</h1></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Chapter One The Beginning" }]);
    expect(book.chapters[0]?.title).toBe("Chapter One The Beginning");
    expect((await book.page(1)).title).toBe("Chapter Two The Storm");
  });

  it("cuts long EPUB titles before a flag or joined emoji that crosses the limit", async () => {
    const flagged = `${"a".repeat(118)}🇯🇵 tail`;
    const family = `${"b".repeat(117)}👨‍👩‍👧 tail`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">${flagged}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file("b.xhtml", `<html><body><h1>${family}</h1></body></html>`);
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "a".repeat(118) }]);
    expect((await book.page(1)).title).toBe("b".repeat(117));
  });

  it("keeps EPUB data URL images and fonts that declare MIME parameters", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body><img alt="Kept" src="data:image/png;charset=utf-8;base64,${png}"/><img alt="Not base64" src="data:image/png;charset=utf-8,${png}"/><img alt="SVG" src="data:image/svg+xml;charset=utf-8;base64,PHN2Zz4="/></body></html>`,
      )
      .file(
        "book.css",
        '@font-face{src:url("data:font/woff2;charset=utf-8;base64,d09GMgAAAAAAAAAA")}',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Kept" src="${page.assets[0]}"`);
    expect(page.html).toContain("Not base64SVG");
    expect(page.styles).toEqual([
      { css: '@font-face{src:url("data:font/woff2;base64,d09GMgAAAAAAAAAA")}', media: "" },
    ]);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("keeps EPUB data URL images with fragments or percent-encoded base64", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const encoded = encodeURIComponent(png);
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body>` +
          `<img alt="Fragment" src="data:image/png;base64,${png}#icon"/>` +
          `<img alt="Encoded" src="data:image/png; base64 ,${encoded}"/>` +
          `</body></html>`,
      )
      .file("book.css", `.bg{background:url("data:image/png;base64,${png}#iefix")}`);
    const page = await (await openEpub(archive)).page(0);
    const fragment = /alt="Fragment" src="([^"]+)"/.exec(page.html)?.[1];
    const encodedSrc = /alt="Encoded" src="([^"]+)"/.exec(page.html)?.[1];
    expect(page.assets).toHaveLength(2);
    expect(page.assets).toEqual(expect.arrayContaining([fragment, encodedSrc]));
    expect(page.styles).toEqual([{ css: `.bg{background:url("${fragment}")}`, media: "" }]);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps an EPUB video poster given as a data URL", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file("clip.mp4", new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]))
      .file(
        "one.xhtml",
        `<html><body><video src="clip.mp4" poster="data:image/jpeg;base64,${jpeg}"></video></body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    const poster = /poster="([^"]+)"/.exec(page.html)?.[1];
    expect(poster).toBeDefined();
    expect(page.assets).toContain(poster);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("shows an EPUB object image given as a data URL", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body><object data="data:image/jpeg;base64,${jpeg}" type="image/jpeg">Map</object></body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    const src = /<img[^>]* src="([^"]+)"/.exec(page.html)?.[1];
    expect(src).toBeDefined();
    expect(page.assets).toContain(src);
    expect(page.html).toContain('alt="Map"');
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB audio and video sources given as data URLs", async () => {
    const wav = Buffer.from("524946462400000057415645", "hex").toString("base64");
    const mp4 = Buffer.from("000000106674797069736f6d00000000", "hex").toString("base64");
    const m4a = Buffer.from("00000010667479704d34412000000000", "hex").toString("base64");
    const ogg = Buffer.from("4f67675300020000", "hex").toString("base64");
    const webm = Buffer.from("1a45dfa39f42868101", "hex").toString("base64");
    const mp3 = Buffer.from("49443303000000000000", "hex").toString("base64");
    const mp3Frame = Buffer.from("fffb9000", "hex").toString("base64");
    const webp = Buffer.from("524946462400000057454250", "hex").toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body>
          <audio id="direct" src="data:audio/wav;base64,${wav}"></audio>
          <audio id="source"><source src="data:audio/x-wav;base64,${wav}" type="audio/wave"/><source src='data:audio/ogg; codecs="opus";base64,${ogg}'/><source src="data:audio/webm;base64,${webm}"/><source src="data:audio/mp3;base64,${mp3}"/><source src="data:audio/mpeg;base64,${mp3Frame}"/><source src="data:audio/x-m4a;base64,${m4a}"/><source src="data:audio/wav;base64,${webp}"/><source src="data:audio/wav;base64,${mp4}"/><source src="data:text/html;base64,PGI+eDwvYj4="/><source src="data:audio/wav,RIFF0000WAVE"/></audio>
          <video id="clip" src="data:video/mp4;codecs=avc1.42E01E%2Cmp4a.40.2;base64,${mp4}"><source src="data:video/webm;base64,${webm}"/></video>
        </body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(9);
    expect(page.html).toContain(`<audio id="direct" src="${page.assets[0]}" controls></audio>`);
    expect(page.html).toContain(`<source type="audio/wav" src="${page.assets[1]}">`);
    expect(page.html).toContain(
      `<video id="clip" src="${page.assets[7]}" controls playsinline><source src="${page.assets[8]}"></video>`,
    );
    expect(page.html.match(/<source\b/g)).toHaveLength(7);
    const types = await Promise.all(
      page.assets.map(async (url) => (await fetch(url)).headers.get("Content-Type")),
    );
    expect(types).toEqual([
      "audio/wav",
      "audio/wav",
      "audio/ogg",
      "audio/webm",
      "audio/mpeg",
      "audio/mpeg",
      "audio/mp4",
      "video/mp4",
      "video/webm",
    ]);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB data URL images declared as image/jpg", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body><img alt="Photo" src="data:image/jpg;base64,${jpeg}"/></body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Photo" src="${page.assets[0]}"`);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("opens a spine image chapter whose manifest type is image/jpg", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    );
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="page" href="page.jpg" media-type="image/jpg"/></manifest><spine><itemref idref="page"/></spine></package>',
      )
      .file("page.jpg", jpeg);
    const page = await (await openEpub(archive)).page(0);
    expect(page.imagePage).toBe(true);
    expect(page.html).toBe(`<img src="${page.assets[0]}" alt="">`);
    expect(page.fixed).toEqual({ width: 1, height: 1 });
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("renders image/jpg manifest resources without extensions and matching objects", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    );
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id="cover" href="cover" media-type="image/jpg"/><item id="banner" href="banner.jpg" media-type="image/jpg"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><body><img alt="Cover" src="cover"/><object data="banner.jpg" type="image/jpg">Fallback</object></body></html>',
      )
      .file("cover", jpeg)
      .file("banner.jpg", jpeg);
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(2);
    expect(page.html).toContain(`alt="Cover" src="${page.assets[0]}"`);
    expect(page.html).toContain(`alt="Fallback" src="${page.assets[1]}"`);
    expect(page.html).not.toContain(">Fallback<");
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB data URL fonts declared with legacy font types", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file(
        "book.css",
        '@font-face{src:url("data:application/x-font-woff;charset=utf-8;base64,d09GRgAAAAAAAAAA"),url("data:font/truetype;charset=utf-8;base64,AAEAAAAAAAAAAAAA"),url("data:font/opentype;base64,T1RUTwAAAAAAAAAA")}',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      {
        css: '@font-face{src:url("data:font/woff;base64,d09GRgAAAAAAAAAA"),url("data:font/ttf;base64,AAEAAAAAAAAAAAAA"),url("data:font/otf;base64,T1RUTwAAAAAAAAAA")}',
        media: "",
      },
    ]);
  });

  it("keeps EPUB data URL fonts and images labelled application/octet-stream", async () => {
    // Fontello's embedded CSS labels its icon font this way; browsers sniff generic data URLs.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body><img alt="Kept" src="data:application/octet-stream;base64,${png}"/></body></html>`,
      )
      .file(
        "book.css",
        "@font-face{src:url('data:application/octet-stream;base64,d09GRgAAAAAAAAAA') format('woff')}",
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Kept" src="${page.assets[0]}"`);
    expect(page.styles).toEqual([
      {
        css: "@font-face{src:url(\"data:font/woff;base64,d09GRgAAAAAAAAAA\") format('woff')}",
        media: "",
      },
    ]);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("renders ODT, ODP and notebook JPEGs with metadata larger than 256 KiB", async () => {
    const metadata = Buffer.alloc(65_537);
    metadata.set([0xff, 0xe2, 0xff, 0xff]);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      ...Array.from({ length: 5 }, () => metadata),
      Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 35, 0, 33]),
    ]);
    for (const [kind, body] of [
      [
        "odt",
        '<office:text><text:p><draw:frame><draw:image l:href="photo.jpg"/><s:title>Photo</s:title></draw:frame></text:p></office:text>',
      ],
      [
        "odp",
        '<office:presentation><draw:page><draw:frame><draw:image l:href="photo.jpg"/><s:title>Photo</s:title></draw:frame></draw:page></office:presentation>',
      ],
    ] as const) {
      const archive = new JSZip()
        .file(
          "content.xml",
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:l="http://www.w3.org/1999/xlink" xmlns:s="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">' +
            `<office:body>${body}</office:body></office:document-content>`,
        )
        .file("photo.jpg", jpeg);
      const result = await openDocument(archive, kind);
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toMatch(
        /<img src="data:image\/jpeg;base64,[^"]+" alt="Photo">/,
      );
    }
    const notebook = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          cells: [
            {
              cell_type: "code",
              source: "",
              outputs: [
                {
                  output_type: "display_data",
                  data: { "image/jpeg": jpeg.toString("base64"), "text/plain": "Photo" },
                },
              ],
            },
          ],
        }),
      ),
    );
    if (notebook.type !== "notebook") throw new Error("Expected notebook");
    expect(notebook.cells[0]!.outputs).toEqual([
      { kind: "image", text: `data:image/jpeg;base64,${jpeg.toString("base64")}` },
    ]);
  });

  it("reads EPUB chapters in spine order and removes active and remote content", async () => {
    const metadata = Buffer.alloc(65_537);
    metadata.set([0xff, 0xe2, 0xff, 0xff]);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      ...Array.from({ length: 5 }, () => metadata),
      Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 35, 0, 33]),
    ]);
    const archive = new JSZip()
      .file("Book/logo.jpg", jpeg)
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="Book/book.opf"/></rootfiles></container>',
      )
      .file(
        "Book/book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id=" b " href="two&amp;&#x26;&#38;.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref=" b "/><itemref idref=" a "/></spine></package>',
      )
      .file(
        "Book/one.xhtml",
        `<html><head><title>${"a".repeat(119)}🚀</title></head><body><h1>First chapter</h1><img src="cover.png" alt="Cover"/><img src="logo.jpg" alt="Logo"/><img src="https://example.com/tracker.png"/><script>alert(1)</script><style>@import "https://example.com/style.css";</style></body></html>`,
      )
      .file(
        "Book/two&&&.xhtml",
        '<?xml-stylesheet href="a<b.css"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd"><html><head><title>Second</title></head><body><h1>Second chapter</h1><p>A&nbsp;B &copy; &mdash; &NotEqualTilde; &amp;lt;</p><p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p><center><p>Archive <strike>draft</strike> edition</p></center><pre><![CDATA[Use &amp; and &lt; literally]]></pre><pre><![CDATA[<!DOCTYPE html><!ENTITY author "Ada">]]></pre><!-- <!ENTITY note "x"> --><img src="cover.png" alt="&lt; &copy; &NotEqualTilde;"/></body></html>',
      )
      .file(
        "Book/cover.png",
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
    const book = await openEpub(archive);
    const first = await book.page(0);
    const second = await book.page(1);
    expect([first.title, second.title]).toEqual(["Second", "a".repeat(119)]);
    expect(first.html).toContain("A\u00a0B © — ≂̸ &amp;lt;");
    expect(first.html).toContain(
      '<p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p>',
    );
    expect(first.html).toContain("<center><p>Archive <strike>draft</strike> edition</p></center>");
    expect(first.html).toContain("<pre>Use &amp;amp; and &amp;lt; literally</pre>");
    expect(first.html).toContain(
      "<pre>&lt;!DOCTYPE html&gt;&lt;!ENTITY author &quot;Ada&quot;&gt;</pre>",
    );
    expect(first.html).toContain('alt="&lt; © ≂̸"');
    expect(second.html).toContain(`src="${second.assets[0]}"`);
    expect(second.html).toContain(`alt="Logo" src="${second.assets[1]}"`);
    const image = await fetch(second.assets[0]!);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    for (const url of [...first.assets, ...second.assets]) URL.revokeObjectURL(url);
    expect(second.html).not.toMatch(/https:|script|alert/);
  });

  it("resolves shared EPUB spine fallbacks and skips unreadable optional navigation", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
          <item id="cover" fallback="shared"/>
          <item id="chapter" fallback="shared"/>
          <item id="shared" fallback="text"/>
          <item id="text" href="text.xhtml" media-type="application/xhtml+xml"/>
          <item id="cycle-a" fallback="cycle-b"/>
          <item id="cycle-b" fallback="cycle-a"/>
        </manifest><spine toc="ncx">
          <itemref idref="cover" linear="no"/>
          <itemref idref="cycle-a"/>
          <itemref idref="cycle-b"/>
          <itemref idref="chapter"/>
        </spine></package>`,
      )
      .file("toc.ncx", '<?xml version="1.0" encoding="unknown-encoding"?><ncx/>')
      .file("text.xhtml", "<html><body><h1>Readable chapter</h1></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([]);
    expect(book.first).toBe(1);
    expect(book.chapters.map(({ linear }) => linear)).toEqual([false, true]);
    expect((await book.page(1)).title).toBe("Readable chapter");
  });

  it("reports excessive document nesting through the preview error code", () => {
    expect(() => parseXml("<section>".repeat(104) + "text" + "</section>".repeat(104))).toThrow(
      expect.objectContaining({ code: "xml-too-deep" }),
    );
  });

  it("loads local EPUB captions and the narration cues for the current chapter", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="chapter" href="book/chapter.xhtml" media-type="application/xhtml+xml" media-overlay="read"/>
          <item id="read" href="overlays/chapter.smil" media-type="application/smil+xml"/>
          <item id="captions" href="captions.xml" media-type="application/ttml+xml"/>
          <item id="captions-dfxp" href="captions-dfxp.xml" media-type="application/ttaf+xml"/>
          <item id="captions-ext" href="captions-ext.dfxp" media-type="application/xml"/>
          <item id="clip" href="clip.mp4" media-type="video/mp4"/>
        </manifest><spine><itemref idref="chapter"/></spine></package>`,
      )
      .file(
        "book/chapter.xhtml",
        `<html><body><p id="line-1">First line</p>
          <video autoplay=""><track kind="captions" srclang="en" label="English" src="../captions.xml" default=""/>
          <track kind="captions" srclang="fr" label="French" src="../captions-dfxp.xml"/>
          <track kind="captions" srclang="es" label="Spanish" src="../captions-ext.dfxp"/>
          <track kind="captions" src="https://example.test/remote.vtt"/>
          <source src="../clip.mp4#t=00:01:00,00:02:00"/><source src="../clip.mp4#t=,120"/>
          <source src="../clip.mp4#t=npt:2.5,4.25"/></video>
        </body></html>`,
      )
      .file(
        "captions.xml",
        `<tt xmlns="http://www.w3.org/ns/ttml"><body><div begin="1s" timeContainer="seq">
          <div><p begin="500ms" dur="2s">Tea &amp; coffee<br/>served.</p></div>
          <p begin="500ms" end="2s">Thanks.</p>
        </div></body></tt>`,
      )
      .file(
        "captions-dfxp.xml",
        `<tt xmlns="http://www.w3.org/2006/04/ttaf1"><body><div><p begin="0s" end="1.5s">Bonjour.</p></div></body></tt>`,
      )
      .file(
        "captions-ext.dfxp",
        `<tt xmlns="http://www.w3.org/2006/04/ttaf1"><body><div><p begin="1s" dur="1.5s">Hola.</p></div></body></tt>`,
      )
      .file(
        "overlays/chapter.smil",
        `<smil xmlns="http://www.w3.org/ns/SMIL"><body><seq>
          <par><text src="../book/chapter.xhtml#line%2D1"/><audio src="../read.mp3" clipBegin="npt=2s" clipEnd="00:03.250"/></par>
          <par><text src="../book/other.xhtml#skip"/><audio src="../read.mp3"/></par>
          <par><text src="../book/chapter.xhtml#line-1"/><audio src="https://example.test/remote.mp3"/></par>
        </seq></body></smil>`,
      )
      .file("read.mp3", new Uint8Array([255, 251, 16, 0]))
      .file("clip.mp4", new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
    const page = await (await openEpub(archive)).page(0);
    try {
      const tracks = page.html.match(/<track [^>]*>/g);
      expect(tracks).toHaveLength(3);
      expect(tracks?.[0]).toContain('kind="captions" srclang="en" label="English" default');
      expect(tracks?.[1]).toContain('kind="captions" srclang="fr" label="French"');
      expect(tracks?.[2]).toContain('kind="captions" srclang="es" label="Spanish"');
      expect(page.html).toContain("<video controls playsinline>");
      const captions = await Promise.all(
        (tracks ?? []).map(async (track) => {
          const response = await fetch(track.match(/src="([^"]+)"/)?.[1] ?? "");
          return { type: response.headers.get("Content-Type"), text: await response.text() };
        }),
      );
      expect(captions).toEqual([
        {
          type: "text/vtt",
          text: "WEBVTT\n\n00:00:01.500 --> 00:00:03.500\nTea &amp; coffee\nserved.\n\n00:00:04.000 --> 00:00:05.500\nThanks.\n",
        },
        { type: "text/vtt", text: "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nBonjour.\n" },
        { type: "text/vtt", text: "WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHola.\n" },
      ]);
      expect(page.html.match(/#t=[\d.,]+(?=")/g)).toEqual(["#t=60,120", "#t=0,120", "#t=2.5,4.25"]);
      expect(page.narration).toEqual([
        { src: page.assets.at(-1), begin: 2, end: 3.25, anchor: "line-1" },
      ]);
    } finally {
      for (const url of page.assets) URL.revokeObjectURL(url);
    }
  });

  it("preserves the SVG filters used by EPUB artwork", async () => {
    const fxFilter = `<filter id="fx">
      <feMorphology operator="dilate" radius="1 2"/>
      <feTurbulence type="fractalNoise" baseFrequency="0.05" numOctaves="3" seed="7" stitchTiles="stitch" result="noise"/>
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="12" xChannelSelector="R" yChannelSelector="G"/>
      <feConvolveMatrix order="3" kernelMatrix="0 -1 0 -1 5 -1 0 -1 0" divisor="1" bias="0" targetX="1" targetY="1" edgeMode="duplicate" preserveAlpha="true"/>
      <feTile in="noise"/>
    </filter>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="poster.svg" media-type="image/svg+xml"/><item id="b" href="fallback.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      )
      .file(
        "poster.svg",
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
          <filter id="tint"><feColorMatrix type="saturate" values="0.5" color-interpolation-filters="sRGB"/></filter>
          <filter id="shadow">
            <feOffset dx="4" dy="4"/>
            <feComponentTransfer><feFuncA type="linear" slope="0.5"/></feComponentTransfer>
            <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
          </filter>
          <filter id="drop"><feDropShadow dx="2" dy="2" flood-color="gray" flood-opacity="0.5"/></filter>
          <filter id="tone"><feFlood flood-color="red"/><feBlend mode="multiply" in="SourceGraphic"/><feImage href="art.png"/></filter>
          ${fxFilter}
          <rect width="80" height="80" fill="orange" filter="url(#tint)"/>
        </svg>`,
      )
      .file(
        "fallback.xhtml",
        `<html><body><p><br></p><svg><filter id="d"><feDropShadow dx="2"/></filter>${fxFilter}</svg></body></html>`,
      );
    const book = await openEpub(archive);
    const { html } = await book.page(0);
    expect(html).toContain("<feColorMatrix ");
    expect(html).toContain('color-interpolation-filters="sRGB"');
    expect(html).toContain('values="0.5"');
    expect(html).toContain('<feOffset dx="4" dy="4">');
    expect(html).toContain("<feComponentTransfer><feFuncA ");
    expect(html).toContain('slope="0.5"');
    expect(html).toContain('<feMerge><feMergeNode></feMergeNode><feMergeNode in="SourceGraphic">');
    expect(html).toContain('<feDropShadow dx="2" dy="2" flood-color="gray" flood-opacity="0.5">');
    expect(html).toContain('<feFlood flood-color="red">');
    expect(html).toContain('<feBlend in="SourceGraphic" mode="multiply">');
    expect(html).not.toContain("feImage");
    expect(html).toContain('filter="url(#tint)"');
    const fallbackHtml = (await book.page(1)).html;
    expect(fallbackHtml).toContain('<feDropShadow dx="2">');
    for (const output of [html, fallbackHtml]) {
      expect(output).toContain('<feMorphology operator="dilate" radius="1 2">');
      expect(output).toContain(
        '<feTurbulence result="noise" type="fractalNoise" baseFrequency="0.05" numOctaves="3" seed="7" stitchTiles="stitch">',
      );
      expect(output).toContain(
        '<feDisplacementMap in="SourceGraphic" in2="noise" scale="12" xChannelSelector="R" yChannelSelector="G">',
      );
      expect(output).toContain(
        '<feConvolveMatrix order="3" kernelMatrix="0 -1 0 -1 5 -1 0 -1 0" divisor="1" bias="0" targetX="1" targetY="1" edgeMode="duplicate" preserveAlpha="true">',
      );
      expect(output).toContain('<feTile in="noise"></feTile>');
    }
  });

  it("keeps the RGB channel adjustments in EPUB SVG artwork", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="poster" href="poster.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="poster"/></spine></package>',
      )
      .file(
        "poster.svg",
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
          <filter id="tint"><feComponentTransfer>
            <feFuncR type="linear" slope="0.5"/>
            <feFuncG type="discrete" tableValues="0 0.5 1"/>
            <feFuncB type="gamma" amplitude="2" exponent="3"/>
          </feComponentTransfer></filter>
          <rect width="80" height="80" fill="orange" filter="url(#tint)"/>
        </svg>`,
      );
    const book = await openEpub(archive);
    const { html } = await book.page(0);
    expect(html.match(/<feFunc[RGB][^>]*>/g) ?? []).toEqual([
      '<feFuncR type="linear" slope="0.5">',
      '<feFuncG type="discrete" tableValues="0 0.5 1">',
      '<feFuncB type="gamma" amplitude="2" exponent="3">',
    ]);
  });

  it("keeps the lighting and arithmetic composite of EPUB SVG bevels", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="badge" href="badge.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="badge"/></spine></package>',
      )
      .file(
        "badge.svg",
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
          <filter id="bevel">
            <feGaussianBlur in="SourceAlpha" stdDeviation="2" result="blur"/>
            <feSpecularLighting in="blur" surfaceScale="5" specularConstant="0.75" specularExponent="20" result="shine">
              <fePointLight x="-5000" y="-10000" z="20000"/>
            </feSpecularLighting>
            <feDiffuseLighting in="blur" diffuseConstant="1" result="light">
              <feSpotLight x="10" y="10" z="50" pointsAtX="50" pointsAtY="50" pointsAtZ="0" limitingConeAngle="30"/>
            </feDiffuseLighting>
            <feComposite in="SourceGraphic" in2="shine" operator="arithmetic" k1="0" k2="1" k3="1" k4="0"/>
          </filter>
          <rect width="80" height="80" fill="orange" filter="url(#bevel)"/>
        </svg>`,
      );
    const book = await openEpub(archive);
    const { html } = await book.page(0);
    expect(html).toContain('<fePointLight x="-5000" y="-10000" z="20000">');
    expect(html).toContain("<feDiffuseLighting ");
    expect(html).toContain('diffuseConstant="1"');
    expect(html).toContain("<feSpotLight ");
    expect(html).toContain('pointsAtX="50" pointsAtY="50" pointsAtZ="0" limitingConeAngle="30"');
    expect(html).toContain('operator="arithmetic" k1="0" k2="1" k3="1" k4="0"');
  });

  it("keeps embedded raster images in EPUB SVG artwork", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="poster.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "poster.svg",
        `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">
          <image width="100" height="100" xlink:href="data:;base64,${png}"/>
          <image width="100" height="100" href="data:image/gif;base64,${png}"/>
          <image width="100" height="100" href="data:image/svg+xml;base64,PHN2Zy8+"/>
        </svg>`,
      );
    const { html, assets } = await (await openEpub(archive)).page(0);
    expect(assets).toHaveLength(1);
    const url = assets[0]!;
    try {
      expect(html).toContain(`href="${url}"`);
      expect((await fetch(url)).headers.get("Content-Type")).toBe("image/png");
    } finally {
      URL.revokeObjectURL(url);
    }
  });

  it("keeps line-continued fonts in EPUB SVG stylesheets", async () => {
    const font = Buffer.concat([Buffer.from("OTTO"), Buffer.alloc(8)]).toString("base64");
    const continued = `${font.slice(0, 8)}\\\n${font.slice(8)}`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="poster.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "poster.svg",
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>
          @font-face { font-family: A; src: url("data:;base64,${continued}"); }
          @font-face { font-family: B; src: url("data:font/woff;base64,${font}"); }
        </style></svg>`,
      );
    const { styles } = await (await openEpub(archive)).page(0);
    expect(styles?.[0]?.css).toContain(`font-family: A; src: url("data:font/otf;base64,${font}")`);
    expect(styles?.[0]?.css).toContain("font-family: B; src: url(about:blank)");
  });

  it("preserves MathML table frames and elementary arithmetic in EPUB chapters", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body><math xmlns="http://www.w3.org/1998/Math/MathML">
          <mtable frame="dashed"><mtr><mtd><mn>1</mn></mtd></mtr></mtable>
          <mlongdiv longdivstyle="lefttop"><mn>3</mn><mn>4</mn><mn>12</mn>
            <msgroup position="2" shift="-1"><mn>12</mn><msline length="2"/></msgroup>
          </mlongdiv>
          <mstack><mscarries crossout="verticalstrike"><mscarry><mn>2</mn></mscarry></mscarries>
            <msrow><mo>-</mo><mn>1</mn></msrow>
          </mstack>
        </math></body></html>`,
      );
    const { html } = await (await openEpub(archive)).page(0);
    expect(html).toContain('<mtable frame="dashed">');
    expect(html).toContain('<mlongdiv longdivstyle="lefttop">');
    expect(html).toContain('<msgroup position="2" shift="-1"><mn>12</mn><msline length="2">');
    expect(html).toContain('<mstack><mscarries crossout="verticalstrike"><mscarry>');
    expect(html).toContain("<msrow><mo>-</mo><mn>1</mn></msrow>");
  });

  it.each([
    ["percent-encoded", "My%20Book/book%201.opf", "My Book/book 1.opf", "My Book/one.xhtml"],
    ["literal percent", "My%20Book/book.opf", "My%20Book/book.opf", "My%20Book/one.xhtml"],
    ["malformed percent", "Book%ZZ/book.opf", "Book%ZZ/book.opf", "Book%ZZ/one.xhtml"],
  ])(
    "reads EPUB packages with %s rootfile paths",
    async (_label, fullPath, packagePath, chapterPath) => {
      const archive = new JSZip()
        .file(
          "META-INF/container.xml",
          `<container><rootfiles><rootfile full-path="${fullPath}"/></rootfiles></container>`,
        )
        .file(
          packagePath,
          '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
        )
        .file(
          chapterPath,
          "<html><head><title>First</title></head><body><p>Hello</p></body></html>",
        );
      const book = await openEpub(archive);
      expect(await book.page(0)).toMatchObject({ title: "First", html: "<p>Hello</p>" });
    },
  );

  it.each([
    ["a blank title", "<title> \n </title>", "<h1>Prologue</h1>", "Prologue"],
    ["an empty first heading", "", "<h1></h1><h1>Prologue</h1>", "Prologue"],
    ["malformed XHTML", "", "<p><em>Legacy</p><h1>Prologue</h1>", "Prologue"],
    ["only blank headings", "<title> </title>", "<h1></h1><p>Body</p>", undefined],
  ])("titles EPUB chapters with %s", async (_label, head, body, title) => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file("one.xhtml", `<html><head>${head}</head><body>${body}</body></html>`);
    const book = await openEpub(archive);
    expect((await book.page(0)).title).toBe(title);
  });
});

describe("unlockOpenDocument", () => {
  const fixture = NodeFS.readFileSync(
    new URL("../../../test/fixtures/file-passwords/locked.odt", import.meta.url),
  );

  it("unlocks the fixture identically with and without crypto.subtle, and rejects wrong passwords", async () => {
    const load = () => JSZip.loadAsync(fixture);
    const native = await load();
    await unlockOpenDocument(native, "open me");
    const expected = await native.file("content.xml")?.async("uint8array");
    expect(expected?.byteLength).toBeGreaterThan(0);

    vi.stubGlobal("crypto", undefined);
    try {
      const fallback = await load();
      await unlockOpenDocument(fallback, "open me");
      expect(await fallback.file("content.xml")?.async("uint8array")).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }

    await expect(unlockOpenDocument(await load(), "wrong")).rejects.toMatchObject({
      code: "password-incorrect",
    });
  });
});
