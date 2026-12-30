import { describe, expect, it } from "vite-plus/test";

import {
  classifyPingFile,
  extractPingLinks,
  filterPingFiles,
  groupPingBookmarks,
  isLikelyBinaryBytes,
  parseSafeHttpUrl,
} from "./pingFiles.ts";

describe("classifyPingFile", () => {
  it("classifies previewable types and treats HTML, SVG and XML strictly as code", () => {
    expect(classifyPingFile({ name: "photo.png", mime: "image/png" })).toBe("image");
    expect(classifyPingFile({ name: "spec.pdf", mime: "application/pdf" })).toBe("pdf");
    expect(classifyPingFile({ name: "demo.mp4", mime: "video/mp4" })).toBe("video");
    expect(classifyPingFile({ name: "clip.mp3", mime: "audio/mpeg" })).toBe("audio");
    expect(classifyPingFile({ name: "index.ts", mime: "application/octet-stream" })).toBe("code");
    expect(classifyPingFile({ name: "notes.md", mime: "text/markdown" })).toBe("text");
    expect(classifyPingFile({ name: "archive.bin", mime: "application/octet-stream" })).toBe(
      "other",
    );
    // Script-capable document formats must never render as active HTML or images.
    expect(classifyPingFile({ name: "exploit.html", mime: "text/html" })).toBe("code");
    expect(classifyPingFile({ name: "icon.svg", mime: "image/svg+xml" })).toBe("code");
    expect(classifyPingFile({ name: "feed.xml", mime: "application/xml" })).toBe("code");
  });
});

describe("extractPingLinks", () => {
  it("extracts Markdown and bare http(s) links, trims trailing punctuation and rejects unsafe schemes", () => {
    const text = [
      "See [Design doc](https://docs.example.com/spec) and https://en.wikipedia.org/wiki/Rust_(programming_language).",
      "Also check (https://www.example.org/path?a=1), http://localhost:3000/test!",
      "Ignore javascript:alert(1) and data:text/html,<script>alert(1)</script>.",
    ].join("\n");

    expect(extractPingLinks(text)).toEqual([
      {
        url: "https://docs.example.com/spec",
        host: "docs.example.com",
        label: "Design doc",
      },
      {
        url: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
        host: "en.wikipedia.org",
      },
      {
        url: "https://www.example.org/path?a=1",
        host: "example.org",
      },
      {
        url: "http://localhost:3000/test",
        host: "localhost",
      },
    ]);
  });

  it("deduplicates repeated URLs within one message and keeps the Markdown label", () => {
    expect(
      extractPingLinks("Read [Docs](https://example.com/a) or https://example.com/a again."),
    ).toEqual([{ url: "https://example.com/a", host: "example.com", label: "Docs" }]);
  });
});

describe("parseSafeHttpUrl", () => {
  it("accepts http and https only", () => {
    expect(parseSafeHttpUrl("https://example.com/a")?.href).toBe("https://example.com/a");
    expect(parseSafeHttpUrl("http://example.com")?.href).toBe("http://example.com/");
    expect(parseSafeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(parseSafeHttpUrl("file:///etc/passwd")).toBeNull();
    expect(parseSafeHttpUrl("not a url")).toBeNull();
  });
});

describe("filterPingFiles", () => {
  const ALICE = "a".repeat(64);
  const ALICE_2 = "c".repeat(64);
  const BOB = "b".repeat(64);
  const people = [
    { pubkey: ALICE, displayName: "Alice" },
    { pubkey: ALICE_2, displayName: "Alice", sameAs: ALICE },
    { pubkey: BOB, displayName: "Bob" },
  ];
  const files = [
    {
      sha256: "1".repeat(64),
      name: "Roadmap.pdf",
      mime: "application/pdf",
      size: 1000,
      category: "pdf" as const,
      groupId: "general",
      messageId: "1".repeat(64),
      author: ALICE_2,
      createdAt: 100,
    },
    {
      sha256: "2".repeat(64),
      name: "screen.png",
      mime: "image/png",
      size: 2000,
      category: "image" as const,
      groupId: "design",
      messageId: "2".repeat(64),
      author: BOB,
      createdAt: 200,
    },
  ];

  it("filters by name, type, conversation and person across multiple device keys", () => {
    expect(filterPingFiles(files, { query: "road" }, people)).toHaveLength(1);
    expect(filterPingFiles(files, { category: "image" }, people).map((f) => f.name)).toEqual([
      "screen.png",
    ]);
    expect(filterPingFiles(files, { groupId: "design" }, people).map((f) => f.name)).toEqual([
      "screen.png",
    ]);
    expect(filterPingFiles(files, { author: ALICE }, people).map((f) => f.name)).toEqual([
      "Roadmap.pdf",
    ]);
  });
});

describe("groupPingBookmarks", () => {
  const ALICE = "a".repeat(64);
  const EVT = "e".repeat(64);
  it("groups bookmarks into existing folders and keeps orphaned bookmarks ungrouped", () => {
    const folders = [
      {
        id: "bf_12345678",
        name: "Docs",
        createdAt: 1,
        updatedAt: 1,
        author: ALICE,
        eventId: EVT,
      },
    ];
    const bookmarks = [
      {
        id: "bm_11111111",
        url: "https://example.com/1",
        title: "Top",
        createdAt: 1,
        updatedAt: 1,
        author: ALICE,
        eventId: EVT,
      },
      {
        id: "bm_22222222",
        url: "https://example.com/2",
        title: "Inside",
        folderId: "bf_12345678",
        createdAt: 2,
        updatedAt: 2,
        author: ALICE,
        eventId: EVT,
      },
      {
        id: "bm_33333333",
        url: "https://example.com/3",
        title: "Orphan",
        folderId: "bf_missing1",
        createdAt: 3,
        updatedAt: 3,
        author: ALICE,
        eventId: EVT,
      },
    ];
    const grouped = groupPingBookmarks(bookmarks, folders);
    expect(grouped.ungrouped.map((b) => b.title)).toEqual(["Top", "Orphan"]);
    expect(grouped.folders[0]?.bookmarks.map((b) => b.title)).toEqual(["Inside"]);
  });
});

describe("isLikelyBinaryBytes", () => {
  it("detects NUL bytes in binary payloads and allows UTF-8 text", () => {
    expect(isLikelyBinaryBytes(new TextEncoder().encode("const x = 1;\n"))).toBe(false);
    expect(isLikelyBinaryBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]))).toBe(true);
  });
});
