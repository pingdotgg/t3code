// @effect-diagnostics nodeBuiltinImport:off - a plain test that reads one binary fixture.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import { type ByteSource, bytesSource, listDiskImage } from "./diskImage";

// `hdiutil create -fs HFS+ -format UDZO`: Demo.app, an Applications symlink and a dot folder.
const fixture = new Uint8Array(
  NodeFS.readFileSync(new URL("../../../test/fixtures/disk-images/demo.dmg", import.meta.url)),
);

function withPartitionName(name: string): Uint8Array<ArrayBuffer> {
  const trailer = fixture.subarray(fixture.length - 512);
  const trailerView = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
  const plistOffset = Number(trailerView.getBigUint64(216));
  const plistLength = Number(trailerView.getBigUint64(224));
  const plist = new TextDecoder()
    .decode(fixture.subarray(plistOffset, plistOffset + plistLength))
    .replaceAll("disk image (Apple_HFS : 4)", name);
  const plistBytes = new TextEncoder().encode(plist);
  const copy = new Uint8Array(plistOffset + plistBytes.length + 512);
  copy.set(fixture.subarray(0, plistOffset), 0);
  copy.set(plistBytes, plistOffset);
  copy.set(trailer, plistOffset + plistBytes.length);
  new DataView(copy.buffer, plistOffset + plistBytes.length, 512).setBigUint64(
    224,
    BigInt(plistBytes.length),
  );
  return copy;
}

function extractHfsVolume(): Uint8Array<ArrayBuffer> {
  const trailer = fixture.subarray(fixture.length - 512);
  const trailerView = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
  const dataForkOffset = Number(trailerView.getBigUint64(24));
  const plistOffset = Number(trailerView.getBigUint64(216));
  const plistLength = Number(trailerView.getBigUint64(224));
  const plist = new TextDecoder().decode(fixture.subarray(plistOffset, plistOffset + plistLength));
  const dict = /<dict>(?:(?!<dict>)[\s\S])*?disk image \(Apple_HFS : 4\)[\s\S]*?<\/dict>/.exec(
    plist,
  )?.[0];
  const base64 = /<key>Data<\/key>\s*<data>([^<]*)<\/data>/.exec(dict ?? "")?.[1] ?? "";
  const table = Buffer.from(base64.replace(/\s+/g, ""), "base64");
  const tableView = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const dataOffset = Number(tableView.getBigUint64(24));
  const count = tableView.getUint32(200);
  const volume = new Uint8Array(Number(tableView.getBigUint64(16)) * 512);
  for (let index = 0; index < count; index++) {
    const at = 204 + index * 40;
    if (tableView.getUint32(at) !== 0x80000005) continue;
    const start = Number(tableView.getBigUint64(at + 8)) * 512;
    const compressedOffset = dataForkOffset + dataOffset + Number(tableView.getBigUint64(at + 24));
    const compressedLength = Number(tableView.getBigUint64(at + 32));
    volume.set(
      NodeZlib.inflateSync(fixture.subarray(compressedOffset, compressedOffset + compressedLength)),
      start,
    );
  }
  return volume;
}

const hfsVolume = extractHfsVolume();

function rawDiskImageSource(
  partitionBytes: number,
  options?: {
    readonly compressedLength?: number;
    readonly truncatedBytes?: number;
    readonly splitAtBytes?: number;
  },
): {
  readonly source: ByteSource;
  readonly bytesRead: () => number;
  readonly reads: () => number;
} {
  const dataStart = 4096;
  const split = options?.splitAtBytes;
  const runs =
    split !== undefined
      ? [
          { start: 0, length: split, compressedOffset: 0, compressedLength: split },
          {
            start: split,
            length: partitionBytes - split,
            compressedOffset: split,
            compressedLength: partitionBytes - split,
          },
        ]
      : [
          {
            start: 0,
            length: partitionBytes,
            compressedOffset: 0,
            compressedLength: options?.compressedLength ?? partitionBytes,
          },
        ];
  const table = new Uint8Array(204 + (runs.length + 1) * 40);
  const tableView = new DataView(table.buffer);
  table.set([0x6d, 0x69, 0x73, 0x68], 0); // "mish"
  tableView.setBigUint64(24, BigInt(dataStart));
  tableView.setUint32(200, runs.length + 1);
  for (const [index, run] of runs.entries()) {
    const at = 204 + index * 40;
    tableView.setUint32(at, 0x00000001);
    tableView.setBigUint64(at + 8, BigInt(run.start / 512));
    tableView.setBigUint64(at + 16, BigInt(run.length / 512));
    tableView.setBigUint64(at + 24, BigInt(run.compressedOffset));
    tableView.setBigUint64(at + 32, BigInt(run.compressedLength));
  }
  const endAt = 204 + runs.length * 40;
  tableView.setUint32(endAt, 0xffffffff);
  tableView.setBigUint64(endAt + 8, BigInt(partitionBytes / 512));

  const plist =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<plist version="1.0"><dict><key>resource-fork</key><dict><key>blkx</key><array>` +
    `<dict><key>Name</key><string>disk image (Apple_HFS : 4)</string>` +
    `<key>Data</key><data>${Buffer.from(table).toString("base64")}</data></dict>` +
    `</array></dict></dict></plist>`;
  const plistBytes = new TextEncoder().encode(plist);
  const plistOffset = dataStart + partitionBytes - (options?.truncatedBytes ?? 0);
  const size = plistOffset + plistBytes.length + 512;
  const trailer = new Uint8Array(512);
  const trailerView = new DataView(trailer.buffer);
  trailer.set([0x6b, 0x6f, 0x6c, 0x79], 0); // "koly"
  trailerView.setBigUint64(24, 0n);
  trailerView.setBigUint64(216, BigInt(plistOffset));
  trailerView.setBigUint64(224, BigInt(plistBytes.length));

  const spans: ReadonlyArray<readonly [number, Uint8Array]> = [
    [dataStart, hfsVolume],
    [plistOffset, plistBytes],
    [size - 512, trailer],
  ];
  let totalRead = 0;
  let readCount = 0;
  return {
    bytesRead: () => totalRead,
    reads: () => readCount,
    source: {
      size,
      async read(offset, length) {
        if (offset < 0 || length < 0 || offset + length > size) throw new Error("out of range");
        totalRead += length;
        readCount += 1;
        const output = new Uint8Array(length);
        const end = offset + length;
        for (const [spanStart, data] of spans) {
          const from = Math.max(offset, spanStart);
          const to = Math.min(end, spanStart + data.length);
          if (from < to) output.set(data.subarray(from - spanStart, to - spanStart), from - offset);
        }
        return output;
      },
    },
  };
}

describe("listDiskImage", () => {
  it("lists an HFS+ volume from a zlib UDIF image and reads its files", async () => {
    const listing = await listDiskImage(bytesSource(fixture));

    expect(listing.volume).toBe("Demo 1.0");
    expect(
      listing.entries
        .map(({ path, directory, link }) => ({ path, directory, link }))
        .toSorted((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      { path: ".background", directory: true, link: undefined },
      { path: ".background/readme.txt", directory: false, link: undefined },
      { path: "Applications", directory: false, link: "/Applications" },
      { path: "Demo.app", directory: true, link: undefined },
      { path: "Demo.app/Contents", directory: true, link: undefined },
      { path: "Demo.app/Contents/Info.plist", directory: false, link: undefined },
      { path: "Demo.app/Contents/MacOS", directory: true, link: undefined },
      { path: "Demo.app/Contents/MacOS/Demo", directory: false, link: undefined },
    ]);
    expect(
      new TextDecoder().decode(await listing.readFile("Demo.app/Contents/MacOS/Demo", 1024)),
    ).toBe("#!/bin/sh\necho demo\n");
  });

  it("skips partitions by their UDIF type, not their volume label", async () => {
    for (const name of [
      "ChatGPT 10 (Apple_HFS : 4)",
      "USB Driver (Apple_HFS : 4)",
      "Embrace 10 (Apple_HFS : 4)",
      "OS Patches (Apple_HFS : 4)",
      "Apple_APFS Guide (Apple_HFS : 4)",
    ]) {
      const listing = await listDiskImage(bytesSource(withPartitionName(name)));
      expect(listing.volume).toBe("Demo 1.0");
    }
    for (const name of [
      "Protective Master Boot Record (MBR : 0)",
      "GPT Header (Primary GPT Header : 1)",
      "Driver Descriptor Map (DDM : -1)",
      "Macintosh (Apple_Driver43 : 2)",
      "Patch Partition (Apple_Patches : 3)",
    ]) {
      await expect(listDiskImage(bytesSource(withPartitionName(name)))).rejects.toMatchObject({
        code: "disk-image-unsupported",
      });
    }
    await expect(
      listDiskImage(bytesSource(withPartitionName("Container (Apple_APFS : 2)"))),
    ).rejects.toMatchObject({ code: "disk-image-apfs" });
  });

  it("reads uncompressed UDRO chunks over 64 MiB by byte range", async () => {
    const partitionBytes = 68 * 1024 * 1024;
    const { source, bytesRead, reads } = rawDiskImageSource(partitionBytes);
    const listing = await listDiskImage(source);

    expect(listing.volume).toBe("Demo 1.0");
    expect(listing.entries).toHaveLength(8);
    expect(reads()).toBe(6);
    expect(
      new TextDecoder().decode(await listing.readFile("Demo.app/Contents/MacOS/Demo", 1024)),
    ).toBe("#!/bin/sh\necho demo\n");
    expect(bytesRead()).toBeLessThan(1024 * 1024);

    // Adjacent contiguous raw runs crossing the catalog B-tree coalesce into one range read.
    const split = rawDiskImageSource(partitionBytes, { splitAtBytes: 1024 * 1024 });
    const splitListing = await listDiskImage(split.source);
    expect(splitListing.volume).toBe("Demo 1.0");
    expect(split.reads()).toBe(6);

    const mismatched = rawDiskImageSource(partitionBytes, {
      compressedLength: partitionBytes - 512,
    });
    await expect(listDiskImage(mismatched.source)).rejects.toMatchObject({
      code: "disk-image-damaged",
    });

    const truncated = rawDiskImageSource(partitionBytes, { truncatedBytes: 1024 * 1024 });
    await expect(listDiskImage(truncated.source)).rejects.toMatchObject({
      code: "disk-image-damaged",
    });
  });
});
