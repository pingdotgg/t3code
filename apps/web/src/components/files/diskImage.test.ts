// @effect-diagnostics nodeBuiltinImport:off - a plain test that reads one binary fixture.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { bytesSource, listDiskImage } from "./diskImage";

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

  it("matches UDIF partition types rather than volume labels when skipping metadata partitions", async () => {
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

    for (const metadataName of [
      "Protective Master Boot Record (MBR : 0)",
      "GPT Header (Primary GPT Header : 1)",
      "Driver Descriptor Map (DDM : 0)",
      "Apple (Apple_partition_map : 1)",
      "Macintosh (Apple_Driver43 : 2)",
      "Patch Partition (Apple_Patches : 3)",
      " (Apple_Free : 3)",
    ]) {
      await expect(
        listDiskImage(bytesSource(withPartitionName(metadataName))),
      ).rejects.toMatchObject({ code: "disk-image-unsupported" });
    }

    await expect(
      listDiskImage(bytesSource(withPartitionName("Container (Apple_APFS : 2)"))),
    ).rejects.toMatchObject({ code: "disk-image-apfs" });
  });
});
