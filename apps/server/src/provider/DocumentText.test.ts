// oxlint-disable effecttsgo/node-builtin-import -- builds archive fixtures with zlib on disk
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import { attachmentStoragePaths, extractedTextPath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "./DocumentText.ts";
import { extractDocumentText } from "./documentTextWorker.ts";

const layer = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-document-text-" }),
  DocumentText.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

function buildZip(parts: Readonly<Record<string, string>>): {
  readonly local: Buffer[];
  readonly central: Buffer[];
  readonly end: Buffer;
} {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const data = Buffer.from(content);
    const compressed = /\.(bmp|bin)$/.test(name) ? NodeZlib.deflateRawSync(data) : data;
    const filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(compressed === data ? 0 : 8, 8);
    header.writeUInt32LE(NodeZlib.crc32(data), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(compressed === data ? 0 : 8, 10);
    directory.writeUInt32LE(NodeZlib.crc32(data), 16);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    local.push(header, filename, compressed);
    central.push(directory, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return { local, central, end };
}

describe("DocumentText", () => {
  it.effect("preserves Word Symbol characters in attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "symbols.docx");
      const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
      const { local, central, end } = buildZip({
        "word/styles.xml":
          `<d:styles xmlns:d="${ns}"><d:style d:type="character" d:styleId="RTL">` +
          '<d:rPr><d:rtl/><d:rFonts d:cs="Wingdings"/></d:rPr></d:style></d:styles>',
        "word/document.xml":
          `<d:document xmlns:d="${ns}" xmlns:s="${ns}" xmlns:x="urn:other"><d:body><d:p><d:r>` +
          '<d:sym s:font="Symbol" s:char="F061"/><d:t> = 5</d:t><d:sym s:font="Symbol" s:char="00b1" x:char="F062"/><d:t>2</d:t><d:sym s:font="Symbol" s:char="F0E2"/>' +
          '<d:sym s:font="Wingdings" s:char="F061"/><d:sym s:font="Symbol" s:char="F081"/>' +
          '<x:sym s:font="Symbol" s:char="F062"/><d:sym x:font="Symbol" s:char="F062"/>' +
          '</d:r><d:r><d:rPr><d:vanish/></d:rPr><d:sym s:font="Symbol" s:char="F062"/></d:r></d:p>' +
          // LibreOffice writes Symbol-font text as U+F020 to U+F0FF in a run whose rFonts names the font.
          '<d:p><d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol"/></d:rPr><d:t>\uf061 a\uf0b1</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts s:hAnsi="Symbol"/></d:rPr><d:t>\uf0a3</d:t></d:r><d:r><d:rPr><d:rFonts d:ascii="Symbol"/></d:rPr><d:t>\uf0ae</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Wingdings" d:hAnsi="Wingdings"/></d:rPr><d:t>\uf0e0</d:t></d:r><d:r><d:rPr><d:rFonts d:ascii="Arial"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Wingdings"/></d:rPr><d:t>\uf0e0</d:t></d:r><d:r><d:rPr><d:rFonts x:hAnsi="Symbol"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:cs="Wingdings"/><d:cs/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:cs="Wingdings"/><d:rtl/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:cs="Wingdings"/><d:cs d:val="0"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:cs="Symbol"/><d:cs/></d:rPr><d:t>\uf062</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:cs="Symbol" d:cstheme="minorBidi"/><d:cs/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:hint="eastAsia" d:eastAsia="Wingdings"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:hint="eastAsia" d:eastAsia="Symbol"/></d:rPr><d:t>\uf062</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:hAnsiTheme="minorHAnsi"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rStyle d:val="RTL"/><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rStyle d:val="RTL"/><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol"/><d:cs d:val="0"/><d:rtl d:val="0"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rStyle d:val="RTL"/><d:rFonts d:ascii="Symbol" d:hAnsi="Symbol" d:cs="Symbol"/></d:rPr><d:t>\uf062</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:hAnsi="Symbol" d:val="superscript"/></d:rPr><d:t>2</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:hAnsi="Symbol"/><d:vertAlign d:val="superscript"/></d:rPr><d:t>\uf02d2</d:t></d:r></d:p></d:body></d:document>',
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const stale = path + "-v26.txt";
      NodeFS.writeFileSync(stale, "= 52");
      const expected =
        "α = 5±2®\nα a±≤\uf0ae\uf0e0\uf061\uf0e0\uf061\uf061\uf061αβ\uf061\uf061β\uf061\uf061αβ2⁻²";
      expect(yield* Effect.promise(() => extractDocumentText(path, ".docx"))).toBe(expected);
      const sidecar = yield* documents.ensure(path);
      expect(sidecar).toBe(path + "-v35.txt");
      expect(NodeFS.readFileSync(sidecar!, "utf8")).toBe(expected);
      expect(attachmentStoragePaths(path)).toContain(stale);
      const rtlPath = NodePath.join(config.attachmentsDir, "symbols-rtl.docx");
      const rtlZip = buildZip({
        "word/styles.xml":
          `<d:styles xmlns:d="${ns}"><d:style d:type="paragraph" d:styleId="Arabic">` +
          '<d:rPr><d:rtl/></d:rPr></d:style><d:style d:type="character" d:styleId="Strong">' +
          "<d:rPr><d:b/></d:rPr></d:style></d:styles>",
        "word/document.xml":
          `<d:document xmlns:d="${ns}"><d:body><d:p><d:pPr><d:pStyle d:val="Arabic"/></d:pPr>` +
          '<d:r><d:rPr><d:rFonts d:hAnsi="Symbol"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          '<d:r><d:rPr><d:rFonts d:hAnsi="Symbol"/><d:cs d:val="0"/><d:rtl d:val="0"/></d:rPr><d:t>\uf061</d:t></d:r>' +
          // Neither an RTL style the paragraph does not use nor a font-less character style makes it cs.
          '</d:p><d:p><d:r><d:rPr><d:rStyle d:val="Strong"/><d:rFonts d:hAnsi="Symbol"/></d:rPr><d:t>\uf062</d:t></d:r>' +
          "</d:p></d:body></d:document>",
      });
      NodeFS.writeFileSync(
        rtlPath,
        Buffer.concat([...rtlZip.local, ...rtlZip.central, rtlZip.end]),
      );
      expect(yield* Effect.promise(() => extractDocumentText(rtlPath, ".docx"))).toBe("\uf061α\nβ");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps Word's Wingdings check boxes, ticks, arrows and faces in attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "wingdings.docx");
      const sym = (char: string) => `<w:r><w:sym w:font="Wingdings" w:char="${char}"/></w:r>`;
      const run = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;
      const { local, central, end } = buildZip({
        "word/document.xml":
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          // As LibreOffice saves them; Word's AutoCorrect turns --> and :) into the same symbols.
          `<w:p>${run("Smoker: ")}${sym("f0fe")}${run(" Yes ")}${sym("f0a8")}${run(" No")}</w:p>` +
          `<w:p>${run("Draft ")}${sym("F0E0")}${run(" Review ")}${sym("00FC")}${sym("F04A")}</w:p>` +
          `<w:p>${["F0DF", "F0E7", "F0E8", "F0F3", "F04B", "F04C", "F06F", "F0FB", "F0FD"].map(sym).join("")}</w:p>` +
          // A mark outside the list still adds nothing.
          `<w:p>${run("a")}${sym("F061")}${run("b")}</w:p></w:body></w:document>`,
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".docx"))).toBe(
        "Smoker: ☑ Yes ☐ No\nDraft → Review ✓☺\n←⬅➡⬄😐☹☐✗☒\nab",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps Word form check boxes and drop-down choices in attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "form.docx");
      // LibreOffice and Word save legacy form fields with the value in ffData and an empty result.
      const field = (
        data: string,
        code: string,
        run = "<w:r>",
        result = "<w:r><w:rPr></w:rPr></w:r>",
      ) =>
        `${run}<w:fldChar w:fldCharType="begin"><w:ffData><w:enabled/>${data}</w:ffData></w:fldChar></w:r>` +
        `<w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
        `${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
      const box = (state: string) =>
        field(`<w:checkBox><w:sizeAuto></w:sizeAuto>${state}</w:checkBox>`, "FORMCHECKBOX");
      const { local, central, end } = buildZip({
        "word/document.xml":
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          `<w:p>${box("<w:checked/>")}<w:r><w:t>Paid</w:t></w:r></w:p>` +
          `<w:p>${box("")}<w:r><w:t>Shipped</w:t></w:r></w:p>` +
          `<w:p>${box('<w:default w:val="1"/>')}<w:r><w:t>Signed</w:t></w:r></w:p>` +
          `<w:p>${box('<w:default w:val="1"/><w:checked w:val="0"/>')}<w:r><w:t>Filed</w:t></w:r></w:p>` +
          '<w:p><w:r><w:t xml:space="preserve">Size: </w:t></w:r>' +
          field(
            '<w:ddList><w:result w:val="1"/><w:listEntry w:val="Small"/><w:listEntry w:val="Large"/></w:ddList>',
            "FORMDROPDOWN",
          ) +
          '<w:r><w:t xml:space="preserve"> </w:t></w:r>' +
          field(
            '<w:ddList><w:listEntry w:val="Red"/><w:listEntry w:val="Blue"/></w:ddList>',
            "FORMDROPDOWN",
          ) +
          "</w:p>" +
          `<w:p>${field("<w:checkBox><w:checked/></w:checkBox>", "FORMCHECKBOX", "<w:r><w:rPr><w:vanish/></w:rPr>")}<w:r><w:t>Secret</w:t></w:r></w:p>` +
          `<w:p>${box('<w:checked w:val="false"/>')}<w:r><w:t>Open</w:t></w:r></w:p>` +
          // Word writes the chosen entry as the result text, so it must show once, not twice.
          '<w:p><w:r><w:t xml:space="preserve">Word: </w:t></w:r>' +
          field(
            '<w:ddList><w:result w:val="1"/><w:listEntry w:val="Small"/><w:listEntry w:val="Large"/></w:ddList>',
            "FORMDROPDOWN",
            "<w:r>",
            "<w:r><w:t>Large</w:t></w:r>",
          ) +
          "</w:p>" +
          '<w:p><w:r><w:t xml:space="preserve">Split:</w:t></w:r>' +
          field(
            '<w:ddList><w:result w:val="1"/><w:listEntry w:val="Small"/><w:listEntry w:val="Large"/></w:ddList>',
            "FORMDROPDOWN",
            "<w:r>",
            '<w:r><w:t xml:space="preserve"> </w:t><w:t>Large</w:t></w:r>',
          ) +
          "</w:p>" +
          // Hidden text after a check box is not the next text, so the mark keeps its space.
          `<w:p>${box("<w:checked/>")}<w:r><w:rPr><w:vanish/></w:rPr><w:t xml:space="preserve"> Hidden</w:t></w:r><w:r><w:t>Seen</w:t></w:r></w:p>` +
          // Word keeps a space typed after the box; the mark's own space must not double it.
          `<w:p>${box("<w:checked/>")}<w:r><w:t xml:space="preserve"> Late</w:t></w:r></w:p>` +
          // A hidden field end still closes the drop-down, so later text cannot take its choice.
          '<w:p><w:r><w:t xml:space="preserve">Hid: </w:t></w:r>' +
          field(
            '<w:ddList><w:result w:val="1"/><w:listEntry w:val="Small"/><w:listEntry w:val="Large"/></w:ddList>',
            "FORMDROPDOWN",
          ).replace(
            '<w:r><w:fldChar w:fldCharType="end"/>',
            '<w:r><w:rPr><w:vanish/></w:rPr><w:fldChar w:fldCharType="end"/>',
          ) +
          "</w:p>" +
          '<w:p><w:r><w:t xml:space="preserve">Range: </w:t></w:r>' +
          field(
            '<w:ddList><w:result w:val="5"/><w:listEntry w:val="Small"/></w:ddList>',
            "FORMDROPDOWN",
          ) +
          "<w:r><w:t>x</w:t></w:r></w:p>" +
          '<w:p><w:r><w:t xml:space="preserve">Empty: </w:t></w:r>' +
          field("<w:ddList/>", "FORMDROPDOWN") +
          "<w:r><w:t>x</w:t></w:r></w:p>" +
          `<w:p><w:del w:id="1">${box("<w:checked/>")}</w:del><w:r><w:t>Kept</w:t></w:r></w:p>` +
          // A form field inside another field's code is code; one inside its result is shown.
          '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> IF </w:instrText></w:r>' +
          `${box("<w:checked/>")}<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Shown</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
          '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> IF </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
          `${box("<w:checked/>")}<w:r><w:t>Inner</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
          // The whole field, with its cached result, can sit in one run.
          '<w:p><w:r><w:t>One:</w:t><w:fldChar w:fldCharType="begin"><w:ffData><w:ddList><w:result w:val="1"/><w:listEntry w:val="Small"/><w:listEntry w:val="Large"/></w:ddList></w:ffData></w:fldChar>' +
          '<w:instrText xml:space="preserve"> FORMDROPDOWN </w:instrText><w:fldChar w:fldCharType="separate"/><w:t>Large</w:t><w:fldChar w:fldCharType="end"/></w:r></w:p>' +
          "</w:body></w:document>",
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const stale = path + "-v30.txt";
      NodeFS.writeFileSync(stale, "Paid\nShipped");
      const expected =
        "☒ Paid\n☐ Shipped\n☒ Signed\n☐ Filed\nSize: Large Red\nSecret\n☐ Open\nWord: Large\nSplit: Large\n☒ Seen\n☒ Late\nHid: Large\nRange: x\nEmpty: x\nKept\nShown\n☒ Inner\nOne:Large";
      expect(yield* Effect.promise(() => extractDocumentText(path, ".docx"))).toBe(expected);
      const sidecar = yield* documents.ensure(path);
      expect(sidecar).toBe(path + "-v35.txt");
      expect(NodeFS.readFileSync(sidecar!, "utf8")).toBe(expected);
      expect(attachmentStoragePaths(path)).toContain(stale);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves PowerPoint Symbol font characters in attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "symbols.pptx");
      const run = (font: string, text: string) =>
        `<a:r><a:rPr lang="en-US">${font}</a:rPr><a:t>${text}</a:t></a:r>`;
      const { local, central, end } = buildZip({
        "ppt/presentation.xml":
          '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels":
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
        "ppt/slides/slide1.xml":
          '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p>' +
          run('<a:latin typeface="Arial"/>', "Angle ") +
          run('<a:latin typeface="Symbol"/>', "\uf061") +
          run('<a:latin typeface="Arial"/>', " = 5") +
          run('<a:sym typeface="Symbol" charset="2"/>', "\uf0b1") +
          run("", "2 \uf0ae") +
          run('<a:latin typeface="Wingdings"/>', "\uf0e0") +
          run('<a:latin typeface="Symbol"/><a:sym typeface="Wingdings"/>', "\uf0e0") +
          run('<a:latin typeface="Symbol"/>', "\uf081") +
          "</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const stale = path + "-v24.txt";
      NodeFS.writeFileSync(stale, "Angle  = 52");
      const expected = "## Slide 1\nAngle α = 5±2 \uf0ae\uf0e0\uf0e0\uf081";
      expect(yield* Effect.promise(() => extractDocumentText(path, ".pptx"))).toBe(expected);
      const sidecar = yield* documents.ensure(path);
      expect(sidecar).toBe(path + "-v28.txt");
      expect(NodeFS.readFileSync(sidecar!, "utf8")).toBe(expected);
      expect(attachmentStoragePaths(path)).toContain(stale);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each<[string, string, Record<string, string>, string?]>([
    [
      "the shape's list style",
      '<a:lstStyle><a:lvl1pPr><a:defRPr><a:latin typeface="Symbol"/></a:defRPr></a:lvl1pPr></a:lstStyle><a:p>',
      {},
    ],
    [
      "the paragraph's default run properties",
      '<a:p><a:pPr><a:defRPr><a:latin typeface="Symbol"/></a:defRPr></a:pPr>',
      {},
    ],
    [
      "the layout's placeholder",
      "<a:lstStyle/><a:p>",
      {
        "ppt/slideLayouts/slideLayout1.xml":
          '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:lstStyle><a:lvl1pPr><a:defRPr><a:latin typeface="Symbol"/></a:defRPr></a:lvl1pPr></a:lstStyle></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>',
      },
    ],
    [
      "the master's body style",
      "<a:lstStyle/><a:p>",
      {
        "ppt/slideLayouts/slideLayout1.xml":
          '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>',
        "ppt/slideMasters/slideMaster1.xml":
          '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:txStyles><p:bodyStyle><a:lvl1pPr><a:defRPr><a:latin typeface="Symbol"/></a:defRPr></a:lvl1pPr></p:bodyStyle></p:txStyles></p:sldMaster>',
      },
    ],
    [
      "the master's other text style, in a plain text box",
      "<a:lstStyle/><a:p>",
      {
        "ppt/slideLayouts/slideLayout1.xml":
          '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>',
        "ppt/slideMasters/slideMaster1.xml":
          '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:txStyles><p:otherStyle><a:lvl1pPr><a:defRPr><a:latin typeface="Symbol"/></a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>',
      },
      "",
    ],
  ])(
    "decodes PowerPoint characters in a Symbol font inherited from %s",
    ([, opening, templates, placeholder = '<p:ph type="body" idx="1"/>']) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const path = NodePath.join(config.attachmentsDir, "inherited-symbol.pptx");
        const { local, central, end } = buildZip({
          "ppt/presentation.xml":
            '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
          "ppt/_rels/presentation.xml.rels":
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
          "ppt/slides/slide1.xml": `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:txBody>${opening}<a:r><a:rPr lang="en-US"/><a:t>\uf061</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
          "ppt/slides/_rels/slide1.xml.rels":
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>',
          ...templates,
        });
        NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
        expect(yield* Effect.promise(() => extractDocumentText(path, ".pptx"))).toBe(
          "## Slide 1\nα",
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps ODT form control values in attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "form.odt");
      // Writer saves each form control in office:forms; draw:control in the text names it by id.
      const { local, central, end } = buildZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0"><office:body><office:text>' +
          '<office:forms><form:form form:name="Standard">' +
          '<form:checkbox form:name="Check Box 1" xml:id="control1" form:id="control1" form:label="Paid" form:state="checked" form:current-state="checked"><form:properties/></form:checkbox>' +
          '<form:checkbox form:name="Check Box 2" xml:id="control2" form:id="control2" form:label="Sent"/>' +
          '<form:checkbox form:name="Check Box 3" xml:id="control3" form:id="control3" form:current-state="checked"/>' +
          '<form:checkbox form:name="Check Box 4" xml:id="control4" form:id="control4" form:label="Late" form:state="checked"/>' +
          '<form:checkbox form:name="Check Box 5" xml:id="control5" form:id="control5" form:label="Open" form:state="checked" form:current-state="unchecked"/>' +
          '<form:radio form:name="Delivery" xml:id="radio1" form:id="radio1" form:label="Express" form:current-selected="true"/>' +
          '<form:radio form:name="Delivery" xml:id="radio2" form:id="radio2" form:label="Standard"/>' +
          '<form:radio form:name="Delivery" xml:id="radio3" form:id="radio3" form:current-selected="true"/>' +
          '<form:radio form:name="Delivery" xml:id="radio4" form:id="radio4" form:label="Pickup" form:selected="true"/>' +
          '<form:radio form:name="Delivery" xml:id="radio5" form:id="radio5" form:label="Courier" form:selected="true" form:current-selected="false"/>' +
          '<form:listbox form:name="List Box 1" xml:id="list1" form:id="list1" form:dropdown="true"><form:option form:label="Draft" form:selected="true"/><form:option form:label="Approved" form:current-selected="true"/></form:listbox>' +
          '<form:listbox form:name="List Box 2" xml:id="list2" form:id="list2"><form:option form:label="Q4" form:selected="true" form:current-selected="true"/><form:option form:label="" form:value="0" form:current-selected="true"/></form:listbox>' +
          '<form:listbox form:name="List Box 3" xml:id="list3" form:id="list3" form:multiple="true"><form:option form:label="Alpha" form:current-selected="true"/><form:option form:label="Beta" form:current-selected="true"/></form:listbox>' +
          '<form:listbox form:name="List Box 4" xml:id="list4" form:id="list4"><form:option form:label="Draft" form:selected="true"/></form:listbox>' +
          '<form:combobox form:name="Combo Box 1" xml:id="combo1" form:id="combo1" form:value="Draft" form:current-value="Published"><form:item form:label="Draft"/><form:item form:label="Published"/></form:combobox>' +
          '<form:combobox form:name="Combo Box 2" xml:id="combo2" form:id="combo2" form:value="Draft"/>' +
          '<form:text form:name="City" xml:id="city" form:id="city" form:current-value="Brussels"/>' +
          '<form:text form:name="Cleared" xml:id="clearedText" form:id="clearedText" form:value="Default"/>' +
          '<form:textarea form:name="Notes" xml:id="notes" form:id="notes" form:value="Default" form:current-value="Line 1&#x0a;Line 2"/>' +
          '<form:textarea form:name="Cleared Notes" xml:id="clearedNotes" form:id="clearedNotes" form:value="Default"/>' +
          '<form:formatted-text form:name="Amount" xml:id="amount" form:id="amount" form:value="0" form:current-value="1234.5"/>' +
          '<form:formatted-text form:name="Cleared Amount" xml:id="clearedAmount" form:id="clearedAmount" form:value="99.99"/>' +
          '<form:date form:name="Due" xml:id="due" form:id="due" form:value="2026-01-01" form:current-value="2026-12-20"/>' +
          '<form:date form:name="Cleared Due" xml:id="clearedDue" form:id="clearedDue" form:value="2026-01-01" form:current-value="0000-00-00"/>' +
          '<form:time form:name="Start" xml:id="startTime" form:id="startTime" form:value="09:00:00" form:current-value="14:30:00"/>' +
          '<form:time form:name="Cleared Start" xml:id="clearedTime" form:id="clearedTime" form:value="09:00:00"/>' +
          '<form:time form:name="Meet" xml:id="meetTime" form:id="meetTime" form:current-value="PT14H30M"/>' +
          '<form:time form:name="Call" xml:id="callTime" form:id="callTime" form:current-value="PT9H5M12S"/>' +
          '<form:time form:name="Midnight" xml:id="midnightTime" form:id="midnightTime" form:current-value="P0D"/>' +
          '<form:time form:name="Check" xml:id="checkTime" form:id="checkTime" form:current-value="PT14H30M5.500000000S"/>' +
          '<form:time form:name="Late" xml:id="lateTime" form:id="lateTime" form:current-value="PT25H"/>' +
          '<form:time form:name="Raw" xml:id="rawTime" form:id="rawTime" form:current-value="PT90M"/>' +
          '<form:number form:name="Count" xml:id="count" form:id="count" form:value="1" form:current-value="42"/>' +
          '<form:number form:name="Cleared Count" xml:id="clearedCount" form:id="clearedCount" form:value="1"/>' +
          '<form:fixed-text form:name="Label" xml:id="fixedLabel" form:id="fixedLabel" form:label="Reference:"/>' +
          '<form:fixed-text form:name="Empty Label" xml:id="emptyLabel" form:id="emptyLabel" form:label="   "/>' +
          "</form:form></office:forms>" +
          '<text:p>Invoice 42</text:p><text:p><draw:control text:anchor-type="as-char" draw:control="control1"/> in full</text:p><text:p>Copy<draw:control text:anchor-type="as-char" draw:control="control2"/>today</text:p><text:p>Signed <draw:control text:anchor-type="as-char" draw:control="control3"/></text:p><text:p><draw:control text:anchor-type="as-char" draw:control="control4"/></text:p><text:p><draw:control text:anchor-type="as-char" draw:control="control5"/></text:p><text:p>A<draw:control text:anchor-type="as-char" draw:control="missing"/>B</text:p>' +
          '<text:p>Delivery: <draw:control text:anchor-type="as-char" draw:control="radio1"/><text:s/>/ <draw:control text:anchor-type="as-char" draw:control="radio2"/><text:s/>/ <draw:control text:anchor-type="as-char" draw:control="radio3"/><text:s/>/<text:s/><draw:control text:anchor-type="as-char" draw:control="radio4"/> / <draw:control text:anchor-type="as-char" draw:control="radio5"/></text:p>' +
          '<text:p>Status:<draw:control text:anchor-type="as-char" draw:control="list1"/>(<draw:control text:anchor-type="as-char" draw:control="list2"/>)</text:p>' +
          '<text:p>Tags: <draw:control text:anchor-type="as-char" draw:control="list3"/>; Cleared:<draw:control text:anchor-type="as-char" draw:control="list4"/>done</text:p>' +
          '<text:p>Release: <draw:control text:anchor-type="as-char" draw:control="combo1"/> / <draw:control text:anchor-type="as-char" draw:control="combo2"/>end</text:p>' +
          '<text:p>Ship to:<draw:control text:anchor-type="as-char" draw:control="city"/> / <draw:control text:anchor-type="as-char" draw:control="clearedText"/>done</text:p>' +
          '<text:p>Notes:<draw:control text:anchor-type="as-char" draw:control="notes"/> / <draw:control text:anchor-type="as-char" draw:control="clearedNotes"/>done</text:p>' +
          '<text:p>Amount:<draw:control text:anchor-type="as-char" draw:control="amount"/> / <draw:control text:anchor-type="as-char" draw:control="clearedAmount"/>done</text:p>' +
          '<text:p>Due:<draw:control text:anchor-type="as-char" draw:control="due"/> / <draw:control text:anchor-type="as-char" draw:control="clearedDue"/>done</text:p>' +
          '<text:p>Start:<draw:control text:anchor-type="as-char" draw:control="startTime"/> / <draw:control text:anchor-type="as-char" draw:control="clearedTime"/>done</text:p>' +
          '<text:p>Times:<draw:control text:anchor-type="as-char" draw:control="meetTime"/> / <draw:control text:anchor-type="as-char" draw:control="callTime"/> / <draw:control text:anchor-type="as-char" draw:control="midnightTime"/> / <draw:control text:anchor-type="as-char" draw:control="checkTime"/> / <draw:control text:anchor-type="as-char" draw:control="lateTime"/> / <draw:control text:anchor-type="as-char" draw:control="rawTime"/></text:p>' +
          '<text:p>Count:<draw:control text:anchor-type="as-char" draw:control="count"/> / <draw:control text:anchor-type="as-char" draw:control="clearedCount"/>done</text:p>' +
          '<text:p><draw:control text:anchor-type="as-char" draw:control="fixedLabel"/>ok<draw:control text:anchor-type="as-char" draw:control="emptyLabel"/>end</text:p>' +
          "</office:text></office:body></office:document-content>",
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".odt"))).toBe(
        "Invoice 42\n☒ Paid in full\nCopy ☐ Sent today\nSigned ☒\n☐ Late\n☐ Open\nAB\nDelivery: ◉ Express / ○ Standard / ◉ / ○ Pickup / ○ Courier\nStatus: Approved ( Q4 )\nTags: Alpha, Beta ; Cleared:done\nRelease: Published / end\nShip to: Brussels / done\nNotes: Line 1 Line 2 / done\nAmount: 1234.5 / done\nDue: 2026-12-20 / done\nStart: 14:30:00 / done\nTimes: 14:30 / 09:05:12 / 00:00 / 14:30:05.5 / PT25H / PT90M\nCount: 42 / done\nReference: okend",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps ODP slide form controls in attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "form.odp");
      // Impress saves a slide's controls in its office:forms; each draw:control is a shape on the slide.
      const control = (id: string, extra = "") =>
        `<draw:control draw:layer="layout" draw:control="${id}"${extra}/>`;
      const { local, central, end } = buildZip({
        "styles.xml":
          '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:master-styles><draw:layer-set><draw:layer draw:name="layout"/><draw:layer draw:name="hidden" draw:display="none"/></draw:layer-set></office:master-styles></office:document-styles>',
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:drawooo="http://openoffice.org/2010/draw" xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:body><office:presentation><draw:page draw:name="page1">' +
          '<office:forms><form:form form:name="Form">' +
          '<form:checkbox xml:id="control1" form:id="control1" form:label="Approved" form:current-state="checked"/>' +
          '<form:checkbox xml:id="control2" form:id="control2" form:label="Draft" form:state="checked"/>' +
          '<form:radio xml:id="control3" form:id="control3" form:label="Go" form:current-selected="true"/>' +
          '<form:radio xml:id="control4" form:id="control4" form:label="Hold" form:selected="true"/>' +
          '<form:text xml:id="control5" form:id="control5" form:current-value="Q4 review"/>' +
          '<form:time xml:id="control6" form:id="control6" form:current-value="PT14H30M"/>' +
          '<form:text xml:id="control7" form:id="control7" form:current-value="Secret"/>' +
          '<form:text xml:id="control8" form:id="control8" form:current-value="Off screen"/>' +
          "</form:form></office:forms>" +
          "<draw:frame><draw:text-box><text:p>Slide Heading</text:p></draw:text-box></draw:frame>" +
          control("control1") +
          control("control2") +
          "<draw:frame><draw:image/><svg:desc>Status chart</svg:desc></draw:frame>" +
          control("control3") +
          control("control4") +
          control("control5") +
          control("control6") +
          '<draw:control draw:layer="hidden" draw:control="control7"/>' +
          control("control8", ' drawooo:display="none"') +
          "</draw:page></office:presentation></office:body></office:document-content>",
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".odp"))).toBe(
        "## Slide 1\nSlide Heading\n☒ Approved\n☐ Draft\nStatus chart\n◉ Go\n○ Hold\nQ4 review\n14:30",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps task list checkboxes in ODT attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "tasks.odt");
      const ns =
        'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
      const bullets = (name: string, ...chars: string[]) =>
        `<text:list-style style:name="${name}">` +
        chars
          .map(
            (char, index) =>
              `<text:list-level-style-bullet text:level="${index + 1}" text:bullet-char="${char}"/>`,
          )
          .join("") +
        "</text:list-style>";
      // LibreOffice saves a Pandoc Word task list with the ☐ or ☒ as the list style's bullet.
      const { local, central, end } = buildZip({
        "styles.xml":
          `<office:document-styles ${ns}><office:styles>` +
          bullets("WWNum1001", "☐", "☐") +
          bullets("WWNum1002", "☒", "☒") +
          bullets("WWNum1003", "•", "☒") +
          bullets("WWNum1004", "☐", "☒") +
          bullets("L1", "☐", "☒") +
          "</office:styles><office:automatic-styles>" +
          bullets("L2", "☒") +
          bullets("WWNum1001", "☒") +
          "</office:automatic-styles></office:document-styles>",
        "content.xml":
          `<office:document-content ${ns}><office:automatic-styles>` +
          bullets("L1", "•") +
          "</office:automatic-styles><office:body><office:text>" +
          '<text:list text:style-name="WWNum1001"><text:list-item><text:p>todo item</text:p><text:p>more detail</text:p></text:list-item></text:list>' +
          '<text:list text:style-name="WWNum1002"><text:list-item><text:p>done item</text:p></text:list-item></text:list>' +
          '<text:list text:style-name="WWNum1003"><text:list-item><text:p>plain bullet</text:p><text:list><text:list-item><text:p>nested done</text:p></text:list-item></text:list></text:list-item></text:list>' +
          '<text:list text:style-name="WWNum1001"><text:list-item text:style-override="WWNum1002"><text:p>overridden done</text:p></text:list-item></text:list>' +
          // List levels restart inside a text box.
          '<text:list text:style-name="WWNum1003"><text:list-item><text:p>box: <draw:frame><draw:text-box><text:list text:style-name="WWNum1004"><text:list-item><text:p>boxed todo</text:p></text:list-item></text:list></draw:text-box></draw:frame></text:p></text:list-item></text:list>' +
          // The body's own L1 replaces every level of the L1 in styles.xml, whose automatic L2 never reaches the body.
          '<text:list text:style-name="L1"><text:list-item><text:p>parent</text:p><text:list><text:list-item><text:p>child</text:p></text:list-item></text:list></text:list-item></text:list>' +
          '<text:list text:style-name="L2"><text:list-item><text:p>unstyled</text:p></text:list-item></text:list>' +
          "</office:text></office:body></office:document-content>",
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const expected =
        "☐ todo item\nmore detail\n☒ done item\nplain bullet\n☒ nested done\n☒ overridden done\nbox: ☐ boxed todo\nparent\nchild\nunstyled";
      expect(yield* Effect.promise(() => extractDocumentText(path, ".odt"))).toBe(expected);
      const sidecar = yield* documents.ensure(path);
      expect(sidecar).toBe(path + "-v25.txt");
      expect(NodeFS.readFileSync(sidecar!, "utf8")).toBe(expected);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves ODT Symbol font characters in attachment text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "symbols.odt");
      // Writer keeps characters it shows in the Symbol font as U+F020 to U+F0FF, in a span whose style names the font.
      const { local, central, end } = buildZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">' +
          // A font-face name can differ from its family, as in "Symbol1"; only the family decides.
          '<office:font-face-decls><style:font-face style:name="Symbol1" svg:font-family="Symbol" style:font-charset="x-symbol"/><style:font-face style:name="Sym Q" svg:font-family="&apos;Symbol&apos;"/><style:font-face style:name="Symbol2" svg:font-family="Arial"/></office:font-face-decls><office:automatic-styles>' +
          '<style:style style:name="T1" style:family="text"><style:text-properties fo:font-family="Symbol" style:font-pitch="variable" style:font-charset="x-symbol"/></style:style>' +
          '<style:style style:name="T2" style:family="text"><style:text-properties style:font-name="Symbol"/></style:style>' +
          '<style:style style:name="T3" style:family="text"><style:text-properties style:font-name="Wingdings"/></style:style>' +
          '<style:style style:name="T4" style:family="text"><style:text-properties style:font-name="Symbol1"/></style:style>' +
          '<style:style style:name="T5" style:family="text"><style:text-properties style:font-name="Sym Q"/></style:style>' +
          '<style:style style:name="T6" style:family="text"><style:text-properties style:font-name="Symbol2"/></style:style>' +
          '</office:automatic-styles><office:body><office:text><text:p text:style-name="Standard">Angle <text:span text:style-name="T1">\uf061</text:span> = 5<text:span text:style-name="T2">\uf0b1</text:span>2 <text:span text:style-name="T2"><text:span text:style-name="T3">\uf061</text:span>\uf0ae</text:span> \uf061<text:span text:style-name="T4">\uf0a3</text:span><text:span text:style-name="T5">\uf0b3</text:span><text:span text:style-name="T6">\uf0b1</text:span> <text:span text:style-name="T2"><text:ruby><text:ruby-base>\uf0ae</text:ruby-base><text:ruby-text text:style-name="T3">\uf061</text:ruby-text></text:ruby></text:span></text:p></office:text></office:body></office:document-content>',
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const stale = path + "-v11.txt";
      NodeFS.writeFileSync(stale, "Angle \uf061 = 5\uf0b12");
      const expected =
        "Angle \u03b1 = 5\u00b12 \uf061\u2192 \uf061\u2264\u2265\uf0b1 \u2192(\uf061)";
      expect(yield* Effect.promise(() => extractDocumentText(path, ".odt"))).toBe(expected);
      const sidecar = yield* documents.ensure(path);
      expect(sidecar).toBe(path + "-v25.txt");
      expect(NodeFS.readFileSync(sidecar!, "utf8")).toBe(expected);
      expect(attachmentStoragePaths(path)).toContain(stale);
      // A font-face declared only in styles.xml still names the family for content.xml.
      const aliased = NodePath.join(config.attachmentsDir, "alias.odt");
      const ns =
        'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"';
      const aliasZip = buildZip({
        "styles.xml": `<office:document-styles ${ns}><office:font-face-decls><style:font-face style:name="Symbol1" svg:font-family="Symbol"/><style:font-face style:name="OpenSymbol" svg:font-family="OpenSymbol"/></office:font-face-decls></office:document-styles>`,
        "content.xml": `<office:document-content ${ns}><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:font-name="Symbol1"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:font-name="OpenSymbol"/></style:style></office:automatic-styles><office:body><office:text><text:p><text:span text:style-name="T1">\uf061</text:span><text:span text:style-name="T2">\uf061</text:span></text:p></office:text></office:body></office:document-content>`,
      });
      NodeFS.writeFileSync(
        aliased,
        Buffer.concat([...aliasZip.local, ...aliasZip.central, aliasZip.end]),
      );
      expect(yield* Effect.promise(() => extractDocumentText(aliased, ".odt"))).toBe(
        "\u03b1\uf061",
      );
      // Impress and Calc save them the same way.
      const styles =
        '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-family="Symbol"/></style:style></office:automatic-styles>';
      const root =
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0">';
      const cell = '<text:p>5<text:span text:style-name="T1">\uf0b1</text:span>2</text:p>';
      for (const [extension, body] of [
        [
          ".ods",
          `<office:spreadsheet><table:table table:name="S"><table:table-row><table:table-cell>${cell}</table:table-cell></table:table-row></table:table></office:spreadsheet>`,
        ],
        [
          ".odp",
          `<office:presentation><draw:page draw:name="P"><draw:frame><draw:text-box>${cell}</draw:text-box></draw:frame></draw:page></office:presentation>`,
        ],
      ] as const) {
        const file = NodePath.join(config.attachmentsDir, `symbols${extension}`);
        const zip = buildZip({
          "content.xml": `${root}${styles}<office:body>${body}</office:body></office:document-content>`,
        });
        NodeFS.writeFileSync(file, Buffer.concat([...zip.local, ...zip.central, zip.end]));
        expect(yield* Effect.promise(() => extractDocumentText(file, extension))).toContain(
          "5\u00b12",
        );
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps ODT Symbol font numbers raised or lowered", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "symbol-scripts.odt");
      const { local, central, end } = buildZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles>' +
          '<style:style style:name="Sup" style:family="text"><style:text-properties fo:font-family="Symbol" style:text-position="super 58%"/></style:style>' +
          '<style:style style:name="Sub" style:family="text"><style:text-properties fo:font-family="Symbol" style:text-position="sub 58%"/></style:style>' +
          '</office:automatic-styles><office:body><office:text><text:p>10<text:span text:style-name="Sup">\uf032</text:span> H<text:span text:style-name="Sub">\uf032</text:span>O x<text:span text:style-name="Sup">\uf02d</text:span></text:p></office:text></office:body></office:document-content>',
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".odt"))).toBe(
        "10\u00b2 H\u2082O x\u207b",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps paragraphs apart around an empty table in an inline ODT text box", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const box = (middle: string) =>
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">' +
        `<office:body><office:text><text:p>Lead <draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Before</text:p>${middle}<text:p>After</text:p></draw:text-box></draw:frame> tail.</text:p></office:text></office:body></office:document-content>`;
      for (const [name, middle] of [
        ["no-table.odt", ""],
        ["empty-table.odt", '<table:table table:name="Empty"><table:table-column/></table:table>'],
      ] as const) {
        const path = NodePath.join(config.attachmentsDir, name);
        const zip = buildZip({ "content.xml": box(middle) });
        NodeFS.writeFileSync(path, Buffer.concat([...zip.local, ...zip.central, zip.end]));
        expect(yield* Effect.promise(() => extractDocumentText(path, ".odt"))).toBe(
          "Lead Before\nAfter tail.",
        );
        const sidecar = yield* documents.ensure(path);
        expect(NodeFS.readFileSync(sidecar!, "utf8")).toBe("Lead Before\nAfter tail.");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps SVG illustration labels separate in extracted EPUB text and replaces stale sidecars",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const path = NodePath.join(config.attachmentsDir, "pier-map.epub");
        const { local, central, end } = buildZip({
          mimetype: "application/epub+zip",
          "META-INF/container.xml":
            '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
          "OEBPS/book.opf":
            '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
            '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">pier-map</dc:identifier><dc:title>Pier map</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>' +
            '<manifest><item id="ch" href="chart.xhtml" media-type="application/xhtml+xml"/><item id="map" href="map.svg" media-type="image/svg+xml"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/></manifest>' +
            '<spine><itemref idref="ch"/><itemref idref="map"/></spine></package>',
          "OEBPS/chart.xhtml":
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:s="http://www.w3.org/2000/svg"><head><title>Routes</title></head><body>' +
            "<p>Price: <s:svg><s:text>$</s:text></s:svg>5</p>" +
            '<div><s:svg viewBox="0 0 200 40"><s:text x="12" y="25">34</s:text><s:text x="72" y="25">12</s:text></s:svg></div>' +
            '<figure><s:svg viewBox="0 0 200 70"><s:svg width="90" height="40"><s:text x="12" y="25">56</s:text><s:text x="72" y="25">78</s:text></s:svg><s:svg style="display:none!important"><s:text>hidden port</s:text></s:svg><s:g><s:text x="120" y="55">90</s:text></s:g></s:svg></figure></body></html>',
          "OEBPS/map.svg":
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 70">' +
            '<text x="12" y="25"><tspan>1</tspan><tspan>2</tspan></text><svg x="36" y="0" width="100" height="70"><text x="12" y="25">34</text><text x="52" y="25">56</text></svg><text x="120" y="55">78</text></svg>',
          "OEBPS/nav.xhtml":
            '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="chart.xhtml">Routes</a></li><li><a href="map.svg">Piers</a></li></ol></nav></body></html>',
        });
        NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
        const expected =
          "## Chapter 1\nPrice: $5\n34\n12\n56\n78\n90\n\n## Chapter 2\n12\n34\n56\n78";
        const extracted = yield* Effect.promise(() => extractDocumentText(path, ".epub"));
        expect(extracted).toBe(expected);
        NodeFS.writeFileSync(path + "-v15.txt", "Price: $5\n3412\n56\n78\n90");
        const documents = yield* DocumentText.DocumentText;
        expect(yield* documents.ensure(path)).toBe(path + "-v27.txt");
        expect(NodeFS.readFileSync(path + "-v27.txt", "utf8")).toBe(expected);
        expect(attachmentStoragePaths(path)).toContain(path + "-v15.txt");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps unrelated files available during extraction", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = NodePath.join(config.attachmentsDir, "blocked.rtf");
      const cached = NodePath.join(config.attachmentsDir, "cached.rtf");
      NodeFS.writeFileSync(path, String.raw`{\rtf1 Available}`);
      NodeFS.writeFileSync(extractedTextPath(cached), "Cached text");
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let reads = 0;
      yield* Effect.gen(function* () {
        const documents = yield* DocumentText.DocumentText;
        const extraction = yield* documents.ensure(path).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const duplicate = yield* documents.ensure(path).pipe(Effect.forkChild);
        expect(yield* documents.ensure(path + ".png")).toBeUndefined();
        expect(yield* documents.ensure(path + ".pdf")).toBeUndefined();
        expect(yield* documents.ensure(cached)).toBe(extractedTextPath(cached));
        expect(NodeFS.readFileSync(extractedTextPath(cached), "utf8")).toBe("Cached text");
        yield* Deferred.succeed(release, undefined);
        const expected = extractedTextPath(path);
        expect(yield* Fiber.join(extraction)).toBe(expected);
        expect(yield* Fiber.join(duplicate)).toBe(expected);
        expect(yield* documents.ensure(path)).toBe(expected);
        expect(reads).toBe(1);
        expect(NodeFS.readFileSync(extractedTextPath(path), "utf8")).toBe("Available");
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) =>
            file === path
              ? Effect.gen(function* () {
                  reads++;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                  return yield* fs.stat(file);
                })
              : fs.stat(file),
        }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("extracts two documents at once and frees a slot when one is interrupted", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const [first, second, third] = ["first", "second", "third"].map((name) =>
        NodePath.join(config.attachmentsDir, `${name}.rtf`),
      );
      NodeFS.writeFileSync(first!, String.raw`{\rtf1 First}`);
      NodeFS.writeFileSync(second!, "invalid document");
      NodeFS.writeFileSync(third!, String.raw`{\rtf1 Third}`);
      const started = yield* Queue.unbounded<string>();
      const releases = new Map<string, Deferred.Deferred<void>>();
      for (const path of [first!, second!, third!])
        releases.set(path, yield* Deferred.make<void>());
      yield* Effect.gen(function* () {
        const documents = yield* DocumentText.DocumentText;
        const leaving = yield* documents.ensure(first!).pipe(Effect.forkChild);
        const staying = yield* documents.ensure(first!).pipe(Effect.forkChild);
        const freed = yield* documents.ensure(second!).pipe(Effect.forkChild);
        expect(new Set([yield* Queue.take(started), yield* Queue.take(started)])).toEqual(
          new Set([first, second]),
        );
        const waiting = yield* documents.ensure(third!).pipe(Effect.forkChild);
        yield* Fiber.interrupt(leaving);
        yield* Fiber.interrupt(freed);
        expect(yield* Queue.take(started)).toBe(third);
        yield* Deferred.succeed(releases.get(first!)!, undefined);
        yield* Deferred.succeed(releases.get(third!)!, undefined);
        expect(yield* Fiber.join(staying)).toBe(extractedTextPath(first!));
        expect(yield* Fiber.join(waiting)).toBe(extractedTextPath(third!));
        expect(yield* Queue.size(started)).toBe(0);
        expect(NodeFS.existsSync(extractedTextPath(second!))).toBe(false);
        expect(
          NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.endsWith(".part")),
        ).toEqual([]);
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          // An async probe can let `staying` join only after `leaving` cancelled the lookup.
          exists: (file) => Effect.sync(() => NodeFS.existsSync(file)),
          stat: (file) =>
            Effect.gen(function* () {
              yield* Queue.offer(started, file);
              yield* Deferred.await(releases.get(file)!);
              return yield* fs.stat(file);
            }),
        }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("limits the child heap", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const probeExecutable = NodePath.join(config.attachmentsDir, "heap-probe.mjs");
      NodeFS.writeFileSync(
        probeExecutable,
        '#!/usr/bin/env node\nimport * as v8 from "node:v8";\nprocess.stdout.write(String(v8.getHeapStatistics().heap_size_limit));\n',
      );
      yield* fs.chmod(probeExecutable, 0o755);
      const path = NodePath.join(config.attachmentsDir, "heap.rtf");
      NodeFS.writeFileSync(path, String.raw`{\rtf1 hello}`);
      const extracted = yield* Effect.gen(function* () {
        return yield* (yield* DocumentText.DocumentText).ensure(path);
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(HostProcess.ExecutablePath, probeExecutable),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          NODE_OPTIONS: "--max-old-space-size=1024",
        }),
      );
      expect(extracted).toBe(extractedTextPath(path));
      const heapLimit = Number(NodeFS.readFileSync(extractedTextPath(path), "utf8"));
      expect(heapLimit).toBeGreaterThan(192 * 1024 * 1024);
      // Newer V8 versions reserve up to 192 MiB for the young generation as well.
      expect(heapLimit).toBeLessThanOrEqual(384 * 1024 * 1024);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("extracts RTF text, codepages, tables, and enforces limits", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;

      const cases = [
        [
          "symbols-and-hidden",
          String.raw`{\rtf1\ansi{\fonttbl hidden}\tab Pages 1\endash 5\emdash\lquote left\rquote\ldblquote right\rdblquote\bullet\tab\u945?{\*\secret hidden}}`,
          "Pages 1–5—‘left’“right”•\tα",
        ],
        [
          "position-tabs",
          String.raw`{\rtf1\ansi{\stylesheet{\*\cs8\v Hidden;}{\*\cs9\v0 Visible;}}A\pmartabql B\pmartabqc C\pmartabqr D\pindtabql E\pindtabqc F\pindtabqr G, H{\sub 2\v\pmartabql\v0 4}O, H{\sub 2\deleted\pmartabql\deleted0 4}O, H{\sub 2\cs8\pmartabql\cs9 4}O}`,
          "A\tB\tC\tD\tE\tF\tG, H₂₄O, H₂₄O, H₂₄O",
        ],
        [
          "tracked-deletion",
          String.raw`{\rtf1\ansi The fee is {\deleted\revauthdel1\revdttmdel1 $500}{\revised\revauth1 $700}.}`,
          "The fee is $700.",
        ],
        [
          "character-style",
          String.raw`{\rtf1\ansi{\stylesheet{\*\cs7\b Emphasis;}{\*\cs8\v Hidden;}{\*\cs9\deleted Deleted;}` +
            String.raw`{\*\cs10\sbasedon8\i Draft;}{\*\cs11\sbasedon10\v0 Published;}}` +
            String.raw`Status: {\b\*\cs7 Ready{\cs10 comment}{\cs9 old}}{\*\cs8 draft{\cs7 note}{\cs11  to}}` +
            String.raw`{\v0\cs10  send}{\deleted0\cs9  now}` +
            String.raw`{\v{\*\cs7 hidden}}{\deleted{\*\cs7 deleted}}{\*\cs missing ID}{\*\csother7 unknown}.}`,
          "Status: Ready to send now.",
        ],
        [
          "codepages",
          String.raw`{\rtf1\ansi\ansicpg1251 \'cf\'f0\'e8\'e2\'e5\'f2 {\ansicpg1252 \'e9} \'cc\'ee\'f1\'ea\'e2\'e0}`,
          "Привет é Москва",
        ],
        [
          "dos-us",
          String.raw`{\rtf1\pc R\'82sum\'82 10\'9b {\ansicpg850 \'9b} \'9b}`,
          "Résumé 10¢ ø ¢",
        ],
        [
          "dos-multilingual",
          String.raw`{\rtf1\pca R\'82sum\'82 10\'9b {\ansicpg437 \'9b} \'9b}`,
          "Résumé 10ø ¢ ø",
        ],
        [
          "tables",
          String.raw`{\rtf1\ansi Stock\par\trowd\cellx2000\cellx4000\pard\intbl Item\cell Qty\cell\row\trowd\cellx2000\cellx4000\pard\intbl Granny\tab Smith\par\pard\intbl apples\cell 3\cell\row\pard Total\tab 3\par}`,
          "Stock\nItem\tQty\t\nGranny Smith apples\t3\t\nTotal\t3",
        ],
        [
          "encoded-cell-breaks",
          String.raw`{\rtf1\ansi\trowd\cellx2000\cellx4000\pard\intbl A\u10?B\cell C\'0dD\cell\row\pard E\u10?F}`,
          "A B\tC D\t\nE\nF",
        ],
        [
          "late-table-reset",
          String.raw`{\rtf1\trowd\cellx2000\pard\intbl A\cell\row E\u10?F\pard\par}`,
          "A\t\nE\nF",
        ],
        [
          "late-table-properties",
          String.raw`{\rtf1\trowd\cellx2000\pard A\'0aB\intbl\par C\u10?D\cell\row E\'0a{\b F}\pard\par}`,
          "A B C D\t\nE\nF",
        ],
        [
          "table-reset-scope",
          String.raw`{\rtf1\pard\intbl A\u10?B{\*\unknown\pard skipped}{\pard}\cell\row {\pard C\u10?D}\par E\u10?F\cell\row}`,
          "A B\t\nC\nD E F",
        ],
        [
          "text-box-before-cell",
          String.raw`{\rtf1\pard Body {\shp{\*\shpinst{\shptxt\pard Box A\line Box B}}}{\intbl C\cell\row}\par}`,
          "Body Box A\nBox BC",
        ],
        [
          "cell-note-and-text-box",
          // LibreOffice and Word start each paragraph of a note or text box with \pard, even in a cell.
          String.raw`{\rtf1\ansi\trowd\cellx2000\cellx4000\pard\intbl Apples{\super \chftn{\*\footnote \chftn\pard\plain {Imported from Spain.}\par \pard\plain {Price set in June.}}}\cell 3\cell\row` +
            String.raw`\trowd\cellx2000\cellx4000\pard\intbl Pears {\shp{\*\shpinst{\sp{\sn shapeType}{\sv 202}}{\shptxt\pard\plain Box one.\par \pard\plain Box two.}}}\cell 5\cell\row` +
            String.raw`\pard After{\footnote\pard\plain Line one.\par\pard\plain Line two.}\par}`,
          "Apples[Note: Imported from Spain. Price set in June.]\t3\t\nPears Box one. Box two.\t5\t\nAfter[Note: Line one.\nLine two.]",
        ],
        [
          "leading-empty-cell",
          String.raw`{\rtf1\ansi\trowd\cellx2000\cellx4000\cellx6000\pard\intbl\cell Q1\cell Q2\cell\row\trowd\cellx2000\cellx4000\cellx6000\pard\intbl Revenue\cell 100\cell 200\cell\row}`,
          "\tQ1\tQ2\t\nRevenue\t100\t200",
        ],
        [
          "nested-table",
          String.raw`{\rtf1\ansi\trowd\cellx4000\cellx8000\pard\intbl\itap2 A\nestcell{\nonesttables A\par}B\nestcell{\nonesttables B\par}{\*\nesttableprops\trowd\cellx2000\cellx4000\nestrow}\cell Outer\cell\row\pard Done\par}`,
          "A B\tOuter\t\nDone",
        ],
        [
          "placeholder-fields",
          String.raw`{\rtf1\ansi Name: {\field{\*\fldinst MACROBUTTON  None fill me}} {\field{\*\fldinst MACROBUTTON  None caf\u233\'e9 \u1048\'3f\u1084\'3f\u1103\'3f \u21517\'3f\u21069\'3f a \{b\} c\\d}} {\v{\field{\*\fldinst MACROBUTTON  None secret}}}{\field{\*\fldinst MACROBUTTON NoMacro [old]}{\fldrslt [shown]}}{\field{\*\fldinst MACROBUTTON NoMacro}{\fldrslt  once}}\par}`,
          "Name: fill me caf\u00e9 \u0418\u043c\u044f \u540d\u524d a {b} c\\d [shown] once",
        ],
        [
          "drop-down-fields",
          String.raw`{\rtf1\ansi Colour {\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2\ffhaslistbox1\ffres1{\*\ffl Red}{\*\ffl Gr\'fcn}}}}}{\fldrslt {}}}, ` +
            String.raw`size {\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2\ffres25\ffdefres1{\*\ffl Small}{\*\ffl Large}}}}}{\fldrslt }}, ` +
            String.raw`cached {\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2\ffres0{\*\ffl Old}{\*\ffl New}}}}}{\fldrslt {\b New}}}, ` +
            String.raw`hidden {\v{\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2\ffres0{\*\ffl secret}}}}}{\fldrslt }}}end\par}`,
          "Colour Grün, size Large, cached New, hidden end",
        ],
        [
          "raised-and-lowered",
          String.raw`{\rtf1\ansi Area 10{\super 6} m, Ca{\super 2+}, Fe{\super 3 +}, m{\super 2 }area, 10{\super  2}, H{\sub 2}O, H{\sub 2 }gas, 1{\super st }floor, x{\super n-1} and 10{\up6 -3}; E = mc\super 2 \nosupersub exactly\par}`,
          "Area 10⁶ m, Ca²⁺, Fe³ ⁺, m² area, 10 ², H₂O, H₂ gas, 1st floor, xn-1 and 10⁻³; E = mc² exactly",
        ],
        [
          "libreoffice-raised-and-lowered",
          "{\\rtf1\\ansi Ca}{\\cs22\\super\r\n2+}{\r\n and H}{\\cs23\\sub\r\n2}{\r\nO, x}{\\cs22\\super\r\nn-1}\r\n\\par }",
          "Ca²⁺ and H₂O, xn-1",
        ],
        [
          "word-unicode-minus",
          // Word splits a raised −3 in two, prefixes East Asian fonts with a long run of controls, and
          // can switch font or weight between the sign and the digit.
          // With \uc0 nothing after \u8722 is fallback text, so a literal µ keeps the run unraised.
          String.raw`{\rtf1\ansi 10}{\super\insrsid1\charrsid1 \u8722\'2d}{\super 3}{, SO}{\sub 4}{\super 2\u8722\'2d}{, 10}{\super\loch\af59\hich\af59\dbch\af11\insrsid2490633\charrsid2490633 \loch\af59\dbch\af11\hich\f59 \u8722\'2d}{\super 6}{, 10}{\super\uc2\u8722\'81\'7c9}{, 10}{\super\uc0\u8722 7}{, x}{\super\u8722\'2dn}{, 10}{\super\uc0\u8722\'b5}{, 10}{\super\uc0\u8722\f0 3}{, 10}{\sub\uc0\u8722\b 3}{, 5 \u8722\'2d 3\par}`,
          "10⁻³, SO₄²⁻, 10⁻⁶, 10⁻⁹, 10⁻⁷, x−n, 10−µ, 10⁻³, 10₋₃, 5 − 3",
        ],
        [
          "libreoffice-symbol-font",
          // LibreOffice writes Symbol-font text as U+F020 to U+F0FF; Wingdings, OpenSymbol and unmapped U+F080 keep theirs.
          String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\froman\fprq2\fcharset0 Times New Roman;}{\f1\froman\fprq2\fcharset2{\*\panose 05050102010706020507}Symbol;}{\f5\fnil\fprq0\fcharset2 Symbol;}{\f6\fnil\fprq2\fcharset2 Wingdings;}{\f7\fnil\fprq2\fcharset2 OpenSymbol;}}` +
            String.raw`{Angle }{\f5\u-3999\'3f}{ = 5}{\f1\u-3919\'b1}{2 \u-3999\'3f}{\f1\u-3968\'3f}{\f6\u-3999\'3f}{\f7\u-3999\'3f}{ 10}{\f5\super\u-4051\'3f\u-4046\'3f}{ H}{\f5\sub\u-4046\'3f}{O}\par }`,
          "Angle \u03b1 = 5\u00b12 \uf061\uf080\uf061\uf061 10⁻² H₂O",
        ],
        [
          "list-bullets",
          String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Times New Roman;}{\f3\fcharset2 Symbol;}{\f10\fnil\fcharset2 Wingdings;}{\f11\fcharset0 Courier New;}{\f12\fcharset2\cpg1252 Symbol;}{\f13\fcharset2\fcharset0 Symbol;}{\f14\fcharset2{\*\fontfile\fcharset0 sym.ttf}Symbol;}{\f15\fcharset204\fcharset2 Symbol;}}` +
            String.raw`{\listtext\pard\plain \rtlch\af3 \ltrch\dbch\af3 \u61623\'3f\tab}one\par` +
            String.raw`{\listtext\pard\plain \u61607\'3f\tab}two\par` +
            String.raw`{\listtext\pard\plain \f10 \u-3929\'3f\tab}three\par` +
            String.raw`{\listtext\pard\plain \f3\loch\af3\hich\f3 \'b7\tab}four\par` +
            String.raw`{\listtext\pard\plain \f10\loch\af10\hich\f10 \'a7\tab}five\par` +
            String.raw`{\pntext\f3\'B7\tab}{\*\pn\pnlvlblt\pnf3\pnindent0{\pntxtb\'B7}}six\par` +
            String.raw`{\pntext\f0 1.\tab}seven\par` +
            String.raw`{\listtext\pard\plain \f11 o\tab}eight\par` +
            String.raw`{\listtext\pard\plain \f12 \'b7\tab}nine\par` +
            String.raw`{\listtext\pard\plain \f13 \'b7\tab}ten\par` +
            String.raw`{\listtext\pard\plain \f14 \'b7\tab}{\listtext\pard\plain\v \f3 \'b7\tab}eleven\par` +
            String.raw`{\listtext\pard\plain \f3 \u-3913\'b7\tab}twelve\par ` +
            String.raw`body \u61623\'3f {\f3 \'b7} {\f15 \'cf\'f0\'e8\'e2\'e5\'f2}}`,
          "\u2022\tone\n\u25aa\ttwo\n\u25aa\tthree\n\u2022\tfour\n\u25aa\tfive\n\u2022\tsix\n1.\tseven\no\teight\n\u00b7\tnine\n\u00b7\tten\n\u2022\televen\n\u2022\ttwelve\nbody \uf0b7 \u00b7 Привет",
        ],
      ] as const;

      for (const [name, source, expected] of cases) {
        const path = NodePath.join(config.attachmentsDir, `${name}.rtf`);
        NodeFS.writeFileSync(path, source);
        // Text cached before raised digits were kept is extracted again.
        if (name === "raised-and-lowered") {
          NodeFS.writeFileSync(path + "-v8.txt", "Area 106 m");
          const stale = path + "-v13.txt";
          NodeFS.writeFileSync(stale, "Fe3 +, m2 area, H2 gas");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        if (name === "position-tabs")
          NodeFS.writeFileSync(path + "-v12.txt", "ABCDEFG, H₂₄O, H₂₄O, H₂₄O");
        if (name === "late-table-reset") {
          const stale = path + "-v19.txt";
          NodeFS.writeFileSync(stale, "A\t\nE F");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        if (name === "nested-table") {
          const stale = path + "-v17.txt";
          NodeFS.writeFileSync(stale, "A A B B \tOuter\t\nDone");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        if (name === "encoded-cell-breaks") {
          const stale = path + "-v16.txt";
          NodeFS.writeFileSync(stale, "A\nB\tC\rD\t\nE\nF");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        if (name === "dos-us") NodeFS.writeFileSync(path + "-v9.txt", "R‚sum‚ 10›");
        if (name === "libreoffice-symbol-font") {
          const stale = path + "-v11.txt";
          NodeFS.writeFileSync(stale, "Angle \uf061 = 5\uf0b12 \uf061\uf061");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        if (name === "list-bullets") {
          const stale = path + "-v15.txt";
          NodeFS.writeFileSync(stale, "\uf0b7\tone\n\u00a7\tfive");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        // Text cached before drop-down choices were kept is extracted again.
        if (name === "drop-down-fields") {
          const stale = path + "-v14.txt";
          NodeFS.writeFileSync(stale, "Colour , size , cached New, hidden end");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        if (name === "character-style") {
          const stale = path + "-v10.txt";
          NodeFS.writeFileSync(stale, "Status: .");
          expect(attachmentStoragePaths(path)).toContain(stale);
        }
        expect(yield* Effect.promise(() => extractDocumentText(path, ".rtf"))).toBe(expected);
        expect(yield* documents.ensure(path)).toBe(extractedTextPath(path));
        expect(NodeFS.readFileSync(extractedTextPath(path), "utf8")).toBe(expected);
      }

      const unsupportedPath = NodePath.join(config.attachmentsDir, "unsupported-codepage.rtf");
      NodeFS.writeFileSync(unsupportedPath, String.raw`{\rtf1\ansi\ansicpg99999 \'82\'a0}`);
      yield* Effect.promise(async () => {
        await expect(extractDocumentText(unsupportedPath, ".rtf")).rejects.toThrow(
          "Unsupported RTF code page",
        );
      });
      expect(yield* documents.ensure(unsupportedPath)).toBeUndefined();
      expect(NodeFS.existsSync(extractedTextPath(unsupportedPath))).toBe(false);

      const deepPath = NodePath.join(config.attachmentsDir, "deep.rtf");
      NodeFS.writeFileSync(
        deepPath,
        String.raw`{\rtf1 Kept\u10?Next` + "{".repeat(128) + "Lost" + "}".repeat(129),
      );
      expect(yield* Effect.promise(() => extractDocumentText(deepPath, ".rtf"))).toBe(
        "Kept\nNext\n\n[Extracted text truncated at document extraction limits.]",
      );

      const truncatedPath = NodePath.join(config.attachmentsDir, "truncated.rtf");
      NodeFS.writeFileSync(
        truncatedPath,
        String.raw`{\rtf1 ` + "x".repeat(999_999) + String.raw`\u-10179?\u-8576? After}`,
      );
      const unicodeTruncated = yield* Effect.promise(() =>
        extractDocumentText(truncatedPath, ".rtf"),
      );
      expect(unicodeTruncated).toContain("[Extracted text truncated");
      expect(unicodeTruncated.isWellFormed()).toBe(true);
      expect(unicodeTruncated.startsWith("x".repeat(999_999))).toBe(true);

      NodeFS.truncateSync(truncatedPath, 17 * 1024 * 1024);
      expect(yield* Effect.promise(() => extractDocumentText(truncatedPath, ".rtf"))).toContain(
        "[Extracted text truncated",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "reads IPython JSON display values instead of the placeholder in cached notebook text",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const documents = yield* DocumentText.DocumentText;
        const path = NodePath.join(config.attachmentsDir, "results.ipynb");
        const plain = "<IPython.core.display.JSON object>";
        const outputs = [
          { "text/plain": plain, "application/json": { results: [1, 2] } },
          { "text/plain": "Better summary", "application/json": { ignored: true } },
          { "application/json": false },
        ].map((data) => ({ output_type: "display_data", data, metadata: {} }));
        NodeFS.writeFileSync(
          path,
          JSON.stringify({ cells: [{ cell_type: "code", source: "display(results)", outputs }] }),
        );
        NodeFS.writeFileSync(path + "-v3.txt", plain);
        expect(yield* documents.ensure(path)).toBe(extractedTextPath(path));
        const extracted = NodeFS.readFileSync(extractedTextPath(path), "utf8");
        expect(extracted).toContain('{"results":[1,2]}\nBetter summary\nfalse');
        expect(extracted).not.toContain(plain);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("reads IPython Markdown and Math values when the placeholder ends in a newline", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "newline-placeholders.ipynb");
      const outputs = [
        {
          "text/plain": "<IPython.core.display.Markdown object>\n",
          "text/markdown": "**Total: 120**",
        },
        { "text/plain": "<IPython.core.display.Math object>\n", "text/latex": "$x=42$" },
      ].map((data) => ({ output_type: "display_data", data, metadata: {} }));
      NodeFS.writeFileSync(
        path,
        JSON.stringify({ cells: [{ cell_type: "code", source: "show()", outputs }] }),
      );
      NodeFS.writeFileSync(path + "-v7.txt", "<IPython.core.display.Markdown object>");
      expect(yield* documents.ensure(path)).toBe(extractedTextPath(path));
      const extracted = NodeFS.readFileSync(extractedTextPath(path), "utf8");
      expect(extracted).toContain("**Total: 120**\n$x=42$");
      expect(extracted).not.toContain("<IPython.core.display");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps notebook text next to terminal controls and refreshes old extracts", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "cursor-shape.ipynb");
      // TERM=xterm-256color tput Ss 2 writes ESC [ 2 SP q.
      const cursorStyle = "\u001b[2 q";
      // UTF-8 curly quotes read as latin-1 hold U+009D and U+009C, an 8-bit OSC and its end.
      const misdecoded = Buffer.from("“blue”\nERROR: 42 failures\n“green”").toString("latin1");
      // The color escape cancels the unfinished CSI before the image, so the label stays whole.
      const canceled = "\u009b1\u001b[32m\u001bPq\n#0\u001b\\FAIL: 42 tests";
      const outputs = [
        // A sixel image is a DCS payload that spans lines.
        {
          output_type: "stream",
          name: "stdout",
          text: ["\u001b[2", " qBuild\u001bPq\n#0\u001b\\ passed\n"],
        },
        // xterm's smacs and rmacs select and restore the character set.
        {
          output_type: "stream",
          name: "stdout",
          text: ["Latency: \u001b(", "042.3\u001b(B ms\n"],
        },
        {
          output_type: "display_data",
          data: { "text/plain": "\u009b2 qReport\u001bPq#0\n#0!10~\u001b\\ ready\n" + canceled },
        },
        {
          output_type: "error",
          ename: "ValueError",
          evalue: "bad value",
          traceback: [cursorStyle + "Check\u001b_Ga=T;\nfoo\u001b\\ input\n", canceled],
        },
        { output_type: "error", ename: "", evalue: "kernel reset", traceback: [] },
        { output_type: "stream", name: "stdout", text: "\u001b[32mExisting green text\u001b[0m" },
      ];
      NodeFS.writeFileSync(
        path,
        JSON.stringify({
          cells: [
            { cell_type: "code", source: "build()", outputs },
            {
              cell_type: "code",
              source: "report()",
              outputs: [{ output_type: "display_data", data: { "text/plain": misdecoded } }],
            },
          ],
        }),
      );
      const previous = path + "-v11.txt";
      const current = extractedTextPath(path);
      NodeFS.writeFileSync(previous, "Build passed\nLatency: .3 ms\nReport ready\n");
      const expected =
        "Output:\nBuild passed\nLatency: 42.3 ms\nReport ready\nFAIL: 42 tests\nValueError: bad value\nCheck input\nFAIL: 42 tests\nkernel reset\nExisting green text";
      expect(yield* Effect.promise(() => extractDocumentText(path, ".ipynb"))).toContain(expected);
      expect(yield* documents.ensure(path)).toBe(current);
      expect(NodeFS.readFileSync(current, "utf8")).toContain(expected);
      expect(NodeFS.readFileSync(current, "utf8")).toContain("ERROR: 42 failures");
      expect(attachmentStoragePaths(path)).toContain(previous);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("extracts Jupyter notebook cells and outputs once within limits", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "survey.ipynb");
      const rawSource = String.raw`\begin{tabular}{lr} North & 120 \\ \end{tabular}`;
      const placeholder = "<IPython.core.display.Markdown object>";
      const notebookWithBom =
        "\uFEFF" +
        JSON.stringify({
          cells: [
            { cell_type: "markdown", source: ["# Survey\n", "Vessel: Larkspur"] },
            {
              cell_type: "code",
              source: ["print(43 * 7)\n"],
              outputs: [
                { output_type: "stream", name: "stdout", text: "\u001b[32m301\u001b[0m\n" },
                {
                  output_type: "stream",
                  name: "stderr",
                  text: [
                    "\r\u001b[32m 10%|#         |\u001b[0m",
                    "\r\u001b[32m100%|##########|\u001b[0m\n",
                  ],
                },
                {
                  output_type: "display_data",
                  data: { "text/markdown": ["| Region | Tonnes |\n", "| North | 120 |"] },
                  metadata: {},
                },
                {
                  output_type: "display_data",
                  data: { "text/plain": [placeholder], "text/markdown": ["**Total: 120**"] },
                  metadata: {},
                },
                {
                  output_type: "display_data",
                  data: { "text/plain": placeholder, "text/markdown": " \0" },
                  metadata: {},
                },
                {
                  output_type: "display_data",
                  data: {
                    "text/plain": ["<IPython.core.display.Math object>"],
                    "text/latex": ["$x=42$"],
                  },
                  metadata: {},
                },
                {
                  output_type: "display_data",
                  data: { "image/png": "iVBORw0KGgo=", "text/html": "<script>chart()</script>" },
                  metadata: {},
                },
                {
                  output_type: "execute_result",
                  execution_count: 2,
                  data: { "text/markdown": "*Markdown summary*", "text/plain": "Plain summary" },
                  metadata: {},
                },
                {
                  output_type: "error",
                  ename: "\u001b[31mZeroDivisionError\u001b[0m",
                  evalue: "\u001b[31mdivision by zero\u001b[0m",
                  traceback: [
                    "\u001b[31m----> 1 1 / 0\u001b[0m",
                    "ZeroDivisionError: division by zero",
                  ],
                },
              ],
            },
            { cell_type: "raw", source: [rawSource] },
          ],
        });
      NodeFS.writeFileSync(path, notebookWithBom);
      NodeFS.writeFileSync(path + ".txt", placeholder);

      const sidecar = extractedTextPath(path);
      expect(yield* documents.ensure(path)).toBe(sidecar);
      const extracted = NodeFS.readFileSync(sidecar, "utf8");
      expect(extracted).toContain("Vessel: Larkspur");
      expect(extracted).toContain("301\n");
      expect(extracted).toContain("100%|##########|\n");
      expect(extracted).not.toContain("10%|#");
      expect(extracted).toContain("| Region | Tonnes |\n| North | 120 |\n");
      expect(extracted).toContain(`**Total: 120**\n${placeholder}\n$x=42$\n`);
      expect(extracted).toContain("Plain summary\nZeroDivisionError: division by zero");
      expect(extracted).not.toContain("*Markdown summary*");
      expect(extracted).not.toContain("iVBORw0KGgo");
      expect(extracted).not.toContain("<script>");
      expect(extracted).not.toContain("\u001b");
      expect(extracted).toContain(`## Cell 3 (raw)\n${rawSource}`);

      const before = NodeFS.statSync(sidecar).mtimeMs;
      // A changed binary would fail parsing if the cached extraction were not reused.
      NodeFS.writeFileSync(path, "invalid notebook");
      const results = yield* Effect.all([documents.ensure(path), documents.ensure(path)], {
        concurrency: "unbounded",
      });
      expect(results).toEqual([sidecar, sidecar]);
      expect(NodeFS.statSync(sidecar).mtimeMs).toBe(before);

      const limitedPath = NodePath.join(config.attachmentsDir, "limited.ipynb");
      NodeFS.writeFileSync(
        limitedPath,
        JSON.stringify({ cells: Array.from({ length: 10_001 }, () => ({ source: "Kept" })) }),
      );
      const limited = yield* Effect.promise(() => extractDocumentText(limitedPath, ".ipynb"));
      expect(limited).toContain("## Cell 10000");
      expect(limited).not.toContain("## Cell 10001");
      expect(limited.match(/\[Extracted text truncated/g)).toHaveLength(1);

      const errorPath = NodePath.join(config.attachmentsDir, "limited-error.ipynb");
      NodeFS.writeFileSync(
        errorPath,
        JSON.stringify({
          cells: [
            {
              cell_type: "code",
              source: "1 / 0",
              outputs: [
                {
                  output_type: "error",
                  ename: "ZeroDivisionError",
                  evalue: "division by zero",
                  traceback: ["\u001b[31m" + "trace".repeat(250_000) + "\u001b[0m", "After limit"],
                },
              ],
            },
          ],
        }),
      );
      const errorLimited = yield* Effect.promise(() => extractDocumentText(errorPath, ".ipynb"));
      expect(errorLimited).toContain("ZeroDivisionError: division by zero\ntrace");
      expect(errorLimited.length).toBeLessThan(1_000_100);
      expect(errorLimited.match(/\[Extracted text truncated/g)).toHaveLength(1);
      expect(errorLimited).not.toContain("After limit");
      expect(errorLimited).not.toContain("\u001b");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves Office Math group characters and refreshes stale extracts", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const mathRun = (value: string) => `<eq:r><eq:t>${value}</eq:t></eq:r>`;
      const group = (base: string, properties = "") =>
        `<eq:groupChr>${properties}<eq:e>${mathRun(base)}</eq:e></eq:groupChr>`;
      const derivative = (base: string) =>
        `<eq:sSup><eq:e>${base}</eq:e><eq:sup>${mathRun("′")}</eq:sup></eq:sSup>`;
      const square = (base: string) =>
        `<eq:sSup><eq:e>${mathRun(base)}</eq:e><eq:sup>${mathRun("2")}</eq:sup></eq:sSup>`;
      // The shape Pandoc emits for an annotated overbrace.
      const annotated = `<eq:limUpp><eq:e>${group("x+y", '<eq:groupChrPr><eq:chr eq:val="⏞"/><eq:pos eq:val="top"/><eq:vertJc eq:val="bot"/></eq:groupChrPr>')}</eq:e><eq:lim>${mathRun("sum")}</eq:lim></eq:limUpp>`;
      const cases = [
        [annotated, "(overbrace(x+y))^sum"],
        [group("a+b"), "underbrace(a+b)"],
        [
          group("A", '<eq:groupChrPr><eq:chr eq:val="→"/><eq:pos eq:val="top"/></eq:groupChrPr>'),
          "above[→](A)",
        ],
        [group("q", "<eq:groupChrPr><eq:chr/></eq:groupChrPr>"), "q"],
        [
          derivative(
            `<eq:f><eq:num>${mathRun("a")}</eq:num><eq:den>${mathRun("b")}</eq:den></eq:f>`,
          ),
          "(a/b)′",
        ],
        [derivative(mathRun("(a)+(b)")), "((a)+(b))′"],
        [derivative(mathRun("(a+b)")), "(a+b)′"],
        [derivative(mathRun("f")), "f′"],
        [square("y"), "y^2"],
        [mathRun("(a+b") + square(")"), "(a+b)^2"],
        [mathRun("|x") + square("|"), "|x|^2"],
        [square("[a+b]"), "[a+b]^2"],
        [square("(a)+(b)"), "((a)+(b))^2"],
        [square("[0,1)"), "([0,1))^2"],
        [square("(x∈[0,1))"), "(x∈[0,1))^2"],
        [derivative(mathRun("[0,1)∪(2,3]")), "([0,1)∪(2,3])′"],
        [derivative(mathRun("{x|x∈[0,1)}")), "{x|x∈[0,1)}′"],
        [
          `<eq:sSub><eq:e><eq:d><eq:dPr><eq:begChr eq:val="["/><eq:endChr eq:val="]"/></eq:dPr><eq:e>${mathRun("a+b")}</eq:e></eq:d></eq:e><eq:sub>${mathRun("i")}</eq:sub></eq:sSub>`,
          "[a+b]_i",
        ],
      ] as const;
      for (const extension of [".docx", ".pptx"] as const) {
        const word = extension === ".docx";
        const para = word ? "w:p" : "a:p";
        const body = cases
          .map(([source]) => `<${para}><eq:oMath>${source}</eq:oMath></${para}>`)
          .join("");
        const path = NodePath.join(config.attachmentsDir, `groups${extension}`);
        const { local, central, end } = buildZip(
          word
            ? {
                "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:eq="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>${body}</w:body></w:document>`,
              }
            : {
                "ppt/presentation.xml":
                  '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
                "ppt/_rels/presentation.xml.rels":
                  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
                "ppt/slides/slide1.xml": `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:eq="http://purl.oclc.org/ooxml/officeDocument/math"><p:cSld><p:spTree><p:sp><p:txBody>${body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
              },
        );
        NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
        const stale = path + (word ? "-v27.txt" : "-v23.txt");
        NodeFS.writeFileSync(stale, "([a+b])^2");
        const expected = (word ? "" : "## Slide 1\n") + cases.map(([, text]) => text).join("\n");
        expect(yield* Effect.promise(() => extractDocumentText(path, extension))).toBe(expected);
        const current = path + (word ? "-v35.txt" : "-v28.txt");
        expect(yield* documents.ensure(path)).toBe(current);
        expect(NodeFS.readFileSync(current, "utf8")).toBe(expected);
        expect(attachmentStoragePaths(path)).toContain(stale);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("extracts office and EPUB archives within size and entry limits", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const picture = (properties: string) =>
        '<w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
        properties +
        '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
        '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr descr="./icon.png"/></pic:nvPicPr></pic:pic>' +
        "</a:graphicData></a:graphic></wp:inline></w:drawing>";
      const mathRun = (value: string) => `<eq:r><eq:t>${value}</eq:t></eq:r>`;
      const apply = (name: string, argument: string, properties = "") =>
        `<eq:func>${properties}<eq:fName>${mathRun(name)}</eq:fName><eq:e>${argument}</eq:e></eq:func>`;
      const fraction = (numerator: string, denominator: string, properties = "") =>
        `<eq:f>${properties}<eq:num>${numerator}</eq:num><eq:den>${denominator}</eq:den></eq:f>`;
      const power = (base: string, exponent: string) =>
        `<eq:sSup><eq:e>${base}</eq:e><eq:sup>${exponent}</eq:sup></eq:sSup>`;
      const prescript = (base: string, lower: string, upper: string) =>
        `<eq:sPre><eq:sPrePr><eq:ctrlPr/></eq:sPrePr><eq:sub>${lower}</eq:sub><eq:sup>${upper}</eq:sup><eq:e>${base}</eq:e></eq:sPre>`;
      const accent = (value: string, mark?: string) =>
        `<eq:acc>${mark === undefined ? "" : `<eq:accPr><eq:chr eq:val="${mark}"/></eq:accPr>`}<eq:e>${mathRun(value)}</eq:e></eq:acc>`;
      const bar = (value: string, position?: string) =>
        `<eq:bar>${position === undefined ? "" : `<eq:barPr><eq:pos eq:val="${position}"/></eq:barPr>`}<eq:e>${mathRun(value)}</eq:e></eq:bar>`;
      const limit = (kind: "Low" | "Upp", base: string, value: string) =>
        `<eq:lim${kind}><eq:e>${mathRun(base)}</eq:e><eq:lim>${mathRun(value)}</eq:lim></eq:lim${kind}>`;
      const padding = `<eq:phant><eq:phantPr><eq:show eq:val="off"/></eq:phantPr><eq:e>${mathRun("−")}</eq:e></eq:phant>`;
      const series = (symbol: string, operand = mathRun("i")) =>
        `<eq:nary><eq:naryPr><eq:chr eq:val="${symbol}"/></eq:naryPr><eq:sub>${mathRun("i=1")}</eq:sub>` +
        `<eq:sup>${mathRun("4")}</eq:sup><eq:e>${operand}</eq:e></eq:nary>`;
      const boxed = `<eq:box><eq:e>${mathRun("i+1")}</eq:e></eq:box>`;
      const half = fraction(mathRun("1"), mathRun("2"));
      const compound = fraction(mathRun("a+b"), mathRun("2c"));
      const matrix = (first: string, second: string) =>
        `<eq:m><eq:mr><eq:e>${first && mathRun(first)}</eq:e><eq:e>${mathRun(second)}</eq:e></eq:mr>` +
        `<eq:mr><eq:e>${mathRun("4")}</eq:e><eq:e>${mathRun("5")}</eq:e></eq:mr></eq:m>`;
      const equations = (...rows: string[]) =>
        `<eq:eqArr><eq:eqArrPr><eq:ctrlPr/></eq:eqArrPr>${rows.map((row) => `<eq:e>${row && mathRun(row)}</eq:e>`).join("")}</eq:eqArr>`;
      const odtSalesTable =
        "<table:table><table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Q1</text:p></table:table-cell><table:table-cell><text:p>Q2</text:p></table:table-cell></table:table-row>" +
        "<table:table-row><table:table-cell><text:p>Revenue</text:p></table:table-cell><table:table-cell><text:p>100</text:p></table:table-cell><table:table-cell><text:p>200</text:p></table:table-cell></table:table-row></table:table>";
      const cases: ReadonlyArray<{
        readonly ext: string;
        readonly parts: Readonly<Record<string, string>>;
        readonly expected: ReadonlyArray<string>;
        readonly absent?: ReadonlyArray<string>;
      }> = [
        {
          ext: "docx",
          parts: {
            "word/numbering.xml":
              '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
              '<w:abstractNum w:abstractNumId="7"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="☐"/></w:lvl></w:abstractNum>' +
              '<w:num w:numId="1"><w:abstractNumId w:val="7"/></w:num>' +
              '<w:num w:numId="2"><w:abstractNumId w:val="7"/><w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="☒"/></w:lvl></w:lvlOverride></w:num>' +
              "</w:numbering>",
            "word/_rels/document.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/></Relationships>',
            "word/footnotes.xml":
              '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:t>Archive draft.</w:t></w:r></w:p><w:p><w:r>' +
              picture('<wp:docPr descr="North pier: 12 m"/>') +
              '</w:r></w:p></w:footnote><w:footnote w:id="2"><w:p><w:r>' +
              picture('<wp:docPr descr="South pier: 8 m"/>') +
              "</w:r></w:p></w:footnote></w:footnotes>",
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wps="urn:wps" xmlns:eq="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>' +
              '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Report &amp; totals</w:t></w:r></w:p>' +
              '<w:p><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Review</w:t></w:r></w:p>' +
              '<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Publish</w:t></w:r></w:p>' +
              '<w:p><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p>' +
              "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p><w:p><w:r><w:t>34</w:t></w:r></w:p></w:tc></w:tr></w:tbl>" +
              "<w:p><w:r><w:t>Fee </w:t></w:r><w:del><w:r><w:delText>$500</w:delText></w:r></w:del><w:ins><w:r><w:t>$700</w:t></w:r></w:ins></w:p>" +
              '<w:p><w:r><w:t xml:space="preserve">Total is </w:t></w:r>' +
              '<w:r><w:object><o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed">' +
              "<o:LockedField>false</o:LockedField></o:OLEObject></w:object></w:r>" +
              "<w:r><w:t>42 EUR.</w:t></w:r></w:p>" +
              "<w:p><w:r><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Callout box</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>" +
              "<w:p><w:r><w:t>Before </w:t><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Q1</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>" +
              "<w:p><w:r><w:t>Open</w:t>" +
              picture('<wp:docPr name="Picture" descr="T3 &amp; Co"/>') +
              picture('<wp:docPr descr="./icon.png"/>') +
              picture('<wp:docPr hidden="1" descr="Hidden"/>') +
              picture(
                '<wp:docPr descr="Decoration"><a:extLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:ext><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></wp:docPr>',
              ) +
              "<w:t>first.</w:t></w:r></w:p>" +
              "<w:p><w:r>" +
              picture(
                '<wp:docPr descr="Divider"><a:extLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:ext><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></wp:docPr>',
              ) +
              picture('<wp:docPr descr="Logo"/>') +
              "</w:r></w:p>" +
              '<w:p><w:pPr><w:pStyle w:val="ImageCaption"/></w:pPr><w:r><w:t>Logo</w:t></w:r></w:p>' +
              "<w:p><w:r>" +
              picture('<wp:docPr descr="Yield 1/2; scale by (a+b)/(2c)"/>') +
              "</w:r></w:p>" +
              `<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r><w:t>Yield </w:t></w:r><eq:oMath>${half}${mathRun("; scale by ")}${compound}</eq:oMath></w:p>` +
              `<w:p><w:r><w:t>Add 2</w:t></w:r><eq:oMath>${half}</eq:oMath><w:r><w:t> cups</w:t></w:r></w:p>` +
              `<w:p><eq:oMath>${fraction(half, mathRun("3"))}${mathRun("; stack ")}${fraction(mathRun("n"), mathRun("k"), '<eq:fPr><eq:type eq:val="noBar"/></eq:fPr>')}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${fraction(mathRun("1"), mathRun("x"))}${mathRun("y vs ")}${fraction(mathRun("1"), mathRun("xy"))}</eq:oMath></w:p>` +
              `<w:p><eq:oMath xmlns:eq="urn:other">${half}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${mathRun("2")}<eq:rad><eq:radPr><eq:degHide/></eq:radPr><eq:deg>${mathRun("3")}</eq:deg><eq:e>${half}</eq:e></eq:rad></eq:oMath></w:p>` +
              `<w:p><eq:oMath>${power(mathRun("10"), mathRun("3"))}${mathRun(" vs 103")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath><eq:sSub><eq:e>${mathRun("y")}</eq:e><eq:sub>${mathRun("t+1")}</eq:sub></eq:sSub>${mathRun("=")}<eq:sSub><eq:e>${mathRun("y")}</eq:e><eq:sub>${mathRun("t")}</eq:sub></eq:sSub>${mathRun("+1")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${prescript(mathRun("C"), mathRun("6"), mathRun("14"))}${mathRun(" vs ")}${prescript(mathRun("C"), mathRun("6"), mathRun("12"))}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${mathRun("x vs ")}${accent("x", "&#x307;")}${mathRun(" vs ")}${accent("x", "&#x308;")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${bar("x", "top")}${mathRun(" vs x vs ")}${bar("y")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath><eq:func><eq:fName>${limit("Low", "lim", "n→∞")}</eq:fName><eq:e>${mathRun("a")}</eq:e></eq:func>${mathRun("=0")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${apply("sin", mathRun("x"), "<eq:funcPr><eq:ctrlPr/></eq:funcPr>")}${mathRun(" vs sinx")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${apply("cos", `<eq:d><eq:e>${mathRun("2x")}</eq:e></eq:d>`)}${mathRun(" vs ")}${apply("tan", mathRun("(θ)"))}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${mathRun("Signs: ")}${padding}${mathRun("42 vs ")}<eq:phant><eq:e>${mathRun("−")}</eq:e></eq:phant>${mathRun("42")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${series("∏", boxed)}${mathRun(" vs ")}${series("∑")}${mathRun("+1")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${matrix("1", "23")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${mathRun("2")}<eq:d><eq:e>${mathRun("3+4")}</eq:e></eq:d>${mathRun(" vs 23+4")}</eq:oMath></w:p>` +
              `<w:p><eq:oMath>${equations("x+y=5", "x−y=1")}</eq:oMath></w:p>` +
              '<w:p><w:r><w:t>log</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>2</w:t></w:r>' +
              '<w:r><w:t>16 = 4; 10</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>-3</w:t></w:r></w:p>' +
              '<w:p><w:r><w:t>Ca</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2+</w:t></w:r><w:r><w:t> and SO</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>4</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2−</w:t></w:r><w:r><w:t> and Fe</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>3 +</w:t></w:r></w:p>' +
              "</w:body></w:document>",
            "word/media/black.bmp": "\0".repeat(64 * 1024),
            "word/embeddings/unused.bin": "\0".repeat(33 * 1024 * 1024),
          },
          expected: [
            "## Report & totals",
            "☒ Review\n☐ Publish",
            "☒ [Note: Archive draft.\nNorth pier: 12 m][Note: South pier: 8 m]",
            "North\t12 34",
            "Fee $700",
            "Total is 42 EUR.",
            "Callout box",
            "Before \nItem\tQ1",
            "Open T3 & Co first.\n\nLogo",
            "Yield 1/2; scale by (a+b)/(2c)\nAdd 2 1/2 cups\n(1/2)/3; stack (n, k)\n1/x y vs 1/xy\n12",
            "2 sqrt(1/2)",
            "10^3 vs 103",
            "y_(t+1)=y_t+1",
            "{}_6^14 C vs {}_6^12 C",
            "x vs x\u0307 vs x\u0308",
            "x\u0305 vs x vs y\u0332",
            "lim_(n→∞) a=0",
            "sin(x) vs sinx",
            "cos(2x) vs tan(θ)",
            "Signs: 42 vs −42",
            "∏_(i=1)^4 (i+1) vs ∑_(i=1)^4 i+1",
            "[[1, 23], [4, 5]]",
            "2(3+4) vs 23+4",
            "x+y=5; x−y=1",
            "log₂16 = 4; 10⁻³",
            "Ca²⁺ and SO₄²⁻ and Fe³ ⁺",
          ],
          absent: [
            "$500",
            "icon.png",
            "Picture",
            "Divider",
            "Logo\n\nLogo",
            "Yield 1/2; scale by (a+b)/(2c)\n\nYield",
            "[Extracted text truncated",
          ],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml":
              '<workbook><sheets><sheet name="Inventory_x000A_West&#x9;9" r:id="a"/><sheet name="Flags" r:id="b"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/><Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
            "xl/sharedStrings.xml":
              "<sst><si><t>Lantern</t></si>" +
              '<si><r><rPr><sz val="10"/></rPr><t xml:space="preserve">Cells (×10</t></r><r><rPr><vertAlign val="superscript"/><sz val="10"/></rPr><t xml:space="preserve">6</t></r><r><rPr><sz val="10"/></rPr><t xml:space="preserve">) vs 106</t></r></si>' +
              '<si><r><t>H</t></r><r><rPr><vertAlign val="subscript"/></rPr><t>2</t></r><r><t>O, 1</t></r><r><rPr><vertAlign val="superscript"/></rPr><t>st</t></r><r><t>, Fe</t></r><r><rPr><vertAlign val="superscript"/></rPr><t>3 +</t></r><r><t>, SO</t></r><r><rPr><vertAlign val="subscript"/></rPr><t>4</t></r><r><rPr><vertAlign val="superscript"/></rPr><t>2 −</t></r></si>' +
              // Excel keeps characters it shows in the Symbol font as U+F020 to U+F0FF, as Word does.
              '<si><r><t>Angle </t></r><r><rPr><rFont val="Symbol"/></rPr><t>\uf061</t></r><r><t> = 5</t></r><r><rPr><rFont val="Symbol"/><vertAlign val="superscript"/></rPr><t>\uf0b1</t></r><r><t>2 \uf061</t></r><r><rPr><rFont val="Wingdings"/></rPr><t>\uf0e0</t></r></si></sst>',
            "xl/styles.xml":
              '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd&#xA;&#x9;hh:mm"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
            "xl/worksheets/a.xml":
              '<worksheet><row><c t="s"><v>0</v></c><c><f>SUM(11,22)</f><v>33</v></c></row>' +
              '<row><c t="s"><v>1</v></c><c t="s"><v>2</v></c></row>' +
              '<row><c t="s"><v>3</v></c><c t="inlineStr"><is><r><rPr><rFont val="Symbol"/></rPr><t>\uf0b3</t></r><r><t> 1</t></r></is></c></row></worksheet>',
            "xl/worksheets/b.xml":
              '<worksheet><row><c r="A1" t="b"><v>1</v></c><c r="B1" t="b"><v>0</v></c></row>' +
              '<row><c s="1"><v>46023.5</v></c><c><v>3</v></c></row>' +
              '<row><c r="A3"><v>41</v></c><c r="c3"><v>73</v></c><c><v>86</v></c></row></worksheet>',
          },
          expected: [
            "## Sheet: Inventory West 9\nLantern\t33\nCells (×10⁶) vs 106\tH₂O, 1st, Fe³ ⁺, SO₄² ⁻\nAngle \u03b1 = 5\u00b12 \uf061\uf0e0\t\u2265 1",
            "## Sheet: Flags",
            "true\tfalse",
            "46023.5 [Excel numFmtId=164; format=yyyy-mm-dd hh:mm; date system 1900]\t3",
            "41\t\t73\t86",
          ],
        },
        {
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
            "ppt/slides/slide1.xml":
              '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:eq="http://purl.oclc.org/ooxml/officeDocument/math"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Title One</a:t></a:r></a:p><a:p><a:r><a:t>Invoice INV-0042</a:t></a:r></a:p>' +
              '<a:p><a:r><a:t>10</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>6</a:t></a:r><a:r><a:t> vs 106 requests</a:t></a:r></a:p>' +
              '<a:p><a:r><a:t>10</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>−</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>3</a:t></a:r><a:r><a:t> vs 10−3</a:t></a:r></a:p>' +
              '<a:p><a:r><a:t>Ca</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>2+</a:t></a:r></a:p>' +
              // Impress saves a charge sign formatted apart from its digits as its own raised run.
              '<a:p><a:r><a:t>Fe</a:t></a:r><a:r><a:rPr baseline="33000"/><a:t>3</a:t></a:r><a:r><a:rPr baseline="33000"/><a:t>+</a:t></a:r></a:p>' +
              '<a:p><a:r><a:t>Na</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>+</a:t></a:r></a:p>' +
              '<a:p><a:r><a:t>m</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>2 </a:t></a:r><a:r><a:t>area</a:t></a:r></a:p>' +
              '<a:p><a:r><a:t>SO</a:t></a:r><a:r><a:rPr baseline="-25000"/><a:t>4</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>2 −</a:t></a:r><a:r><a:t> and Fe</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>3 +</a:t></a:r><a:r><a:t> (1</a:t></a:r><a:r><a:rPr baseline="30000"/><a:t>st </a:t></a:r><a:r><a:t>ion)</a:t></a:r></a:p>' +
              '<a:p><a:r><a:t>10</a:t></a:r><a:r><a:rPr baseline="-25000"/><a:t>2</a:t></a:r><a:r><a:t> vs 102</a:t></a:r></a:p>' +
              `<a:p><a:r><a:t>Scale by </a:t></a:r><eq:oMath>${compound}</eq:oMath></a:p>` +
              `<a:p><eq:oMath>${power(mathRun("2"), half)}${mathRun("x")}</eq:oMath></a:p>` +
              `<a:p><eq:oMath><eq:sSubSup><eq:e>${mathRun("x")}</eq:e><eq:sub>${mathRun("i")}</eq:sub><eq:sup>${mathRun("2")}</eq:sup></eq:sSubSup></eq:oMath></a:p>` +
              `<a:p><eq:oMath><eq:sSubSup><eq:e>${mathRun("x")}</eq:e><eq:sub>${padding}</eq:sub><eq:sup>${mathRun("2")}</eq:sup></eq:sSubSup></eq:oMath></a:p>` +
              `<a:p><eq:oMath>${prescript(mathRun("T+U"), padding, mathRun("2j+1"))}</eq:oMath></a:p>` +
              `<a:p><eq:oMath>${accent("x+y")}${mathRun(" vs ")}${accent("x", "&#x20D7;")}</eq:oMath></a:p>` +
              `<a:p><eq:oMath>${bar("x+y", "top")}${mathRun(" vs x+y")}</eq:oMath></a:p>` +
              `<a:p><eq:oMath>${limit("Low", "max", "x∈S")}${mathRun(" vs ")}${limit("Upp", "y", "2")}</eq:oMath></a:p>` +
              `<a:p><eq:oMath>${apply("exp", mathRun("x") + mathRun("+") + mathRun("y"))}${mathRun(" vs ")}${apply("sin", apply("cos", mathRun("x")))}</eq:oMath></a:p>` +
              `<a:p><eq:oMath><eq:nary><eq:sub>${mathRun("0")}</eq:sub><eq:sup>${mathRun("1")}</eq:sup><eq:e>${mathRun("x")}</eq:e></eq:nary></eq:oMath></a:p>` +
              `<a:p><eq:oMath>${matrix("", "123")}</eq:oMath></a:p>` +
              '<a:p><eq:oMath><eq:d><eq:dPr><eq:begChr eq:val="["/><eq:sepChr eq:val=","/><eq:endChr eq:val=")"/></eq:dPr>' +
              `<eq:e>${mathRun("0")}</eq:e><eq:e>${mathRun("1")}</eq:e></eq:d></eq:oMath></a:p>` +
              `<a:p><eq:oMath>${equations("2x=4", "", "y=3x")}</eq:oMath></a:p>` +
              `<a:p><eq:oMath><eq:rad><eq:deg>${mathRun("3")}</eq:deg><eq:e>${mathRun("125")}</eq:e></eq:rad></eq:oMath></a:p>` +
              `<a:p><eq:oMath>${fraction(mathRun("1"), mathRun("𝑥"))}${mathRun("𝑦 vs ")}${fraction(mathRun("1"), mathRun("𝑥𝑦"))}</eq:oMath></a:p></p:txBody></p:sp>` +
              '<p:pic><p:nvPicPr><p:cNvPr id="3" name="Delivery trend" descr="Weekly deliveries rose from 22 to 31"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic>' +
              '<p:pic><p:nvPicPr><p:cNvPr id="4" name="Hidden chart" descr="Hidden numbers" hidden="1"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic>' +
              '<p:pic><p:nvPicPr><p:cNvPr id="5" name="Separator" descr="Only decoration"><a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic>' +
              '<p:pic><p:nvPicPr><p:cNvPr id="6" name="UnnamedImage.png"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr></p:pic></p:spTree></p:cSld></p:sld>',
            "ppt/slides/_rels/slide1.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="notes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notes1.xml"/></Relationships>',
            "ppt/notesSlides/notes1.xml":
              '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Confirm the due date.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
          },
          expected: [
            "## Slide 1\nTitle One\nInvoice INV-0042\n10⁶ vs 106 requests\n10⁻³ vs 10−3\nCa²⁺\nFe³⁺\nNa⁺\nm² area\nSO₄² ⁻ and Fe³ ⁺ (1st ion)\n10₂ vs 102\nScale by (a+b)/(2c)\n2^(1/2) x\nx_i^2\nx^2\n{}^(2j+1) (T+U)\naccent[◌\u0302](x+y) vs x\u20D7\naccent[◌\u0305](x+y) vs x+y\nmax_(x∈S) vs y^2\nexp(x+y) vs sin(cos(x))\n∫_0^1 x\n[[, 123], [4, 5]]\n[0,1)\n2x=4; y=3x\nroot[3](125)\n1/𝑥 𝑦 vs 1/𝑥𝑦\nWeekly deliveries rose from 22 to 31\nNotes:\nConfirm the due date.",
          ],
          absent: ["Hidden numbers", "Only decoration", "UnnamedImage.png"],
        },
        {
          ext: "odt",
          parts: {
            "content.xml":
              '<office:document-content xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">' +
              '<office:automatic-styles><style:style style:name="Raised" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style>' +
              '<style:style style:name="Shift" style:family="text"><style:text-properties style:text-position="33% 80%"/></style:style>' +
              '<style:style style:name="Lowered" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style>' +
              '<style:style style:name="Drop" style:family="text"><style:text-properties style:text-position="-33% 58%"/></style:style>' +
              '<style:style style:name="Hidden" style:family="text"><style:text-properties text:display="none" style:text-position="super"/></style:style></office:automatic-styles>' +
              "<office:body><office:text>" +
              "<text:tracked-changes><text:changed-region><text:deletion><text:p>$500</text:p></text:deletion></text:changed-region></text:tracked-changes>" +
              '<text:p>Fee <office:annotation><text:p>Reviewer note</text:p></office:annotation>$700<text:note text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>Includes freight.</text:p></text:note-body></text:note></text:p>' +
              '<text:p>10<text:span text:style-name="Raised">3</text:span><text:span text:style-name="Hidden">4</text:span> L vs 103 L and 10<text:span text:style-name="Shift">−12</text:span> L, ' +
              '10<text:span text:style-name="Raised"><text:a>2</text:a></text:span> m and 10<text:span text:style-name="Raised">−</text:span><text:span text:style-name="Raised">6</text:span> m</text:p>' +
              '<text:p>log<text:span text:style-name="Lowered">2</text:span>16 = 4; H<text:span text:style-name="Drop">2</text:span>O; Ca<text:span text:style-name="Raised">2+</text:span>; Fe<text:span text:style-name="Raised">3 +</text:span>; m<text:span text:style-name="Raised">2 </text:span>area; H<text:span text:style-name="Lowered">2 </text:span>gas; 1<text:span text:style-name="Raised">st </text:span>floor</text:p>' +
              `<text:p>Before <draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Sales</text:p>${odtSalesTable}<text:p>Net sales.</text:p></draw:text-box></draw:frame> after.</text:p>` +
              '<text:p>Energy is <draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/><draw:image xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./ObjectReplacements/Object 1" xlink:type="simple"/></draw:frame> here.</text:p>' +
              '<text:p>Let <draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="././Object 2/" xlink:type="simple"/></draw:frame> be real, <draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./Object 2"/></draw:frame> too.</text:p>' +
              '<text:p>Cost<text:note text:note-class="footnote"><text:note-citation>2</text:note-citation><text:note-body><text:p><draw:frame text:anchor-type="as-char"><draw:object xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="./Object 2"/></draw:frame></text:p></text:note-body></text:note></text:p>' +
              "</office:text></office:body></office:document-content>",
            // LibreOffice Writer saves each formula as MathML in its own object folder.
            "Object 1/content.xml":
              '<?xml version="1.0" encoding="UTF-8"?><math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><semantics><mrow><mrow><mi>E</mi><mo stretchy="false">=</mo><mi>m</mi></mrow><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="StarMath 5.0">E = m {c} ^ {2}</annotation></semantics></math>',
            "Object 2/content.xml":
              '<?xml version="1.0" encoding="UTF-8"?><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><msub><mrow><mo stretchy="true">[</mo><mi>x</mi><mo stretchy="true">]</mo></mrow><mi>i</mi></msub></semantics></math>',
          },
          expected: [
            "Fee $700[1: Includes freight.]",
            "10³ L vs 103 L and 10⁻¹² L, 10² m and 10⁻⁶ m\nlog₂16 = 4; H₂O; Ca²⁺; Fe³ ⁺; m² area; H₂ gas; 1st floor",
            "Before Sales\nItem\tQ1\tQ2\nRevenue\t100\t200\nNet sales. after.\nEnergy is E=m c^2 here.\nLet [x]_i be real, [x]_i too.\nCost[2: [x]_i]",
          ],
          absent: ["$500", "Reviewer note", "StarMath", "{c}"],
        },
        {
          ext: "ods",
          parts: {
            "content.xml":
              '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
              '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style>' +
              '<style:style style:name="T2" style:family="text"><style:text-properties text:display="none"/></style:style></office:automatic-styles>' +
              '<table:table table:name="Cargo&#xD;&#xA;East"><table:table-row><table:table-cell><text:p>Violet</text:p></table:table-cell><table:table-cell office:value="19"/>' +
              '<table:table-cell><text:p>10<text:span text:style-name="T1">6</text:span><text:span text:style-name="T2">Draft</text:span> m, m<text:span text:style-name="T1">2 </text:span>area</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="1048575"><table:table-cell/></table:table-row></table:table>' +
              '<table:table table:name="Second"><table:table-row><table:table-cell><text:p>South</text:p></table:table-cell></table:table-row></table:table>' +
              "</office:document>",
          },
          expected: ["## Sheet: Cargo East\nViolet\t19\t10⁶ m, m² area", "## Sheet: Second\nSouth"],
          absent: ["[Extracted text truncated", "Draft"],
        },
        {
          ext: "odp",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:ooo="http://openoffice.org/2010/draw" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0">' +
              '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="33% 58%"/></style:style></office:automatic-styles>' +
              '<office:body><office:presentation><draw:page draw:name="Q4 &amp; Results">' +
              '<draw:custom-shape><text:p><loext:page-name xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0">&lt;slide-name&gt;</loext:page-name> / <text:page-number>&lt;number&gt;</text:page-number></text:p></draw:custom-shape>' +
              '<draw:custom-shape draw:name="Visible"><text:p>Visible slide text</text:p><text:p>10<text:span text:style-name="T1">6</text:span> vs 106 users, 10<text:span text:style-name="T1">−3</text:span> s, m<text:span text:style-name="T1">2 </text:span>area, Fe<text:span text:style-name="T1">3 +</text:span></text:p></draw:custom-shape>' +
              '<draw:custom-shape draw:name="Draft" ooo:display="none"><text:p>Hidden draft</text:p></draw:custom-shape>' +
              // Impress saves an inserted formula as an object frame; its MathML is in its own folder.
              '<draw:frame xmlns:xlink="http://www.w3.org/1999/xlink"><draw:object xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><loext:p xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"/></draw:object><draw:image xlink:href="./ObjectReplacements/Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>' +
              '<presentation:notes><draw:frame presentation:class="notes"><draw:text-box><text:p>Speaker notes</text:p></draw:text-box></draw:frame></presentation:notes>' +
              '</draw:page><draw:page draw:name="page2"><text:p><text:page-name>&lt;slide-name&gt;</text:page-name> / <text:page-name>Cached title</text:page-name></text:p></draw:page></office:presentation></office:body></office:document-content>',
            "Object 1/content.xml":
              '<?xml version="1.0" encoding="UTF-8"?><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mrow><mi>E</mi><mo stretchy="false">=</mo><mi>m</mi></mrow><msup><mi>c</mi><mn>2</mn></msup></mrow><annotation encoding="StarMath 5.0">E = m c^2</annotation></semantics></math>',
          },
          expected: [
            "## Slide 1\nQ4 & Results / 1\nVisible slide text\n10⁶ vs 106 users, 10⁻³ s, m² area, Fe³ ⁺\nE=m c^2\n\nNotes:\nSpeaker notes",
            "## Slide 2\nSlide 2 / Cached title",
          ],
          absent: ["Hidden draft", "StarMath"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml":
              '<container><rootfile full-path="OEBPS/book.opf"/></container>',
            "OEBPS/book.opf":
              '<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>',
            "OEBPS/b.xhtml":
              '<!DOCTYPE html><html><head><title>My Novel</title></head><body><h1>First chapter</h1><p>Map: <img src="map.png" alt="North &amp; south piers"/>.</p><table><tr><th>Heading</th><th>Total</th></tr><tr><td>Value</td><td>731</td></tr></table><p hidden="">Draft note</p><p style="display:none!important">Hidden styled</p><template><p>Template text</p></template>' +
              '<p>Use <math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mfrac><mn>1</mn><mn>2</mn></mfrac><annotation encoding="application/x-tex">\\frac{1}{2}</annotation></semantics></math> cup per batch.</p>' +
              '<p>Add <m:math xmlns:m="http://www.w3.org/1998/Math/MathML"><m:mn>2</m:mn><m:mfrac><m:mrow><m:mn>1</m:mn></m:mrow><m:mrow><m:mi>x</m:mi><m:mo>+</m:mo><m:mn>4</m:mn></m:mrow></m:mfrac><m:mtext>kg</m:mtext></m:math>.</p>' +
              '<p>Choose <math xmlns="http://www.w3.org/1998/Math/MathML"><mo>(</mo><mfrac linethickness="0"><mi>n</mi><mi>k</mi></mfrac><mo>)</mo></math> ways.</p>' +
              '<p xmlns:book="http://www.idpf.org/2007/ops">Stock: 12<a book:type="noteref" href="#note">1</a>; Remaining: 45<a role="doc-noteref" href="#note"><em>2</em></a>; SKU: 12<a href="#note">3</a>; See <a book:type="noteref" href="#note">note A</a>.</p>' +
              '<aside id="note">Restock Monday.</aside>' +
              "<p>10<sup>6</sup> vs 106, 10<sup>−<em>3</em></sup>, log<sub>2</sub>16 = 4, Ca<sup>2+</sup></p>" +
              '<table><tr><th>A = <math xmlns="http://www.w3.org/1998/Math/MathML"><mo>(</mo><mtable>' +
              "<mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr>" +
              "<mtr><mtd/><mtd><mn>3</mn></mtd></mtr></mtable><mo>)</mo></math></th>" +
              '<td><math xmlns="http://www.w3.org/1998/Math/MathML"><mtable>' +
              "<mtr><mtd><mtext>1 2</mtext></mtd><mtd><mtext>1, 2</mtext></mtd></mtr>" +
              "<mtr><mtd><mtext>&quot;1, 2&quot;</mtext></mtd>" +
              "<mtd><mtext>A, </mtext><mtable><mtr><mtd><mtext>1, 2</mtext></mtd>" +
              "<mtd><mn>3</mn></mtd></mtr></mtable></mtd></mtr></mtable></math></td></tr></table>" +
              '<p>Changes: <math xmlns="http://www.w3.org/1998/Math/MathML"><mphantom><mo>−</mo></mphantom><mn>42</mn><mo>,</mo><mo>−</mo><mn>42</mn><mphantom><mn>0</mn></mphantom><mn>7</mn></math>.</p>' +
              '<p>Rows: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
              '<mn>1</mn><mspace width="1.0em"/><mn>23</mn><mo>≠</mo>' +
              '<mn>12</mn><mspace width="thinmathspace"/><mn>3</mn><mo>≠</mo>' +
              '<mn>1</mn><mspace width="1vw"/><mn>.5</mn><mo>≠</mo>' +
              '<mn>1.</mn><mspace width="1em"/><mn>5</mn><mo>≠</mo>' +
              '<mn>1</mn><mspace width="0em"/><mn>2</mn><mspace width="-0.167em"/><mn>3</mn></math>.</p>' +
              '<p>Derivatives: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
              "<msup><mfrac><mi>a</mi><mi>b</mi></mfrac><mo>′</mo></msup><mo>,</mo>" +
              "<msup><mrow><mo>(</mo><mi>a</mi><mo>+</mo><mi>b</mi><mo>)</mo></mrow><mo>′</mo></msup></math>.</p>" +
              '<p>Padded scripts: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
              "<msubsup><mi>x</mi><mphantom><mn>1</mn></mphantom><mn>2</mn></msubsup><mo>+</mo>" +
              "<msubsup><mi>x</mi><mi>i</mi><mphantom><mn>2</mn></mphantom></msubsup><mo>+</mo>" +
              "<msup><mi>f</mi><mrow><mphantom><mn>1</mn></mphantom><mo>′</mo></mrow></msup></math>.</p>" +
              '<p>Capacity: <math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mn>2</mn><mn>10</mn></msup></math> values.</p>' +
              '<p>Scale: <math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mn>2</mn><mfrac><mn>1</mn><mn>2</mn></mfrac></msup><mi>x</mi></math>.</p>' +
              '<p>Slope: <math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mi>f</mi><mo>′</mo></msup><mo>(</mo><mi>x</mi><mo>+</mo><mn>1</mn><msup><mo>)</mo><mn>2</mn></msup></math>.</p>' +
              '<p>Length: <math xmlns="http://www.w3.org/1998/Math/MathML"><mn>2</mn><msqrt><mi>x</mi><mo>+</mo><mn>1</mn></msqrt></math>.</p>' +
              '<p>Side: <math xmlns="http://www.w3.org/1998/Math/MathML"><mroot><mn>125</mn><mn>3</mn></mroot></math>.</p>' +
              '<p>Sequence: <math xmlns="http://www.w3.org/1998/Math/MathML"><msub><mi>a</mi><mrow><mi>i</mi><mo>+</mo><mn>1</mn></mrow></msub><mo>=</mo><msub><mi>a</mi><mi>i</mi></msub><mo>+</mo><mn>1</mn></math>.</p>' +
              '<p>Repeating: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
              '<mn>0.1</mn><mover><mn>23</mn><mo accent="true">¯</mo></mover><mo>≠</mo>' +
              "<mn>0.12</mn><mover><mn>3</mn><mo>¯</mo></mover></math>.</p>" +
              '<p>Series: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
              "<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mn>234</mn></munderover><mi>i</mi>" +
              "<mo>+</mo><munder><mo>∏</mo><mi>k</mi></munder><mover><mi>x</mi><mo>→</mo></mover>" +
              "<mo>+</mo><mover><mo>∫</mo><mo>¯</mo></mover>" +
              '<mo>+</mo><mover accent="false"><mo>∫</mo><mo accent="true">¯</mo></mover>' +
              '<mo>+</mo><mover><mo>∫</mo><mstyle accent="false"><mo>¯</mo></mstyle></mover>' +
              "<mo>+</mo><mover><mo>∫</mo><mo>′</mo></mover>" +
              "<mo>+</mo><munderover><mo>∑</mo><mi>i</mi><mo>′</mo></munderover>" +
              "<mo>+</mo><msup><mstyle><mi>x</mi></mstyle><mn>2</mn></msup>" +
              "<mo>+</mo><munder><mstyle><mo>∫</mo></mstyle><mn>2</mn></munder>" +
              '<mo>+</mo><mover><mo movablelimits="true">∑</mo><mo>¯</mo></mover>' +
              '<mo>+</mo><munderover accent="TRUE"><mo>∫</mo><mn>0</mn><mo accent="false">¯</mo></munderover></math>.</p>' +
              '<p>Functions: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
              '<msub><mrow><mi mathvariant="normal">log</mi><mo>&#8289;</mo></mrow><mn>2</mn></msub><mi>n</mi><mo>+</mo>' +
              '<msup><mrow><mi mathvariant="normal">sin</mi><mo>&#8289;</mo></mrow><mn>2</mn></msup><mi>x</mi></math>.</p>' +
              '<p>Terms: <math xmlns="http://www.w3.org/1998/Math/MathML"><msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup><mo>+</mo><msub><mi>x</mi><msup><mi>i</mi><mn>2</mn></msup></msub></math>.</p>' +
              '<p>Isotope: <math xmlns="http://www.w3.org/1998/Math/MathML"><mmultiscripts><mrow><mi mathvariant="normal">C</mi></mrow><mprescripts/><mn>6</mn><mn>14</mn></mmultiscripts></math>, sum <math xmlns="http://www.w3.org/1998/Math/MathML"><mmultiscripts><mo>∑</mo><mprescripts/><mi>b</mi><mi>a</mi></mmultiscripts></math>, tensor <math xmlns="http://www.w3.org/1998/Math/MathML"><mmultiscripts><mi>R</mi><mi>i</mi><none/><none/><mi>j</mi></mmultiscripts></math>.</p>' +
              '<p>Fenced: <math xmlns="http://www.w3.org/1998/Math/MathML"><mn>2</mn><mfenced><mrow><mn>3</mn><mo>+</mo><mn>4</mn></mrow></mfenced>' +
              '<mo>,</mo><mfenced open="[" close=")" separators=";"><mn>0</mn><mn>1</mn></mfenced><mo>,</mo>' +
              "<msup><mfenced><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></mfenced><mn>2</mn></msup></math> vs 23+4.</p>" +
              // Pandoc writes \left( ... \right) as an mrow between stretchy operators.
              '<p>Stretchy: <math xmlns="http://www.w3.org/1998/Math/MathML">' +
              '<msup><mrow><mo stretchy="true" form="prefix">(</mo><mi>a</mi><mo>+</mo><mi>b</mi><mo stretchy="true" form="postfix">)</mo></mrow><mn>2</mn></msup><mo>,</mo>' +
              '<msub><mrow><mo stretchy="true" form="prefix">[</mo><mi>a</mi><mo>+</mo><mi>b</mi><mo stretchy="true" form="postfix">]</mo></mrow><mi>i</mi></msub><mo>,</mo>' +
              "<msup><mrow><mo>(</mo><mi>a</mi><mo>)</mo><mo>+</mo><mo>(</mo><mi>b</mi><mo>)</mo></mrow><mn>2</mn></msup><mo>,</mo>" +
              "<msup><mrow><mo>[</mo><mn>0</mn><mo>,</mo><mn>1</mn><mo>)</mo></mrow><mn>2</mn></msup><mo>,</mo>" +
              "<msup><mrow><mo>[</mo><mn>0</mn><mo>,</mo><mn>1</mn><mo>)</mo><mo>∪</mo><mo>(</mo><mn>2</mn><mo>,</mo><mn>3</mn><mo>]</mo></mrow><mn>2</mn></msup><mo>,</mo>" +
              "<msup><mrow><mo>{</mo><mi>x</mi><mo>|</mo><mi>x</mi><mo>∈</mo><mo>[</mo><mn>0</mn><mo>,</mo><mn>1</mn><mo>)</mo><mo>}</mo></mrow><mo>′</mo></msup></math>.</p>" +
              "</body></html>",
            "OEBPS/a.xhtml":
              '<html><body><p>Last chapter</p><pre><code>payload = """A\n<span></span>\n\nB"""</code></pre><p>One\n\n\nTwo</p>' +
              '<p><math xmlns="http://www.w3.org/1998/Math/MathML"><mtable><mtr>' +
              "<mtd><mtext>1; 2</mtext></mtd><mtd><mo>[</mo><mi>empty</mi><mo>]</mo>" +
              '<mtext><script xmlns="http://www.w3.org/1999/xhtml">x</script></mtext></mtd></mtr>' +
              "<mtr><mtd><mn>1</mn></mtd><mtd><mn>23</mn></mtd></mtr>" +
              "<mtr><mtd><mn>4</mn></mtd><mtd/></mtr></mtable></math></p></body></html>",
          },
          expected: [
            "## Chapter 1",
            "# First chapter",
            "Map: North & south piers.",
            "Heading\tTotal",
            "Value\t731",
            "Use 1/2 cup per batch.",
            "Add 2 1/(x+4) kg.",
            "Choose (n, k) ways.",
            "Stock: 12[1]; Remaining: 45[2]; SKU: 123; See note A.",
            "Restock Monday.",
            "10⁶ vs 106, 10⁻³, log₂16 = 4, Ca²⁺",
            'A = (1, 2; [empty], 3)\t1 2, "1, 2"; """1, 2""", "A, (""1, 2"", 3)"',
            "Changes: 42,−42 7.",
            "Rows: 1 23≠12 3≠1 .5≠1. 5≠123.",
            "Derivatives: (a/b)′,(a+b)′.",
            "Padded scripts: x^2+x_i+f′.",
            "Capacity: 2^10 values.",
            "Scale: 2^(1/2) x.",
            "Slope: f′(x+1)^2.",
            "Length: 2 sqrt(x+1).",
            "Side: root[3](125).",
            "Sequence: a_(i+1)=a_i+1.",
            "Repeating: 0.1 overline(23)≠0.12 overline(3).",
            "Series: ∑_(i=1)^234 i+∏_k x→+∫¯+∫^¯+∫^(¯)+∫′+∑_i′+(x)^2+∫2+∑^¯+∫¯_0.",
            "Functions: log\u2061_2 n+sin\u2061^2 x.",
            "Terms: x_i^2+x_(i^2).",
            "Isotope: {}_6^14 C, sum {}_b^a ∑, tensor R_i^j.",
            "Fenced: 2(3+4),[0;1),(x+1)^2 vs 23+4.",
            "Stretchy: (a+b)^2,[a+b]_i,((a)+(b))^2,([0,1))^2,([0,1)∪(2,3])^2,{x|x∈[0,1)}′.",
            "## Chapter 2",
            'Last chapter\npayload = """A\n\n\nB"""\nOne\n\nTwo',
            '"1; 2"\t"[empty]"; 1\t23; 4\t[empty]',
          ],
          absent: ["My Novel", "Draft note", "Hidden styled", "Template text", "\\frac{1}{2}"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>${"A".repeat(1_000_000)}</w:t></w:r></w:p></w:body></w:document>`,
          },
          expected: ["A".repeat(32), "[Extracted text truncated at document extraction limits.]"],
        },
      ];

      const verifiedViaWorker = new Set<string>();
      for (const [caseIndex, item] of cases.entries()) {
        const { local, central, end } = buildZip(item.parts);
        const path = NodePath.join(config.attachmentsDir, `structure-${caseIndex}.${item.ext}`);
        NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
        const extracted = yield* Effect.promise(() => extractDocumentText(path, `.${item.ext}`));
        let previous = -1;
        for (const expected of item.expected) {
          const index = extracted.indexOf(expected);
          expect(index, `${item.ext}: ${expected} in ${extracted.slice(0, 500)}`).toBeGreaterThan(
            previous,
          );
          previous = index;
        }
        for (const absent of item.absent ?? []) expect(extracted).not.toContain(absent);
        expect(extracted.length).toBeLessThan(1_000_100);
        expect(extracted.match(/\[Extracted text truncated/g)?.length ?? 0).toBeLessThanOrEqual(1);

        if (!verifiedViaWorker.has(item.ext)) {
          verifiedViaWorker.add(item.ext);
          if (item.ext === "docx") {
            NodeFS.writeFileSync(path + "-v31.txt", "Total is false42 EUR.");
            NodeFS.writeFileSync(path + "-v25.txt", "a/b′");
            NodeFS.writeFileSync(path + "-v27.txt", "([a+b])^2");
            NodeFS.writeFileSync(path + ".txt", "Openfirst.");
            NodeFS.writeFileSync(path + "-v2.txt", "Yield 12");
            NodeFS.writeFileSync(path + "-v3.txt", "23 1/2");
            NodeFS.writeFileSync(path + "-v4.txt", "103 vs 103");
            NodeFS.writeFileSync(path + "-v5.txt", "log216 = 4; 10-3");
            NodeFS.writeFileSync(path + "-v6.txt", "Before ItemQ1");
            NodeFS.writeFileSync(path + "-v7.txt", "yt+1=yt+1");
            NodeFS.writeFileSync(path + "-v8.txt", "12345");
            NodeFS.writeFileSync(path + "-v9.txt", "23+4 vs 23+4");
            NodeFS.writeFileSync(path + "-v10.txt", "i=14i vs i=14i");
            NodeFS.writeFileSync(path + "-v11.txt", "Signs: −42 vs −42");
            NodeFS.writeFileSync(path + "-v12.txt", "Signs: −42 vs −42");
            NodeFS.writeFileSync(path + "-v13.txt", "x vs x vs x");
            NodeFS.writeFileSync(path + "-v14.txt", "Ca2+ and SO₄2−");
            NodeFS.writeFileSync(path + "-v15.txt", "x+y=5x−y=1");
            NodeFS.writeFileSync(path + "-v16.txt", "limn→∞a=0");
            NodeFS.writeFileSync(path + "-v17.txt", "614C vs 612C");
            NodeFS.writeFileSync(path + "-v18.txt", "x vs x vs y");
            NodeFS.writeFileSync(path + "-v19.txt", "sinx vs sinx");
            NodeFS.writeFileSync(path + "-v21.txt", "H2O vs H₂O");
            NodeFS.writeFileSync(path + "-v23.txt", "Review\nPublish");
            NodeFS.writeFileSync(path + "-v24.txt", "The note lost its chart.");
          }
          if (item.ext === "odt") {
            NodeFS.writeFileSync(path + "-v9.txt", "a/b′");
            NodeFS.writeFileSync(path + "-v10.txt", "Let ([x])_i be real");
            NodeFS.writeFileSync(path + "-v12.txt", "Paid");
            NodeFS.writeFileSync(path + ".txt", "103 L vs 103 L");
            NodeFS.writeFileSync(path + "-v2.txt", "Revenue100200");
            NodeFS.writeFileSync(path + "-v3.txt", "log216 = 4; H2O");
            NodeFS.writeFileSync(path + "-v4.txt", "log₂16 = 4; H₂O; Ca2+");
            NodeFS.writeFileSync(path + "-v5.txt", "Report\n\nchart.png");
            NodeFS.writeFileSync(path + "-v6.txt", "Energy is  here.");
            NodeFS.writeFileSync(path + "-v7.txt", "Integral: ∫^¯.");
            NodeFS.writeFileSync(path + "-v8.txt", "Rows: 123≠123≠1.5≠1.5≠123.");
            NodeFS.writeFileSync(path + "-v13.txt", "Fe3 +; m2 area; H2 gas");
            NodeFS.writeFileSync(path + "-v15.txt", "Status:");
            NodeFS.writeFileSync(path + "-v16.txt", "Ship to:");
            NodeFS.writeFileSync(path + "-v17.txt", "Delivery:");
            NodeFS.writeFileSync(path + "-v18.txt", "Notes:");
            NodeFS.writeFileSync(path + "-v19.txt", "☒ Late");
            NodeFS.writeFileSync(path + "-v20.txt", "Start: / done");
            NodeFS.writeFileSync(path + "-v21.txt", "Meet: PT14H30M");
          }
          if (item.ext === "odp") {
            NodeFS.writeFileSync(path + "-v5.txt", "a/b′");
            NodeFS.writeFileSync(path + "-v6.txt", "((a+b))^2");
            NodeFS.writeFileSync(path + ".txt", "<slide-name> / 1");
            NodeFS.writeFileSync(path + "-v2.txt", "106 vs 106 users");
            NodeFS.writeFileSync(path + "-v3.txt", "Slide text\n\nphoto.png");
            NodeFS.writeFileSync(path + "-v4.txt", "Visible slide text\n10⁶ vs 106 users");
            NodeFS.writeFileSync(path + "-v9.txt", "m2 area, Fe3 +");
          }
          if (item.ext === "xlsx" || item.ext === "ods")
            NodeFS.writeFileSync(path + ".txt", "Stale text");
          if (item.ext === "xlsx") {
            NodeFS.writeFileSync(path + "-v7.txt", "41\t73\t86");
            NodeFS.writeFileSync(path + "-v2.txt", "## Sheet: Inventory\nWest\t9");
            NodeFS.writeFileSync(path + "-v3.txt", "Cells (×106) vs 106\tH2O, 1st");
            NodeFS.writeFileSync(path + "-v5.txt", "Angle \uf061 = 5\uf0b12");
            NodeFS.writeFileSync(path + "-v6.txt", "H₂O, 1st, Fe3 +, SO₄2 −");
          }
          if (item.ext === "ods") {
            NodeFS.writeFileSync(path + "-v2.txt", "106 mDraft");
            NodeFS.writeFileSync(path + "-v3.txt", "Sheet text\n\nchart.png");
            NodeFS.writeFileSync(path + "-v6.txt", "10⁶ m, m2 area");
          }
          if (item.ext === "pptx") {
            NodeFS.writeFileSync(path + "-v22.txt", "a/b′");
            NodeFS.writeFileSync(path + "-v23.txt", "([a+b])^2");
            NodeFS.writeFileSync(path + ".txt", "106 vs 106 requests");
            NodeFS.writeFileSync(path + "-v2.txt", "10−3 vs 10−3");
            NodeFS.writeFileSync(path + "-v3.txt", "3125");
            NodeFS.writeFileSync(path + "-v4.txt", "Slide without a picture description.");
            NodeFS.writeFileSync(path + "-v5.txt", "2 1/2 x");
            NodeFS.writeFileSync(path + "-v6.txt", "102 vs 102");
            NodeFS.writeFileSync(path + "-v7.txt", "xi2");
            NodeFS.writeFileSync(path + "-v8.txt", "12345");
            NodeFS.writeFileSync(path + "-v9.txt", "01");
            NodeFS.writeFileSync(path + "-v10.txt", "01x");
            NodeFS.writeFileSync(path + "-v11.txt", "x_(−)^2");
            NodeFS.writeFileSync(path + "-v12.txt", "x+y vs x");
            NodeFS.writeFileSync(path + "-v13.txt", "Ca2+");
            NodeFS.writeFileSync(path + "-v14.txt", "2x=4y=3x");
            NodeFS.writeFileSync(path + "-v15.txt", "maxx∈S vs y2");
            NodeFS.writeFileSync(path + "-v16.txt", "2j+1T+U");
            NodeFS.writeFileSync(path + "-v17.txt", "x+y vs x+y");
            NodeFS.writeFileSync(path + "-v18.txt", "expx+y vs sincosx");
            NodeFS.writeFileSync(path + "-v26.txt", "SO₄2 − and Fe3 +");
          }
          if (item.ext === "epub") {
            NodeFS.writeFileSync(path + "-v19.txt", "a/b′");
            NodeFS.writeFileSync(path + ".txt", 'payload = """A\n\nB"""');
            NodeFS.writeFileSync(path + "-v2.txt", "Use 12 cup per batch.");
            NodeFS.writeFileSync(path + "-v3.txt", "Capacity: 210 values.");
            NodeFS.writeFileSync(path + "-v4.txt", "Side: 1253.");
            NodeFS.writeFileSync(path + "-v5.txt", "Sequence: ai+1=ai+1.");
            NodeFS.writeFileSync(path + "-v6.txt", "106 vs 106, 10−3, log216 = 4, Ca2+");
            NodeFS.writeFileSync(path + "-v7.txt", "A = (1235)");
            NodeFS.writeFileSync(path + "-v8.txt", "1 2, 1, 2");
            NodeFS.writeFileSync(path + "-v9.txt", "Changes: −42,−4207.");
            NodeFS.writeFileSync(path + "-v11.txt", "Series: ∑i=1234i+∏kx→.");
            NodeFS.writeFileSync(path + "-v12.txt", "Functions: (log\u2061)_2 n+(sin\u2061)^2 x.");
            NodeFS.writeFileSync(path + "-v13.txt", "Stock: 121; Remaining: 452.");
            NodeFS.writeFileSync(path + "-v14.txt", "Isotope: 6 14 C.");
            NodeFS.writeFileSync(path + "-v16.txt", "Series: ∑_(i=1)^234 i+∏_k x→+∫^¯+∫¯+∫0¯.");
            NodeFS.writeFileSync(path + "-v17.txt", "Rows: 123≠123≠1.5≠1.5≠123.");
            NodeFS.writeFileSync(path + "-v18.txt", "Series: ∑_(i=1)^234 i+∏_k x→+∫^¯+∫¯+∫0¯+.");
            NodeFS.writeFileSync(path + "-v20.txt", "Fenced: 23+4,01,(x+1)^2 vs 23+4.");
            NodeFS.writeFileSync(path + "-v21.txt", "Stretchy: ((a+b))^2,([a+b])_i.");
            NodeFS.writeFileSync(path + "-v26.txt", "Repeating: 0.123¯≠0.123¯.");
          }
          const sidecar =
            item.ext === "odt"
              ? path + "-v25.txt"
              : item.ext === "odp"
                ? path + "-v13.txt"
                : item.ext === "ods"
                  ? path + "-v8.txt"
                  : item.ext === "xlsx"
                    ? path + "-v8.txt"
                    : item.ext === "docx"
                      ? path + "-v35.txt"
                      : item.ext === "pptx"
                        ? path + "-v28.txt"
                        : item.ext === "epub"
                          ? path + "-v27.txt"
                          : extractedTextPath(path);
          expect(yield* documents.ensure(path)).toBe(sidecar);
          expect(NodeFS.readFileSync(sidecar, "utf8")).toBe(extracted);
          if (item.ext === "odt") expect(attachmentStoragePaths(path)).toContain(path + "-v19.txt");
          if (item.ext === "odp") expect(attachmentStoragePaths(path)).toContain(path + "-v10.txt");
          if (item.ext === "ods") expect(attachmentStoragePaths(path)).toContain(path + "-v6.txt");
          if (item.ext === "xlsx") expect(attachmentStoragePaths(path)).toContain(path + "-v7.txt");
          if (item.ext === "docx")
            expect(attachmentStoragePaths(path)).toContain(path + "-v33.txt");
          if (item.ext === "pptx")
            expect(attachmentStoragePaths(path)).toContain(path + "-v26.txt");
        }

        if (caseIndex === 0) {
          // Exceeding ZIP entry count or uncompressed size limits truncates cleanly.
          end.writeUInt16LE(2049, 8);
          end.writeUInt16LE(2049, 10);
          NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
          expect(yield* Effect.promise(() => extractDocumentText(path, ".docx"))).toContain(
            "[Extracted text truncated",
          );
          end.writeUInt16LE(central.length / 2, 8);
          end.writeUInt16LE(central.length / 2, 10);
          central[0]!.writeUInt16LE(8, 10);
          central[0]!.writeUInt32LE(33 * 1024 * 1024, 24);
          NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
          expect(yield* Effect.promise(() => extractDocumentText(path, ".docx"))).toContain(
            "[Extracted text truncated",
          );
        }
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("extracts a Word document whose caption after a figure holds a text box table", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const { local, central, end } = buildZip({
        "word/document.xml":
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wps="urn:wps"><w:body>' +
          '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
          '<wp:docPr descr="Sales chart"/>' +
          '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
          '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr descr="./icon.png"/></pic:nvPicPr></pic:pic>' +
          "</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>" +
          '<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r><w:t>Sales chart</w:t></w:r>' +
          "<w:r><w:drawing><wps:wsp><wps:txbx><w:txbxContent>" +
          "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Q1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>" +
          "</w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>" +
          "<w:p><w:r><w:t>Body text after figure.</w:t></w:r></w:p>" +
          "</w:body></w:document>",
      });
      const path = NodePath.join(config.attachmentsDir, "caption-text-box.docx");
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const extracted = yield* Effect.promise(() => extractDocumentText(path, ".docx"));
      expect(extracted).toContain("Body text after figure.");
      expect(extracted).toContain("Item\tQ1");
      expect(extracted).not.toContain("[Skipped document part:");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps numbers raised or lowered by a Word character style", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const w =
        'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:x="urn:foreign"';
      const run = (style: string, value: string, direct = "") =>
        `<w:r><w:rPr><w:rStyle w:val="${style}"/>${direct}</w:rPr><w:t>${value}</w:t></w:r>`;
      const plain = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;
      // LibreOffice saves its Subscript and Superscript character styles to Word this way.
      const { local, central, end } = buildZip({
        "word/styles.xml":
          `<w:styles ${w}>` +
          '<w:style w:type="character" w:styleId="Superscript"><w:name w:val="Superscript"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="IonCharge"><w:name w:val="IonCharge"/><w:basedOn w:val="Superscript" x:val="Emphasis"/><w:rPr><w:b/><x:vertAlign x:val="baseline"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="DeepCharge"><w:name w:val="DeepCharge"/><w:basedOn w:val="IonCharge"/><w:rPr><w:i/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="Subscript"><w:name w:val="Subscript"/><w:rPr><w:vertAlign w:val="subscript"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="SubOverSuper"><w:name w:val="SubOverSuper"/><w:basedOn w:val="Superscript"/><w:rPr><w:vertAlign w:val="subscript"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="ResetPlain"><w:name w:val="ResetPlain"/><w:basedOn w:val="Superscript"/><w:rPr><w:vertAlign w:val="baseline"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="CycleA"><w:name w:val="CycleA"/><w:basedOn w:val="CycleB"/></w:style>' +
          '<w:style w:type="character" w:styleId="CycleB"><w:name w:val="CycleB"/><w:basedOn w:val="CycleA"/></w:style>' +
          // A style without an ID cannot be referenced, so it raises nothing.
          '<w:style w:type="character"><w:name w:val="Raised"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="Emphasis"><w:name w:val="Emphasis"/><w:rPr><w:i/></w:rPr></w:style>' +
          "</w:styles>",
        "word/document.xml":
          `<w:document ${w} mc:Ignorable="x"><w:body><w:p>` +
          `${plain("H")}${run("Subscript", "2")}${plain("O and x")}${run("Superscript", "2")}` +
          // A direct value wins over the style, and is not raised twice.
          `${plain(", 10")}${run("Superscript", "4", '<w:vertAlign w:val="baseline"/>')}` +
          `${plain(" and 10")}${run("Subscript", "5", '<w:vertAlign w:val="superscript"/>')}` +
          // Letters and styles that do not raise stay as written.
          `${plain(" and ")}${run("Superscript", "th")}${plain(" ")}${run("Emphasis", "6")}${plain(" and ")}${plain("123")}${plain(" and Na")}${run("Superscript", "1 +")}` +
          // Derived character styles follow basedOn chains until a style overrides or resets vertAlign.
          `${plain(", Ca")}${run("IonCharge", "2+")}${plain(", Fe")}${run("DeepCharge", "3+")}${plain(", O")}${run("SubOverSuper", "2")}` +
          `${plain(", plain ")}${run("ResetPlain", "7")}${plain(" ")}${run("CycleA", "9")}` +
          `${plain(" ")}<w:r><w:rPr><w:rStyle w:val="ResetPlain" x:val="IonCharge"/></w:rPr><w:t>3</w:t></w:r></w:p>` +
          // Runs in a text box sit inside the drawing run that holds the box.
          '<w:p><w:r><w:drawing><wps:wsp xmlns:wps="urn:wps"><wps:txbx><w:txbxContent>' +
          `<w:p>${plain("CO")}${run("Subscript", "2")}</w:p>` +
          "</w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p>" +
          "</w:body></w:document>",
      });
      const path = NodePath.join(config.attachmentsDir, "character-style-scripts.docx");
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const extracted = yield* Effect.promise(() => extractDocumentText(path, ".docx"));
      expect(extracted).toBe(
        "H₂O and x², 104 and 10⁵ and th 6 and 123 and Na¹ ⁺, Ca²⁺, Fe³⁺, O₂, plain 7 9 3\nCO₂",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("omits picture file names saved as descriptions from ODP text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      // LibreOffice saves a PowerPoint picture's descr, often just its file name, as svg:desc.
      const frame = (description: string) =>
        '<draw:frame draw:name="Picture 2"><draw:image xlink:href="Pictures/1.png"><text:p/></draw:image>' +
        `<svg:desc>${description}</svg:desc></draw:frame>`;
      const { local, central, end } = buildZip({
        "content.xml":
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink">' +
          '<office:body><office:presentation><draw:page draw:name="page1">' +
          "<draw:frame><draw:text-box><text:p>Quarterly results</text:p></draw:text-box></draw:frame>" +
          frame("photo.png") +
          frame("Weekly deliveries rose from 22 to 31") +
          frame("File: Proposed budget for next year") +
          frame("/orders returns the current customer’s orders") +
          frame("See the revised wiring diagram in diagrams/flow.png") +
          "</draw:page></office:presentation></office:body></office:document-content>",
      });
      const path = NodePath.join(config.attachmentsDir, "picture-file-name.odp");
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      const extracted = yield* Effect.promise(() => extractDocumentText(path, ".odp"));
      expect(extracted).toContain("Quarterly results");
      expect(extracted).toContain("Weekly deliveries rose from 22 to 31");
      expect(extracted).toContain("File: Proposed budget for next year");
      expect(extracted).toContain("/orders returns the current customer’s orders");
      expect(extracted).toContain("See the revised wiring diagram in diagrams/flow.png");
      expect(extracted).not.toContain("photo.png");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps task list checkboxes in EPUB text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "tasks.epub");
      // Pandoc writes a Markdown task list as checkbox inputs, which the book shows ticked or not.
      const { local, central, end } = buildZip({
        mimetype: "application/epub+zip",
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        "EPUB/content.opf":
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
          '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">tasks</dc:identifier><dc:title>Tasks</dc:title><dc:language>en</dc:language></metadata>' +
          '<manifest><item id="ch" href="text/ch001.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="ch"/></spine></package>',
        "EPUB/text/ch001.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Tasks</title></head><body>' +
          '<ul class="task-list"><li><label><input type="checkbox" />Book the venue</label></li>' +
          '<li><label><input type="checkbox" checked="" />Send invites</label></li></ul>' +
          '<p>Agree <input type="text" value="x" /> and <input type="radio" /><input type="checkbox" style="visibility: hidden" /> stay as before.</p></body></html>',
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".epub"))).toBe(
        "## Chapter 1\n☐ Book the venue\n☒ Send invites\nAgree  and  stay as before.",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads EPUB chapters whose manifest hrefs and IDs have surrounding spaces", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "padded.epub");
      const { local, central, end } = buildZip({
        mimetype: "application/epub+zip",
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path=" EPUB/content.opf " media-type="application/oebps-package+xml"/></rootfiles></container>',
        "EPUB/content.opf":
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
          '<manifest><item id=" ch " href=" text/ch001.xhtml#start " media-type="application/xhtml+xml"/>' +
          '<item id=" map " href="map.bin" media-type="application/octet-stream" fallback="missing "/>' +
          '<item id="missing" href="missing.xhtml" media-type="application/xhtml+xml" fallback="ch "/></manifest>' +
          '<spine><itemref idref="ch"/><itemref idref="map "/></spine></package>',
        "EPUB/text/ch001.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Harbor opens at dawn.</p></body></html>',
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".epub"))).toBe(
        "## Chapter 1\nHarbor opens at dawn.\n\n## Chapter 2\nHarbor opens at dawn.",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads an EPUB package whose ZIP entry name has outer spaces and an encoded path", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "spaced-package.epub");
      const { local, central, end } = buildZip({
        mimetype: "application/epub+zip",
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path=" My%20Book/content.opf " media-type="application/oebps-package+xml"/></rootfiles></container>',
        " My Book/content.opf ":
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
          '<manifest><item id="ch" href="ch.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="ch"/></spine></package>',
        " My Book/ch.xhtml":
          '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Harbor opens at dawn.</p></body></html>',
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".epub"))).toBe(
        "## Chapter 1\nHarbor opens at dawn.",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads EPUB chapters whose ZIP entry names contain a literal percent sign", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "percent.epub");
      const chapter = (text: string) =>
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${text}</p></body></html>`;
      const { local, central, end } = buildZip({
        mimetype: "application/epub+zip",
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        "EPUB/content.opf":
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
          '<manifest><item id="a" href="100%.xhtml" media-type="application/xhtml+xml"/>' +
          '<item id="b" href="50%25.xhtml" media-type="application/xhtml+xml"/>' +
          '<item id="c" href="a%20b.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/></spine></package>',
        "EPUB/100%.xhtml": chapter("Full refund."),
        "EPUB/50%25.xhtml": chapter("Half off."),
        "EPUB/a b.xhtml": chapter("Decoded."),
      });
      NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
      expect(yield* Effect.promise(() => extractDocumentText(path, ".epub"))).toBe(
        "## Chapter 1\nFull refund.\n\n## Chapter 2\nHalf off.\n\n## Chapter 3\nDecoded.",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "omits empty Word and OpenDocument heading markers while keeping visible headings",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const documents = yield* DocumentText.DocumentText;
        const picture = (descr: string) =>
          '<w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
          `<wp:docPr descr="${descr}"/>` +
          '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
          '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr descr=""/></pic:nvPicPr></pic:pic>' +
          "</a:graphicData></a:graphic></wp:inline></w:drawing>";
        const docxPath = NodePath.join(config.attachmentsDir, "empty-headings.docx");
        const docx = buildZip({
          "word/document.xml":
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
            "<w:body>" +
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr></w:p>' +
            '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden draft</w:t></w:r></w:p>' +
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>IF 1 = 1 "</w:instrText></w:r></w:p>' +
            '<w:p><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Visible body</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>' +
            '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p>' +
            '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r>' +
            picture("Diagram") +
            "</w:r></w:p>" +
            "<w:p><w:r><w:t>Summary.</w:t></w:r></w:p>" +
            "</w:body></w:document>",
        });
        NodeFS.writeFileSync(docxPath, Buffer.concat([...docx.local, ...docx.central, docx.end]));
        const staleDocx = docxPath + "-v30.txt";
        NodeFS.writeFileSync(staleDocx, "# \nVisible body");
        const expectedDocx = "Visible body\n## Report\n## Diagram\nSummary.";
        expect(yield* Effect.promise(() => extractDocumentText(docxPath, ".docx"))).toBe(
          expectedDocx,
        );
        const docxSidecar = yield* documents.ensure(docxPath);
        expect(docxSidecar).toBe(docxPath + "-v35.txt");
        expect(NodeFS.readFileSync(docxSidecar!, "utf8")).toBe(expectedDocx);
        expect(attachmentStoragePaths(docxPath)).toContain(staleDocx);

        const odtPath = NodePath.join(config.attachmentsDir, "empty-headings.odt");
        const odt = buildZip({
          "content.xml":
            '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
            "<office:body><office:text>" +
            '<text:h text:outline-level="1"/>' +
            '<text:h text:outline-level="-1">Report</text:h>' +
            '<text:h text:outline-level="2">Revenue</text:h>' +
            "<text:p>Q4 summary.</text:p>" +
            "</office:text></office:body></office:document-content>",
        });
        NodeFS.writeFileSync(odtPath, Buffer.concat([...odt.local, ...odt.central, odt.end]));
        const staleOdt = odtPath + "-v12.txt";
        NodeFS.writeFileSync(staleOdt, "# \n## Revenue\nQ4 summary.");
        const expectedOdt = "# Report\n## Revenue\nQ4 summary.";
        expect(yield* Effect.promise(() => extractDocumentText(odtPath, ".odt"))).toBe(expectedOdt);
        const odtSidecar = yield* documents.ensure(odtPath);
        expect(odtSidecar).toBe(odtPath + "-v25.txt");
        expect(NodeFS.readFileSync(odtSidecar!, "utf8")).toBe(expectedOdt);
        expect(attachmentStoragePaths(odtPath)).toContain(staleOdt);
      }).pipe(Effect.provide(layer)),
  );
});
