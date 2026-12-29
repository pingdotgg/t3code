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

  it("does not split an emoji at the EPUB preview name limit", () => {
    const prefix = "a".repeat(299);
    const source = "https://code.example/api/assets/book.epub";
    const split = new URL(epubPreviewUrl(source, `${prefix}📚.epub`)!);
    const fits = new URL(epubPreviewUrl(source, `${prefix.slice(1)}📚.epub`)!);

    expect(epubPreviewRequest(split)?.name).toBe(prefix);
    expect(epubPreviewRequest(fits)?.name).toBe(`${prefix.slice(1)}📚`);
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
  it.each([
    "Main.scala",
    "build.sbt",
    "build.groovy",
    "Program.fs",
    "lexer.mli",
    "Main.elm",
    "core.cljs",
    "deps.edn",
    "Main.lhs",
    "Main.purs",
    "Basic.lean",
    "Nat.agda",
    "Main.IDR",
    "Spec.tla",
  ])("previews %s source with a generic MIME type as text", (name) => {
    expect(filePreviewKind({ name })).toBe("text");
    expect(filePreviewKind({ name, mimeType: "application/octet-stream" })).toBe("text");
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
  it("previews a .woff font that Chromium labels application/font-woff", () => {
    expect(filePreviewKind({ name: "Inter.woff", mimeType: "application/font-woff" })).toBe("font");
    expect(
      filePreviewKind(
        { name: "Inter.woff", mimeType: "application/font-woff" },
        { richDocuments: false },
      ),
    ).toBe("unsupported");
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

  it.each(["photo.heic", "photo.jfif", "spinner.apng"])(
    "recognizes image preview path %s",
    (path) => {
      expect(isWorkspaceImagePreviewPath(path)).toBe(true);
      expect(isWorkspacePreviewEntryPath(path)).toBe(true);
    },
  );

  it("serves a .jfif photo as JPEG", () => {
    expect(hostPreviewMimeTypeFromExtension(".JFIF")).toBe("image/jpeg");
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
    ["unrecognized.extension", "application/octet-stream", "text"],
    ["no-extension", "application/x-custom", "text"],
    ["example.json", "application/octet-stream", "text"],
    ["app.example.com.har", "application/octet-stream", "text"],
    ["report.pdf", "application/pdf", "pdf"],
    ["page.HTML", "", "html"],
    ["diagram.mmd", "", "mermaid"],
    ["deploy.sh", "application/x-shellscript", "text"],
    ["deploy.sh", "application/x-sh", "text"],
    ["server.cjs", "application/node", "text"],
    ["schema.sql", "application/x-sql", "text"],
    ["index.php", "application/x-httpd-php", "text"],
    ["build.tcl", "application/x-tcl", "text"],
    ["paper.tex", "application/x-tex", "text"],
    ["paper.latex", "application/x-latex", "text"],
    ["manual.texi", "application/x-texinfo", "text"],
    ["analysis.Rmd", "", "text"],
    ["report.qmd", "", "text"],
    ["thesis.typ", "", "text"],
    ["article.cls", "application/octet-stream", "text"],
    ["macros.sty", "", "text"],
    ["notes.textile", "", "text"],
    ["Module.pod", "", "text"],
    ["guide.rdoc", "", "text"],
    ["setup.ps1", "application/x-powershell", "text"],
    ["Deploy.psm1", "", "text"],
    ["Deploy.psd1", "application/octet-stream", "text"],
    ["Thread-0123456789abcdef.jsonl", "application/x-ndjson", "text"],
    ["build.bat", "application/x-bat", "text"],
    ["episode.srt", "application/x-subrip", "text"],
    ["episode.srt", "", "text"],
    ["captions.vtt", "", "text"],
    ["episode.ass", "application/octet-stream", "text"],
    ["invite.ics", "", "text"],
    ["card.vcf", "", "text"],
    ["episode.sami", "application/x-sami", "text"],
    ["app.coffee", "application/vnd.coffeescript", "text"],
    ["renovate.json5", "application/json5", "text"],
    ["renovate.json5", "application/octet-stream", "text"],
    ["main.tf", "", "text"],
    ["prod.tfvars", "application/octet-stream", "text"],
    ["terragrunt.hcl", "", "text"],
    ["main.bicep", "application/octet-stream", "text"],
    ["main.bicepparam", "", "text"],
    ["prod.bicepparam", "application/octet-stream", "text"],
    ["user.proto", "", "text"],
    ["service.thrift", "", "text"],
    ["schema.capnp", "application/octet-stream", "text"],
    ["monster.fbs", "", "text"],
    ["schema.graphqls", "application/octet-stream", "text"],
    ["user.avsc", "application/octet-stream", "text"],
    ["config.pbtxt", "", "text"],
    ["message.textproto", "", "text"],
    ["layout.kdl", "", "text"],
    ["settings.ron", "application/octet-stream", "text"],
    ["config.hjson", "", "text"],
    ["package.dhall", "application/octet-stream", "text"],
    ["schema.prisma", "application/octet-stream", "text"],
    ["schema.dbml", "", "text"],
    ["schema.dbml", "application/octet-stream", "text"],
    ["schema.dtd", "application/xml-dtd", "text"],
    ["chars.ent", "application/xml-external-parsed-entity", "text"],
    ["t3code.desktop", "application/x-desktop", "text"],
    ["player.gd", "", "text"],
    ["water.gdshader", "", "text"],
    ["blur.frag", "", "text"],
    ["compute.wgsl", "application/octet-stream", "text"],
    ["shade.metal", "", "text"],
    ["project.godot", "application/octet-stream", "text"],
    ["config.nu", "application/x-nuscript", "text"],
    ["schema.cue", "application/x-cue", "text"],
    ["player.gd", "application/x-gdscript", "text"],
    ["water.gdshader", "application/x-godot-shader", "text"],
    ["project.godot", "application/x-godot-project", "text"],
    ["api.raml", "application/raml+yaml", "text"],
    ["requests.http", "", "text"],
    ["WebApi.http", "application/octet-stream", "text"],
    ["requests.rest", "", "text"],
    ["install.cmd", "", "text"],
    [".gitignore", "application/octet-stream", "text"],
    [".dockerignore", "application/octet-stream", "text"],
    [".npmignore", "", "text"],
    [".npmrc", "", "text"],
    [".prettierrc", "application/octet-stream", "text"],
    [".bash_profile", "application/octet-stream", "text"],
    [".zshenv", "", "text"],
    [".bash_logout", "", "text"],
    [".zlogout", "application/octet-stream", "text"],
    [".bash_aliases", "", "text"],
    [".login", "application/octet-stream", "text"],
    [".logout", "", "text"],
    [".java-version", "", "text"],
    [".go-version", "application/octet-stream", "text"],
    [".terraform-version", "", "text"],
    [".bazelversion", "", "text"],
    [".php-version", "application/octet-stream", "text"],
    [".swift-version", "", "text"],
    [".bun-version", "application/octet-stream", "text"],
    [".deno-version", "", "text"],
    ["rust-toolchain", "application/octet-stream", "text"],
    [".clang-format", "", "text"],
    [".clang-tidy", "application/octet-stream", "text"],
    [".flake8", "", "text"],
    [".htaccess", "", "text"],
    [".clangd", "", "text"],
    [".swift-format", "application/octet-stream", "text"],
    [".yamllint", "", "text"],
    ["Containerfile", "", "text"],
    ["Jenkinsfile", "application/octet-stream", "text"],
    ["Procfile", "", "text"],
    ["Fastfile", "", "text"],
    ["Appfile", "application/octet-stream", "text"],
    ["go.mod", "audio/x-mod", "text"],
    ["go.mod", "video/mpeg", "text"],
    ["go.sum", "", "text"],
    ["tracker.mod", "audio/x-mod", "audio"],
    ["radio.pls", "audio/x-scpls", "text"],
    ["station.PLS", "audio/x-scpls; charset=utf-8", "text"],
    ["radio.asx", "audio/x-ms-asx", "text"],
    ["radio.asx", "video/x-ms-asf", "text"],
    ["download.bin", "audio/x-ms-asx", "text"],
    ["Vagrantfile", "application/octet-stream", "text"],
    ["deploy.rake", "", "text"],
    ["t3code.gemspec", "application/octet-stream", "text"],
    ["Widget.podspec", "", "text"],
    ["user.rbi", "", "text"],
    ["rack@3.1.8.rbi", "application/octet-stream", "text"],
    ["launcher.pyw", "", "text"],
    ["vector.pxd", "application/octet-stream", "text"],
    ["helpers.pxi", "", "text"],
    ["BUILD.bazel", "", "text"],
    ["BUILD", "", "text"],
    ["WORKSPACE", "application/octet-stream", "text"],
    ["meson.build", "", "text"],
    ["configure.ac", "application/octet-stream", "text"],
    ["Snakefile", "application/octet-stream", "text"],
    ["defs.bzl", "", "text"],
    ["flake.nix", "", "text"],
    ["build.zig.zon", "application/octet-stream", "text"],
    ["App.csproj", "application/octet-stream", "text"],
    ["web-app.iml", "", "text"],
    ["App.sln", "", "text"],
    ["App.slnx", "", "text"],
    ["Engine.vcxproj", "application/octet-stream", "text"],
    ["Module.vb", "", "text"],
    ["project.pbxproj", "application/octet-stream", "text"],
    ["Info.plist", "", "text"],
    ["Main.storyboard", "application/octet-stream", "text"],
    ["LaunchScreen.xib", "", "text"],
    ["App.xcscheme", "application/octet-stream", "text"],
    ["contents.xcworkspacedata", "", "text"],
    ["AppDelegate.mm", "", "text"],
    ["Card.astro", "application/octet-stream", "text"],
    ["show.html.erb", "", "text"],
    ["layout.hbs", "", "text"],
    ["base.html.twig", "application/octet-stream", "text"],
    ["config.yaml.j2", "application/octet-stream", "text"],
    ["init.el", "", "text"],
    ["CMakeLists.cmake", "application/octet-stream", "text"],
    ["setup.cfg", "", "text"],
    ["build.ninja", "application/octet-stream", "text"],
    ["BUILD.gn", "", "text"],
    ["binding.gyp", "", "text"],
    ["common.gypi", "application/octet-stream", "text"],
    ["Android.bp", "application/octet-stream", "text"],
    ["rules.MAK", "", "text"],
    ["config.jsonnet", "", "text"],
    ["sequence.puml", "", "text"],
    ["classes.plantuml", "application/octet-stream", "text"],
    ["top.sv", "application/octet-stream", "text"],
    ["boot.asm", "", "text"],
    ["solver.f90", "application/octet-stream", "text"],
    ["solver.f08", "", "text"],
    ["app.d", "application/octet-stream", "text"],
    ["unit1.pas", "", "text"],
    ["main.adb", "application/octet-stream", "text"],
    ["payroll.cbl", "", "text"],
    ["LICENSE-MIT", "", "text"],
    ["LICENCE", "", "text"],
    ["COPYING", "application/octet-stream", "text"],
    ["NOTICE", "", "text"],
    ["AUTHORS", "application/octet-stream", "text"],
    ["CONTRIBUTORS", "", "text"],
    ["CHANGELOG", "", "text"],
    ["App.tsx", "application/x-tiled-tsx", "text"],
    ["report.CSV", "application/vnd.ms-excel", "text"],
    ["report.csv", "application/csv", "text"],
    ["image.bmp", "application/octet-stream", "image"],
    ["recording.mp3", "", "audio"],
    ["archive.zip", "application/zip", "archive"],
    ["misleading.json", "application/pdf", "pdf"],
  ])("classifies %s (%s) as %s", (name, mimeType, expected) => {
    expect(filePreviewKind({ name, mimeType })).toBe(expected);
  });
  it("recognizes UTF-16 before rejecting NUL bytes", () => {
    expect(decodeFilePreviewText(new Uint8Array([0xff, 0xfe, 65, 0, 0x2d, 0x4e])).text).toBe("A中");
    expect(decodeFilePreviewText(new Uint8Array([0, 65, 0, 66])).text).toBe("AB");
  });
  it("rejects binary and invalid UTF-8 data", () => {
    expect(() => decodeFilePreviewText(new Uint8Array([1, 2, 3, 4]))).toThrow(
      expect.objectContaining({ code: "text-binary" }),
    );
    expect(() => decodeFilePreviewText(new Uint8Array([65, 0, 66]))).toThrow(
      expect.objectContaining({ code: "text-binary" }),
    );
    expect(() => decodeFilePreviewText(new Uint8Array([255]))).toThrow(
      expect.objectContaining({ code: "text-not-utf8" }),
    );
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
    // Every byte pair here is also a Hangul syllable in CP949.
    const hello = [0xc4, 0xe3, 0xba, 0xc3];
    expect(decodeFilePreviewText(new Uint8Array(hello)).text).toBe("你好");
    // These characters end in an ASCII byte, as accented Windows-1252 letters do.
    for (const [hex, text] of [
      ["6d75746578e6690a", "mutex鎖\n"],
      ["2f2f20636c69656e74c5637365727665720a", "// client與server\n"],
      ["2f2f20d778636f6e66696720e6696d757465780a", "// 讀config 鎖mutex\n"],
      ["6572726f723de565d5600a636c6f73653dea50e95d0a", "error=錯誤\nclose=關閉\n"],
      ["8844310a8844320a", "圖1\n圖2\n"],
      ["c3e6bbfd0a3530a94f0a3531a94f0a", "面积\n50㎡\n51㎡\n"],
    ] as const)
      expect(decodeFilePreviewText(Buffer.from(hex, "hex")).text).toBe(text);
    expect(
      decodeFilePreviewText(new Uint8Array([...hello, ...hello, ...hello, ...hello])).text,
    ).toBe("你好你好你好你好");
  });
  it("does not show a CP949/EUC-KR file as GB18030 Chinese mojibake", () => {
    // "배정번호,건조 1존 OP\n102410,75.6648\n" encoded as CP949
    const cp949 = new Uint8Array([
      0xb9, 0xe8, 0xc1, 0xa4, 0xb9, 0xf8, 0xc8, 0xa3, 0x2c, 0xb0, 0xc7, 0xc1, 0xb6, 0x20, 0x31,
      0xc1, 0xb8, 0x20, 0x4f, 0x50, 0x0a, 0x31, 0x30, 0x32, 0x34, 0x31, 0x30, 0x2c, 0x37, 0x35,
      0x2e, 0x36, 0x36, 0x34, 0x38, 0x0a,
    ]);
    expect(decodeFilePreviewText(cp949).text).toBe("배정번호,건조 1존 OP\n102410,75.6648\n");
    expect(decodeFilePreviewText(cp949.subarray(4, 21)).text).toBe("번호,건조 1존 OP\n");
    expect(decodeFilePreviewText(cp949.subarray(0, 8)).text).toBe("배정번호");
    // Common Korean words whose syllables alone must not read as Chinese.
    for (const [text, bytes] of [
      ["안녕하세요", [0xbe, 0xc8, 0xb3, 0xe7, 0xc7, 0xcf, 0xbc, 0xbc, 0xbf, 0xe4]],
      ["괜찮습니다", [0xb1, 0xa6, 0xc2, 0xfa, 0xbd, 0xc0, 0xb4, 0xcf, 0xb4, 0xd9]],
      ["쉽습니다", [0xbd, 0xb1, 0xbd, 0xc0, 0xb4, 0xcf, 0xb4, 0xd9]],
    ] as const) {
      expect(decodeFilePreviewText(new Uint8Array(bytes)).text).toBe(text);
    }
  });
  it("does not show Windows-1252 text as Chinese", () => {
    // Every accented letter here pairs with the next byte as valid GB18030.
    for (const text of ["Straße, Müller\n", "// el señor pidió más\n", "Min 5°C\nMax 20°C\n"]) {
      expect(() => decodeFilePreviewText(Buffer.from(text, "latin1"))).toThrow(
        expect.objectContaining({ code: "text-not-utf8" }),
      );
    }
  });
  it("keeps ANSI color sequences in UTF-8 logs", () => {
    const log = "\x1b[31mFAIL\x1b[0m\n".repeat(50);
    expect(decodeFilePreviewText(new TextEncoder().encode(log)).text).toBe(log);
  });
  it("still prefers UTF-8 when the bytes are valid UTF-8", () => {
    expect(decodeFilePreviewText(new TextEncoder().encode("// 中文注释\n")).text).toBe(
      "// 中文注释\n",
    );
  });
});
