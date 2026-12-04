// @effect-diagnostics nodeBuiltinImport:off - a plain test that reads one binary fixture.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import { bytesSource, listDiskImage } from "./diskImage";

// `hdiutil create -fs HFS+ -format UDZO`: Demo.app, an Applications symlink and a dot folder.
const fixture = new Uint8Array(
  NodeFS.readFileSync(new URL("../../../test/fixtures/disk-images/demo.dmg", import.meta.url)),
);

function withPlist(
  edit: (plist: string) => string,
  image: Uint8Array = fixture,
): Uint8Array<ArrayBuffer> {
  const trailer = image.subarray(image.length - 512);
  const trailerView = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
  const plistOffset = Number(trailerView.getBigUint64(216));
  const plistLength = Number(trailerView.getBigUint64(224));
  const plist = edit(
    new TextDecoder().decode(image.subarray(plistOffset, plistOffset + plistLength)),
  );
  const plistBytes = new TextEncoder().encode(plist);
  const copy = new Uint8Array(plistOffset + plistBytes.length + 512);
  copy.set(image.subarray(0, plistOffset), 0);
  copy.set(plistBytes, plistOffset);
  copy.set(trailer, plistOffset + plistBytes.length);
  new DataView(copy.buffer, plistOffset + plistBytes.length, 512).setBigUint64(
    224,
    BigInt(plistBytes.length),
  );
  return copy;
}

const withPartitionName = (name: string) =>
  withPlist((plist) => plist.replaceAll("disk image (Apple_HFS : 4)", name));

/** A 4-sector partition stored as one bzip2 chunk, which the reader does not decompress. */
function bzip2BlockTable(): string {
  const table = new Uint8Array(204 + 2 * 40);
  const view = new DataView(table.buffer);
  table.set(new TextEncoder().encode("mish"), 0);
  view.setUint32(200, 2);
  view.setUint32(204, 0x80000006);
  view.setBigUint64(204 + 16, 4n);
  view.setBigUint64(204 + 32, 16n);
  view.setUint32(244, 0xffffffff);
  return btoa(String.fromCharCode(...table));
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
      "DDM Backup",
      "GPT Backup",
      "MBR Archive",
      "Driver Disk",
      "OS Patches",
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

  it("keeps looking for a volume after a partition it cannot read", async () => {
    const withUnreadableFirst = (volumeName: string) =>
      withPlist((plist) =>
        plist
          .replaceAll("disk image (Apple_HFS : 4)", volumeName)
          .replace(
            /(<key>blkx<\/key>\s*<array>)/,
            `$1<dict><key>CFName</key><string>DDM</string><key>Data</key><data>${bzip2BlockTable()}</data></dict>`,
          ),
      );

    const listing = await listDiskImage(bytesSource(withUnreadableFirst("disk image")));
    expect(listing.volume).toBe("Demo 1.0");
    await expect(
      listDiskImage(bytesSource(withUnreadableFirst("free (Apple_Free : 4)"))),
    ).rejects.toMatchObject({ code: "disk-image-compression-unsupported" });
  });

  it("keeps looking for a volume after an empty one", async () => {
    // GPT image: an empty HFS+ volume, then demo.dmg's volume.
    const image = new Uint8Array(
      NodeFS.readFileSync(
        new URL("../../../test/fixtures/disk-images/empty-first-volume.dmg", import.meta.url),
      ),
    );
    const listing = await listDiskImage(bytesSource(image));
    expect(listing.volume).toBe("Demo 1.0");
    expect(listing.entries.map(({ path }) => path)).toContain("Demo.app/Contents/MacOS/Demo");
    await expect(
      listDiskImage(
        bytesSource(
          withPlist(
            (plist) => plist.replaceAll("Demo (Apple_HFS : 2)", "Demo (Apple_Free : 2)"),
            image,
          ),
        ),
      ),
    ).rejects.toMatchObject({
      code: "archive-empty",
    });
  });

  it("keeps looking for a volume after a catalog it cannot read", async () => {
    const image = NodeFS.readFileSync(
      new URL("../../../test/fixtures/disk-images/empty-first-volume.dmg", import.meta.url),
    );
    // Rewrites the empty volume with its catalog's B-tree node size zeroed.
    const trailer = Buffer.from(image.subarray(-512));
    const plistOffset = Number(trailer.readBigUInt64BE(216));
    const plist = image.toString("utf8", plistOffset, image.length - 512);
    const data = /<string>Empty \(Apple_HFS : 1\)<\/string>\s*<key>Data<\/key><data>([^<]+)</.exec(
      plist,
    )![1]!;
    const table = Buffer.from(data, "base64");
    const start = Number(table.readBigUInt64BE(228));
    const volume = NodeZlib.inflateSync(
      image.subarray(start, start + Number(table.readBigUInt64BE(236))),
    );
    const blockSize = volume.readUInt32BE(1024 + 40);
    volume.writeUInt16BE(0, volume.readUInt32BE(1024 + 272 + 16) * blockSize + 32);
    const compressed = NodeZlib.deflateSync(volume);
    table.writeBigUInt64BE(BigInt(plistOffset), 228);
    table.writeBigUInt64BE(BigInt(compressed.length), 236);
    const metadata = Buffer.from(plist.replace(data, table.toString("base64")));
    trailer.writeBigUInt64BE(BigInt(plistOffset + compressed.length), 216);
    trailer.writeBigUInt64BE(BigInt(metadata.length), 224);
    const damagedImage = new Uint8Array(
      Buffer.concat([image.subarray(0, plistOffset), compressed, metadata, trailer]),
    );

    const listing = await listDiskImage(bytesSource(damagedImage));
    expect(listing.volume).toBe("Demo 1.0");
    expect(listing.entries.map(({ path }) => path)).toContain("Demo.app/Contents/MacOS/Demo");
    await expect(
      listDiskImage(
        bytesSource(
          withPlist(
            (text) => text.replaceAll("Demo (Apple_HFS : 2)", "Demo (Apple_Free : 2)"),
            damagedImage,
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: "disk-image-damaged" });
  });
});
