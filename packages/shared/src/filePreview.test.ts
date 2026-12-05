import { describe, expect, it } from "vite-plus/test";

import {
  filePreviewKind,
  decodeFilePreviewText,
  epubPreviewRequest,
  epubPreviewUrl,
  hostPreviewMimeTypeFromExtension,
  isWorkspaceFontPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspacePreviewEntryPath,
  mediaKindFromPath,
  modelPreviewKind,
  officePreviewKind,
} from "./filePreview.ts";

describe("workspace file previews", () => {
  it("passes only a same-origin signed file to the EPUB reader", () => {
    const source = "https://code.example/api/assets/signed/Example.epub?version=1";
    const viewer = new URL(epubPreviewUrl(source, "Example #1.epub")!);
    expect(viewer.pathname).toBe("/epub-preview.html");
    expect(viewer.search).toBe("");
    expect(epubPreviewRequest(viewer)).toEqual({ src: source, name: "Example #1.epub" });
    expect(epubPreviewUrl("file:///user/Example.epub", "Example.epub")).toBeNull();
    viewer.hash = new URLSearchParams({ file: "/api/assets/../../admin" }).toString();
    expect(epubPreviewRequest(viewer)).toBeNull();
  });

  it.each([
    ["zip", "archive", "application/zip"],
    ["sqlite", "sqlite", "application/vnd.sqlite3"],
  ])("recognizes binary preview %s", (extension, kind, mimeType) => {
    const name = `files#draft/sample.${extension.toUpperCase()}`;
    for (const genericMime of [
      "",
      "application/octet-stream",
      "binary/octet-stream",
      "application/unknown",
      " APPLICATION/UNKNOWN ; charset=utf-8",
      "text/plain",
    ]) {
      expect(filePreviewKind({ name, mimeType: genericMime })).toBe(kind);
    }
    expect(filePreviewKind({ name: "download", mimeType })).toBe(kind);
    expect(isWorkspacePreviewEntryPath(name)).toBe(true);
    expect(isWorkspacePreviewEntryPath(`${name}?download=1`)).toBe(false);
    expect(hostPreviewMimeTypeFromExtension(`.${extension}`)).toBe(mimeType);
  });
  it("previews a TypeScript file the OS labels as MPEG transport stream as text", () => {
    expect(filePreviewKind({ name: "clamp.ts", mimeType: "video/mp2t" })).toBe("text");
  });
  it.each(["ttf"])("previews %s fonts through signed host assets", (extension) => {
    expect(
      filePreviewKind({ name: `sample.${extension}`, mimeType: "application/octet-stream" }),
    ).toBe("font");
    expect(filePreviewKind({ name: "download", mimeType: `font/${extension}` })).toBe("font");
    expect(isWorkspaceFontPreviewPath(`/tmp/sample.${extension.toUpperCase()}`)).toBe(true);
    expect(isWorkspacePreviewEntryPath(`sample.${extension}`)).toBe(true);
    expect(hostPreviewMimeTypeFromExtension(`.${extension}`)).toBe(`font/${extension}`);
    expect(isWorkspaceFontPreviewPath(`sample.${extension}?download=1`)).toBe(false);
    expect(filePreviewKind({ name: `sample.${extension}`, mimeType: "application/zip" })).toBe(
      "archive",
    );
  });
  it.each([
    ["glb", "model/gltf-binary"],
    ["gltf", "model/gltf+json"],
    ["obj", "model/obj"],
    ["stl", "model/stl"],
    ["3mf", "model/3mf"],
  ])("previews %s models through signed host assets", (extension, mimeType) => {
    const name = `parts#v2/bracket.${extension.toUpperCase()}`;
    expect(modelPreviewKind({ name })).toBe(extension);
    for (const genericMime of ["", "application/octet-stream", "text/plain"]) {
      expect(filePreviewKind({ name, mimeType: genericMime })).toBe("model");
    }
    expect(filePreviewKind({ name: "download", mimeType })).toBe("model");
    expect(modelPreviewKind({ name: "download", mimeType })).toBe(extension);
    // Clients without a 3D viewer keep their previous fallback.
    expect(filePreviewKind({ name }, { richDocuments: false })).not.toBe("model");
    expect(isWorkspacePreviewEntryPath(name)).toBe(true);
    expect(isWorkspacePreviewEntryPath(`${name}?download=1`)).toBe(false);
    expect(hostPreviewMimeTypeFromExtension(`.${extension}`)).toBe(mimeType);
  });
  it.each([
    [
      "quarterly-report.DOCX",
      "docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    [
      "finance#q4/operating-plan.xlsx",
      "xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
  ])("recognizes Office assets at literal path %s", (name, kind, mimeType) => {
    expect(officePreviewKind({ name })).toBe(kind);
    for (const genericMime of [
      "",
      "application/octet-stream",
      "binary/octet-stream",
      "application/unknown",
      " APPLICATION/UNKNOWN ; charset=utf-8",
      "text/plain",
    ]) {
      expect(filePreviewKind({ name, mimeType: genericMime })).toBe(kind);
    }
    expect(isWorkspacePreviewEntryPath(name)).toBe(true);
    expect(hostPreviewMimeTypeFromExtension(`.${kind}`)).toBe(mimeType);
    expect(filePreviewKind({ name: "download", mimeType })).toBe(kind);
    expect(filePreviewKind({ name, mimeType: "application/zip" })).toBe("archive");
  });

  it.each(["photo.heic"])("recognizes image preview path %s", (path) => {
    expect(isWorkspaceImagePreviewPath(path)).toBe(true);
    expect(isWorkspacePreviewEntryPath(path)).toBe(true);
  });

  it("serves audio in place from the host like video and browser documents", () => {
    expect(hostPreviewMimeTypeFromExtension(".m4a")).toBe("audio/mp4");
    expect(hostPreviewMimeTypeFromExtension(".weba")).toBe("audio/webm");
    expect(hostPreviewMimeTypeFromExtension(".mp4")).toBe("video/mp4");
    expect(hostPreviewMimeTypeFromExtension(".txt")).toBeNull();
    expect(hostPreviewMimeTypeFromExtension(".constructor")).toBeNull();
    expect(hostPreviewMimeTypeFromExtension(".toString")).toBeNull();
    expect(hostPreviewMimeTypeFromExtension(".__proto__")).toBeNull();
    expect(hostPreviewMimeTypeFromExtension(".webm-audio")).toBe("audio/webm");
  });
});

describe("media path parsing", () => {
  // regression: #9023 media kind comes from the decoded pathname, ignoring query and hash
  it.each([
    ["https://cdn.example/clip.webm?download=1#t=2", "video"],
    ["https://example.com/download?name=recording.mp4", null],
    ["/tmp/tone.MP3", "audio"],
    ["tone.webm", "video"],
  ])("classifies the decoded pathname of %s", (source, kind) => {
    expect(mediaKindFromPath(source)).toBe(kind);
  });
});

describe("attachment preview classification", () => {
  it.each([
    ["example.json", "application/octet-stream", "text"],
    ["report.pdf", "application/pdf", "pdf"],
    ["page.HTML", "", "html"],
    ["diagram.mmd", "", "mermaid"],
    ["deploy.sh", "application/x-shellscript", "text"],
    ["App.tsx", "application/x-tiled-tsx", "text"],
    ["image.bmp", "application/octet-stream", "image"],
    ["recording.mp3", "", "audio"],
    ["archive.zip", "application/zip", "archive"],
    ["misleading.json", "application/pdf", "pdf"],
    ["part.3mf", "application/zip", "model"],
    // The package's unpacked model part is XML, not a package.
    ["3dmodel.model", "application/vnd.ms-package.3dmanufacturing-3dmodel+xml", "text"],
    ["part.3MF", "application/x-zip-compressed", "model"],
    ["part.stl", "text/plain; charset=us-ascii", "model"],
    ["scene.gltf", "application/json", "model"],
    ["mesh.obj", "application/x-tgif", "model"],
    ["download", "application/vnd.ms-pki.stl", "model"],
    ["download", "model/x.stl-ascii", "model"],
    ["download", " Application/Vnd.Ms-3mfdocument ; charset=binary", "model"],
  ])("classifies %s (%s) as %s", (name, mimeType, expected) => {
    expect(filePreviewKind({ name, mimeType })).toBe(expected);
  });
  it("rejects binary and invalid UTF-8 data", () => {
    expect(() => decodeFilePreviewText(new Uint8Array([65, 0, 66]))).toThrow("binary");
    expect(() => decodeFilePreviewText(new Uint8Array([255]))).toThrow("UTF-8");
  });
  it("decodes a GBK source file instead of rejecting it", () => {
    const gbk = new Uint8Array([
      0x2f, 0x2f, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0xd7, 0xa2, 0xca, 0xcd, 0x0a, 0x69, 0x6e, 0x74,
      0x20, 0x61, 0x20, 0x3d, 0x20, 0x31, 0x3b, 0x0a,
    ]);
    expect(decodeFilePreviewText(gbk)).toEqual({
      text: "// 中文注释\nint a = 1;\n",
      truncated: false,
    });
  });
  it("still prefers UTF-8 when the bytes are valid UTF-8", () => {
    expect(decodeFilePreviewText(new TextEncoder().encode("// 中文注释\n")).text).toBe(
      "// 中文注释\n",
    );
  });
});
