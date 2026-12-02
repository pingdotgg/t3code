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

it("reads a legacy Latin-1 TAR's names as Latin-1 without merging members", async () => {
  // GNU tar stores a name's bytes as they are: "café.txt" from a Latin-1 system has the single
  // byte 0xE9, while C3 A9 in the same archive (in a header or a PAX path) is "Ã©".
  const encode = (value: string) => new TextEncoder().encode(value);
  const latin1 = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));
  const tar = (members: { name: Uint8Array; type?: string; contents: Uint8Array }[]) => {
    const blocks = members.map(({ name, type = "0", contents }) => {
      const block = new Uint8Array(512 + Math.ceil(contents.length / 512) * 512);
      block.set(name);
      block.set(encode(contents.length.toString(8).padStart(11, "0") + "\0"), 124);
      block.set(encode("00000000000\0"), 136);
      block.fill(32, 148, 156);
      block.set(encode(type), 156);
      const sum = block.subarray(0, 512).reduce((acc, byte) => acc + byte, 0);
      block.set(encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
      block.set(contents, 512);
      return block;
    });
    const bytes = new Uint8Array(blocks.reduce((total, block) => total + block.length, 1024));
    blocks.reduce((offset, block) => (bytes.set(block, offset), offset + block.length), 0);
    return bytes;
  };
  const pax = (path: string) => {
    const record = ` path=${path}\n`;
    const length = encode(record).length;
    const digits = String(length + String(length).length).length;
    return encode(`${length + digits}${record}`);
  };
  const cut = (value: string) => encode(value).subarray(0, 100);
  const accents = "é".repeat(60);
  const cases = [
    {
      members: [
        { name: latin1("café.txt"), contents: encode("ONE") },
        { name: latin1("cafÃ©.txt"), contents: encode("TWO") },
      ],
      paths: ["café.txt", "cafÃ©.txt"],
    },
    {
      members: [
        { name: latin1("café.txt"), contents: encode("ONE") },
        { name: encode("pax"), type: "x", contents: pax("café.txt") },
        { name: encode("placeholder"), contents: encode("TWO") },
      ],
      paths: ["café.txt", "cafÃ©.txt"],
    },
    // Read as Latin-1, this UTF-8 long name is 1,208 characters: over the limit, but only once
    // respelled.
    {
      members: [
        { name: latin1("café.txt"), contents: encode("ONE") },
        {
          name: encode("././@LongLink"),
          type: "L",
          contents: encode(`${"é/".repeat(400)}file.txt\0`),
        },
        { name: encode("placeholder"), contents: encode("TWO") },
      ],
      paths: ["café.txt", `${"Ã©/".repeat(400)}file.txt`],
    },
    // A modern UTF-8 archive: tar cuts the placeholder names at byte 100, mid-character.
    {
      members: [
        { name: cut(`./PaxHeaders/${accents}.txt`), type: "x", contents: pax(`./${accents}.txt`) },
        { name: cut(`./${accents}.txt`), contents: encode("ONE") },
      ],
      paths: [`./${accents}.txt`],
    },
  ];

  try {
    const request = await startWorker();
    for (const { members, paths } of cases) {
      const result = await request({
        type: "open",
        kind: "archive",
        name: "old.tar",
        bytes: tar(members).buffer,
      });
      if (result.type !== "archive") throw new Error(`Expected archive, got ${result.type}`);
      expect(result.entries.map(({ path }) => path)).toEqual(paths);
      const contents = await Promise.all(
        result.entries.map(async ({ path }) => {
          const entry = await request({ type: "entry", path });
          if (entry.type !== "entry") throw new Error(`Expected entry, got ${entry.type}`);
          return new TextDecoder().decode(entry.bytes);
        }),
      );
      expect(contents).toEqual(["ONE", "TWO"].slice(0, paths.length));
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
