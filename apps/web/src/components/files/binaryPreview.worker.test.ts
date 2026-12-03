import * as NodeZlib from "node:zlib";

import JSZip from "jszip";
import { expect, it, vi } from "vite-plus/test";

import {
  ARCHIVE_ENTRY_MAX_BYTES,
  compareArchiveRows,
  formatArchiveModifiedDate,
  type BinaryWorkerRequest,
  type BinaryWorkerResult,
} from "./binaryPreviewProtocol";

async function startWorker() {
  const worker = new EventTarget();
  let receive = (_result: BinaryWorkerResult) => {};
  vi.stubGlobal(
    "self",
    Object.assign(worker, { postMessage: (result: BinaryWorkerResult) => receive(result) }),
  );
  vi.resetModules();
  await import("./binaryPreview.worker");
  return (input: BinaryWorkerRequest) =>
    new Promise<BinaryWorkerResult>((resolve) => {
      receive = resolve;
      worker.dispatchEvent(new MessageEvent("message", { data: input }));
    });
}

it.each([ARCHIVE_ENTRY_MAX_BYTES, ARCHIVE_ENTRY_MAX_BYTES + 1])(
  "only copies previewable TAR payloads with a %i-byte entry",
  async (size) => {
    const encode = (value: string) => new TextEncoder().encode(value);
    const large = new Uint8Array(size).fill(97);
    const entries = [
      { path: "before.txt", bytes: encode("before") },
      { path: "large.txt", bytes: large },
      { path: "empty.txt", bytes: new Uint8Array() },
      { path: "large-link.txt", bytes: new Uint8Array(), link: "large.txt" },
      { path: "after.txt", bytes: encode("after") },
    ];
    const contents = (entry: (typeof entries)[number]) => (entry.link ? large : entry.bytes);
    const bytes = new Uint8Array(
      entries.reduce(
        (length, entry) => length + 512 + Math.ceil(entry.bytes.length / 512) * 512,
        1024,
      ),
    );
    let offset = 0;
    for (const entry of entries) {
      const write = (position: number, value: string) =>
        bytes.set(encode(value), offset + position);
      write(0, entry.path);
      write(124, entry.bytes.length.toString(8).padStart(11, "0") + "\0");
      write(136, "00000000000\0");
      bytes.fill(32, offset + 148, offset + 156);
      write(156, entry.link ? "1" : "0");
      if (entry.link) write(157, entry.link);
      write(
        148,
        bytes
          .subarray(offset, offset + 512)
          .reduce((sum, byte) => sum + byte, 0)
          .toString(8)
          .padStart(6, "0") + "\0 ",
      );
      bytes.set(entry.bytes, offset + 512);
      offset += 512 + Math.ceil(entry.bytes.length / 512) * 512;
    }

    try {
      const request = await startWorker();
      using copies = vi.spyOn(Uint8Array.prototype, "slice");
      expect(
        await request({ type: "open", kind: "archive", name: "mixed.tar", bytes: bytes.buffer }),
      ).toEqual({
        type: "archive",
        entries: entries.map((entry) => ({
          path: entry.path,
          size: contents(entry).length,
          directory: false,
          modified: "1970-01-01T00:00:00.000Z",
        })),
      });
      const copiedBytes = copies.mock.results.reduce(
        (total, result) => total + (result.type === "return" ? result.value.byteLength : 0),
        0,
      );
      expect(copiedBytes).toBe(11 + (size <= ARCHIVE_ENTRY_MAX_BYTES ? size : 0));
      for (const entry of entries) {
        const result = await request({ type: "entry", path: entry.path });
        const expected = contents(entry);
        if (expected.length > ARCHIVE_ENTRY_MAX_BYTES) {
          expect(result).toEqual({
            type: "error",
            code: "archive-entry-too-large",
            message: "archive-entry-too-large",
          });
        } else {
          if (result.type !== "entry") throw new Error("Expected entry");
          expect(result.path).toBe(entry.path);
          expect(result.bytes.length).toBe(expected.length);
          expect(result.bytes.every((byte, index) => byte === expected[index])).toBe(true);
        }
      }
      expect(await request({ type: "entry", path: "missing.txt" })).toEqual({
        type: "error",
        code: "archive-entry-unavailable",
        message: "archive-entry-unavailable",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  { timeZone: "Asia/Tokyo", tarEvening: "11/26/2026", tarNight: "11/25/2026" },
  { timeZone: "America/Chicago", tarEvening: "11/25/2026", tarNight: "11/24/2026" },
  { timeZone: "America/Nuuk", tarEvening: "11/25/2026", tarNight: "11/24/2026" },
])(
  "formats archived ZIP dates and local TAR instants in $timeZone",
  async ({ timeZone, tarEvening, tarNight }) => {
    const zip = new JSZip();
    // JSZip writes the UTC parts of these dates as the entries' DOS wall-clock fields.
    zip.file("evening.txt", "a", { date: new Date(Date.UTC(2026, 10, 25, 20, 0)) });
    zip.file("night.txt", "b", { date: new Date(Date.UTC(2026, 10, 25, 1, 30)) });
    zip.file("dst-midnight.txt", "c", { date: new Date(Date.UTC(2026, 2, 28, 23, 30)) });
    const bytes = await zip.generateAsync({ type: "arraybuffer" });
    const previous = process.env.TZ;
    process.env.TZ = timeZone;
    try {
      const request = await startWorker();
      const result = await request({ type: "open", kind: "archive", name: "times.zip", bytes });
      if (result.type !== "archive") throw new Error("Expected archive");
      expect(result.entries.map(({ modified }) => modified)).toEqual([
        "2026-11-25T20:00:00.000",
        "2026-11-25T01:30:00.000",
        "2026-03-28T23:30:00.000",
      ]);
      expect(
        result.entries.map(({ modified }) => formatArchiveModifiedDate(modified, "en-US")),
      ).toEqual(["11/25/2026", "11/25/2026", "3/28/2026"]);
      expect([
        formatArchiveModifiedDate("2026-11-25T20:00:00.000Z", "en-US"),
        formatArchiveModifiedDate("2026-11-25T01:30:00.000Z", "en-US"),
        formatArchiveModifiedDate(null, "en-US"),
      ]).toEqual([tarEvening, tarNight, "-"]);
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
      vi.unstubAllGlobals();
    }
  },
);

it("sorts archive folders first, then numbered names in natural order", () => {
  const rows = ["page10.txt", "vol10", "page2.txt", "vol2", "page1.txt", "vol1"].map((path) => ({
    path,
    directory: path.startsWith("vol"),
  }));
  expect(rows.sort(compareArchiveRows).map(({ path }) => path)).toEqual([
    "vol1",
    "vol2",
    "vol10",
    "page1.txt",
    "page2.txt",
    "page10.txt",
  ]);
});

it("formats singular and plural byte labels for SQLite BLOB cells", async () => {
  const { default: initSqlJs } = await import("sql.js");
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(
    "CREATE TABLE blobs(empty BLOB, one BLOB, four BLOB); INSERT INTO blobs VALUES (X'', X'FF', X'DEADBEEF');",
  );
  const bytes = db.export().slice().buffer;
  db.close();

  try {
    const request = await startWorker();
    await request({ type: "open", kind: "sqlite", name: "blobs.sqlite", bytes });
    expect(await request({ type: "rows", table: "blobs", page: 0 })).toEqual({
      type: "rows",
      table: "blobs",
      page: 0,
      columns: ["empty", "one", "four"],
      rows: [["[blob: 0 bytes]", "[blob: 1 byte]", "[blob: 4 bytes]"]],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reads GNU base-256 TAR modification dates, including ones before 1970", async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const entries = [
    { path: "before-epoch.txt", mtime: new Uint8Array(12).fill(0xff) },
    { path: "far-future.txt", mtime: Uint8Array.of(0x80, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0) },
    { path: "out-of-range.txt", mtime: Uint8Array.of(0x80, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0) },
  ];
  const bytes = new Uint8Array(entries.length * 512 + 1024);
  entries.forEach((entry, index) => {
    const offset = index * 512;
    bytes.set(encode(entry.path), offset);
    bytes.set(encode("00000000000\0"), offset + 124);
    bytes.set(entry.mtime, offset + 136);
    bytes.fill(32, offset + 148, offset + 156);
    bytes.set(encode("0"), offset + 156);
    const sum = bytes.subarray(offset, offset + 512).reduce((acc, byte) => acc + byte, 0);
    bytes.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), offset + 148);
  });

  try {
    const request = await startWorker();
    const result = await request({
      type: "open",
      kind: "archive",
      name: "gnu.tar",
      bytes: bytes.buffer,
    });
    if (result.type !== "archive") throw new Error(`Expected archive, got ${result.type}`);
    expect(result.entries.map(({ modified }) => modified)).toEqual([
      "1969-12-31T23:59:59.000Z",
      "2242-03-16T12:56:32.000Z",
      null,
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reads GNU base-256 TAR entry sizes", async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const bytes = new Uint8Array(2048);
  bytes.set(encode("hello.txt"), 0);
  bytes.set(Uint8Array.of(0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3), 124);
  bytes.set(encode("00000000000\0"), 136);
  bytes.fill(32, 148, 156);
  bytes.set(encode("0"), 156);
  bytes.set(Uint8Array.of(0x68, 0x69, 0x0a), 512);
  const sum = bytes.subarray(0, 512).reduce((acc, byte) => acc + byte, 0);
  bytes.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);

  try {
    const request = await startWorker();
    expect(
      await request({ type: "open", kind: "archive", name: "sample.tar", bytes: bytes.buffer }),
    ).toEqual({
      type: "archive",
      entries: [
        { path: "hello.txt", size: 3, directory: false, modified: "1970-01-01T00:00:00.000Z" },
      ],
    });
    const result = await request({ type: "entry", path: "hello.txt" });
    if (result.type !== "entry") throw new Error(`Expected entry, got ${result.type}`);
    expect([...result.bytes]).toEqual([0x68, 0x69, 0x0a]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps TAR member names that differ only by a leading U+FEFF distinct", async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const entries = [
    { type: "0", path: "\uFEFFreport.txt", contents: "ONE" },
    { type: "0", path: "report.txt", contents: "TWO" },
    { type: "L", path: "././@LongLink", contents: "\uFEFFnotes.txt\0" },
    { type: "0", path: "notes.txt", contents: "THREE" },
  ];
  const bytes = new Uint8Array(entries.length * 1024 + 1024);
  entries.forEach((entry, index) => {
    const offset = index * 1024;
    const contents = encode(entry.contents);
    bytes.set(encode(entry.path), offset);
    bytes.set(encode(contents.length.toString(8).padStart(11, "0") + "\0"), offset + 124);
    bytes.set(encode("00000000000\0"), offset + 136);
    bytes.fill(32, offset + 148, offset + 156);
    bytes.set(encode(entry.type), offset + 156);
    const sum = bytes.subarray(offset, offset + 512).reduce((acc, byte) => acc + byte, 0);
    bytes.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), offset + 148);
    bytes.set(contents, offset + 512);
  });

  try {
    const request = await startWorker();
    const result = await request({
      type: "open",
      kind: "archive",
      name: "test.tar",
      bytes: bytes.buffer,
    });
    if (result.type !== "archive") throw new Error(`Expected archive, got ${result.type}`);
    expect(result.entries.map(({ path }) => path)).toEqual([
      "\uFEFFreport.txt",
      "report.txt",
      "\uFEFFnotes.txt",
    ]);
    const decoded = [];
    for (const { path } of result.entries) {
      const entry = await request({ type: "entry", path });
      decoded.push(entry.type === "entry" ? new TextDecoder().decode(entry.bytes) : entry.type);
    }
    expect(decoded).toEqual(["ONE", "TWO", "THREE"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

const E_ACUTE = "caf\xE9.txt";
const E_GRAVE = "caf\xE8.txt";
const E_ACUTE_UTF8 = "caf\xC3\xA9.txt";

// Names, link names and contents are written one byte per character, so "\xE9" is a Latin-1 byte.
it.each<{
  name: string;
  members: { type?: string; path: string; link?: string; contents?: string }[];
  listed: Record<string, string>;
}>([
  {
    name: "Latin-1 names",
    members: [
      { path: E_ACUTE, contents: "ONE" },
      { path: E_GRAVE, contents: "TWO" },
    ],
    listed: { "café.txt": "ONE", "cafè.txt": "TWO" },
  },
  {
    name: "Latin-1 names next to the same letters in UTF-8",
    members: [
      { path: E_ACUTE_UTF8, contents: "ONE" },
      { path: E_ACUTE, contents: "TWO" },
      { path: E_GRAVE, contents: "THREE" },
      { path: "caf\xC3\xA8.txt", contents: "FOUR" },
    ],
    listed: {
      "café.txt": "ONE",
      "caf\uFFFD.txt": "TWO",
      "caf\uFFFD.txt\uFFFD": "THREE",
      "cafè.txt": "FOUR",
    },
  },
  {
    name: "a Latin-1 hard link, long name and long link target",
    members: [
      { path: E_ACUTE, contents: "ONE" },
      { type: "1", path: E_GRAVE, link: E_ACUTE },
      { type: "L", path: "././@LongLink", contents: `long/${E_ACUTE}\0` },
      { path: "long", contents: "TWO" },
      { type: "K", path: "././@LongLink", contents: `long/${E_ACUTE}\0` },
      { type: "1", path: "link.txt" },
    ],
    listed: { "café.txt": "ONE", "cafè.txt": "ONE", "long/café.txt": "TWO", "link.txt": "TWO" },
  },
  {
    name: "UTF-8 and Latin-1 PAX paths next to a Latin-1 name",
    members: [
      { type: "x", path: "PaxHeader", contents: `19 path=na\xC3\xAFve.txt\n` },
      { path: "ignored", contents: "ONE" },
      { path: E_ACUTE, contents: "TWO" },
      { type: "x", path: "PaxHeader", contents: `17 path=${E_GRAVE}\n` },
      { path: "ignored", contents: "THREE" },
    ],
    listed: { "naïve.txt": "ONE", "café.txt": "TWO", "cafè.txt": "THREE" },
  },
  {
    name: "a UTF-8 name whose Latin-1 reading is another member's PAX path",
    members: [
      { path: E_ACUTE_UTF8, contents: "ONE" },
      { type: "x", path: "PaxHeader", contents: `20 path=caf\xC3\x83\xC2\xA9.txt\n` },
      { path: "ignored", contents: "TWO" },
      { path: "x\xE8", contents: "THREE" },
    ],
    listed: { "café.txt": "ONE", "cafÃ©.txt": "TWO", xè: "THREE" },
  },
  {
    name: "UTF-8 names when only unlisted names are Latin-1",
    members: [
      { path: `${E_ACUTE_UTF8}\0\xFF`, contents: "ONE" },
      { type: "K", path: "././@LongLink", contents: `${"a".repeat(110)}\xE9\0` },
      { type: "2", path: "link" },
      { path: E_GRAVE, contents: "TWO" },
      { type: "2", path: E_GRAVE, link: E_ACUTE },
      { type: "1", path: "missing.txt", link: E_ACUTE },
    ],
    listed: { "café.txt": "ONE" },
  },
])("reads TAR member names: $name", async ({ members, listed }) => {
  const encode = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));
  const blocks = members.map(({ contents = "" }) => 1 + Math.ceil(contents.length / 512));
  const bytes = new Uint8Array((blocks.reduce((sum, count) => sum + count, 0) + 2) * 512);
  let offset = 0;
  members.forEach(({ type = "0", path, link = "", contents = "" }, index) => {
    bytes.set(encode(path), offset);
    bytes.set(encode(contents.length.toString(8).padStart(11, "0") + "\0"), offset + 124);
    bytes.set(encode("00000000000\0"), offset + 136);
    bytes.fill(32, offset + 148, offset + 156);
    bytes.set(encode(type + link), offset + 156);
    const sum = bytes.subarray(offset, offset + 512).reduce((acc, byte) => acc + byte, 0);
    bytes.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), offset + 148);
    bytes.set(encode(contents), offset + 512);
    offset += blocks[index]! * 512;
  });

  try {
    const request = await startWorker();
    const result = await request({
      type: "open",
      kind: "archive",
      name: "names.tar",
      bytes: bytes.buffer,
    });
    if (result.type !== "archive") throw new Error(`Expected archive, got ${result.type}`);
    const opened: Record<string, string> = {};
    for (const { path } of result.entries) {
      const entry = await request({ type: "entry", path });
      opened[path] = entry.type === "entry" ? new TextDecoder().decode(entry.bytes) : entry.type;
    }
    expect(opened).toEqual(listed);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens a plain TAR whose first member name starts with 0x1F", async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const path = "\x1fhello.txt";
  const contents = encode("hi\n");
  const bytes = new Uint8Array(512 * 2 + 1024);
  bytes.set(encode(path), 0);
  bytes.set(encode("000644 \0"), 100);
  bytes.set(encode(contents.length.toString(8).padStart(11, "0") + "\0"), 124);
  bytes.set(encode("00000000000\0"), 136);
  bytes.fill(32, 148, 156);
  bytes.set(encode("0"), 156);
  bytes.set(encode("ustar\x0000"), 257);
  const sum = bytes.subarray(0, 512).reduce((acc, byte) => acc + byte, 0);
  bytes.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
  bytes.set(contents, 512);

  try {
    const request = await startWorker();
    expect(
      await request({ type: "open", kind: "archive", name: "sample.tar", bytes: bytes.buffer }),
    ).toEqual({
      type: "archive",
      entries: [{ path, size: 3, directory: false, modified: "1970-01-01T00:00:00.000Z" }],
    });
    const entry = await request({ type: "entry", path });
    if (entry.type !== "entry") throw new Error(`Expected entry, got ${entry.type}`);
    expect([...entry.bytes]).toEqual([0x68, 0x69, 0x0a]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("lists and opens a contiguous-file TAR member (typeflag 7) as a file", async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const bytes = new Uint8Array(2048);
  bytes.set(encode("hello.txt"), 0);
  bytes.set(encode("0000644\0"), 100);
  bytes.set(encode("0000000\0"), 108);
  bytes.set(encode("0000000\0"), 116);
  bytes.set(encode("00000000005\0"), 124);
  bytes.set(encode("00000000000\0"), 136);
  bytes.fill(32, 148, 156);
  bytes.set(encode("7"), 156);
  bytes.set(encode("ustar\x0000"), 257);
  const sum = bytes.subarray(0, 512).reduce((acc, byte) => acc + byte, 0);
  bytes.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
  bytes.set(encode("hello"), 512);

  try {
    const request = await startWorker();
    expect(
      await request({ type: "open", kind: "archive", name: "proof.tar", bytes: bytes.buffer }),
    ).toEqual({
      type: "archive",
      entries: [
        { path: "hello.txt", size: 5, directory: false, modified: "1970-01-01T00:00:00.000Z" },
      ],
    });
    const entry = await request({ type: "entry", path: "hello.txt" });
    if (entry.type !== "entry") throw new Error(`Expected entry, got ${entry.type}`);
    expect(new TextDecoder().decode(entry.bytes)).toBe("hello");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens a gzip file made of several members, as `cat a.gz b.gz > c.gz` writes it", async () => {
  const bytes = Buffer.concat([NodeZlib.gzipSync("first\n"), NodeZlib.gzipSync("second\n")]);
  try {
    const request = await startWorker();
    expect(
      await request({
        type: "open",
        kind: "archive",
        name: "joined.gz",
        bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      }),
    ).toEqual({
      type: "archive",
      entries: [{ path: "joined", size: 13, directory: false, modified: null }],
    });
    const entry = await request({ type: "entry", path: "joined" });
    if (entry.type !== "entry") throw new Error(`Expected entry, got ${entry.type}`);
    expect(new TextDecoder().decode(entry.bytes)).toBe("first\nsecond\n");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens joined gzip members when the first one's data holds a gzip header byte run", async () => {
  const bytes = Buffer.concat([
    NodeZlib.gzipSync(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x0a]), { level: 0 }),
    NodeZlib.gzipSync("second\n"),
  ]);
  try {
    const request = await startWorker();
    expect(
      await request({
        type: "open",
        kind: "archive",
        name: "run.gz",
        bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      }),
    ).toEqual({
      type: "archive",
      entries: [{ path: "run", size: 12, directory: false, modified: null }],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("bounds the decodes spent on gzip header byte runs without limiting real members", async () => {
  let decoders = 0;
  vi.stubGlobal(
    "DecompressionStream",
    class extends DecompressionStream {
      constructor(format: CompressionFormat) {
        super(format);
        decoders++;
      }
    },
  );
  const open = async (name: string, bytes: Buffer<ArrayBuffer>) =>
    (await startWorker())({
      type: "open",
      kind: "archive",
      name,
      bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
  try {
    const members = Array.from({ length: 20 }, (_, index) => NodeZlib.gzipSync(`${index}`));
    expect(await open("many.gz", Buffer.concat(members))).toMatchObject({
      type: "archive",
      entries: [{ path: "many", size: 30 }],
    });
    decoders = 0;
    const runs = Buffer.alloc(3000).map((_, index) => [0x1f, 0x8b, 0x08][index % 3]!);
    const crafted = Buffer.concat([NodeZlib.gzipSync(runs, { level: 0 }), members[0]!]);
    expect(await open("crafted.gz", crafted)).toMatchObject({ type: "error" });
    expect(decoders).toBeLessThan(20);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("lists v7 TAR folders, marked only by a trailing slash, as folders", async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  // bsdtar --format=v7 writes folders as plain members whose names end in a slash.
  const entries = [
    { path: "d/", contents: "" },
    { path: "d/sub/", contents: "" },
    { path: "d/sub/f.txt", contents: "hi\n" },
  ];
  const bytes = new Uint8Array(5 * 512 + 1024);
  let offset = 0;
  for (const entry of entries) {
    const contents = encode(entry.contents);
    bytes.set(encode(entry.path), offset);
    bytes.set(encode(contents.length.toString(8).padStart(11, "0") + "\0"), offset + 124);
    bytes.set(encode("00000000000\0"), offset + 136);
    bytes.fill(32, offset + 148, offset + 156);
    bytes.set(encode("0"), offset + 156);
    const sum = bytes.subarray(offset, offset + 512).reduce((acc, byte) => acc + byte, 0);
    bytes.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), offset + 148);
    bytes.set(contents, offset + 512);
    offset += 512 + Math.ceil(contents.length / 512) * 512;
  }

  try {
    const request = await startWorker();
    const result = await request({
      type: "open",
      kind: "archive",
      name: "v7.tar",
      bytes: bytes.buffer,
    });
    if (result.type !== "archive") throw new Error(`Expected archive, got ${result.type}`);
    expect(result.entries.map(({ path, directory }) => ({ path, directory }))).toEqual([
      { path: "d/", directory: true },
      { path: "d/sub/", directory: true },
      { path: "d/sub/f.txt", directory: false },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens TAR members whose header uses a signed-byte checksum", async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  // Old SunOS/BSD tar summed header bytes as signed chars; "é" makes that sum differ.
  const signedTar = (checksumOffset: number) => {
    const bytes = new Uint8Array(2048);
    bytes.set(encode("café.txt"), 0);
    bytes.set(encode("00000000005\0"), 124);
    bytes.set(encode("00000000000\0"), 136);
    bytes.fill(32, 148, 156);
    bytes.set(encode("0"), 156);
    const sum = bytes
      .subarray(0, 512)
      .reduce((acc, byte) => acc + (byte < 128 ? byte : byte - 256), 0);
    bytes.set(encode((sum + checksumOffset).toString(8).padStart(6, "0") + "\0 "), 148);
    bytes.set(encode("hello"), 512);
    return bytes;
  };
  // A blank checksum reads as 0, and these high-bit bytes bring the signed sum to 0 as well.
  const blankChecksum = new Uint8Array(1536);
  blankChecksum.set([0x80, 0x80]);

  try {
    const request = await startWorker();
    const open = (bytes: Uint8Array<ArrayBuffer>) =>
      request({ type: "open", kind: "archive", name: "signed.tar", bytes: bytes.buffer });
    expect(await open(signedTar(0))).toMatchObject({
      type: "archive",
      entries: [{ path: "café.txt", size: 5, directory: false }],
    });
    expect(await open(signedTar(1))).toMatchObject({ type: "error", code: "tar-header-damaged" });
    expect(await open(blankChecksum)).toMatchObject({ type: "error", code: "tar-header-damaged" });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows no date for a ZIP member whose stored date was never set", async () => {
  // Written by Go's archive/zip with no Modified time, which leaves the DOS date and time at 0.
  const goZip =
    "UEsDBBQACAAIAAAAAAAAAAAAAAAAAAAAAAAFAAAAYS50eHQAAgD9/2hpAwBQSwcIrCqT2AkAAAACAAAAUEsBAhQAFAAIAAgAAAAAAKwqk9gJAAAAAgAAAAUAAAAAAAAAAAAAAAAAAAAAAGEudHh0UEsFBgAAAAABAAEAMwAAADwAAAAAAA==";
  try {
    const request = await startWorker();
    expect(
      await request({
        type: "open",
        kind: "archive",
        name: "go.zip",
        bytes: Uint8Array.from(atob(goZip), (char) => char.charCodeAt(0)).buffer,
      }),
    ).toEqual({
      type: "archive",
      entries: [{ path: "a.txt", size: 2, directory: false, modified: null }],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
