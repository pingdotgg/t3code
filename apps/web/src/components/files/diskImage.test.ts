// oxlint-disable effecttsgo/node-builtin-import -- a plain test that reads and re-encodes one binary fixture.
import * as NodeBuffer from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import { bytesSource, listDiskImage } from "./diskImage";

// `hdiutil create -fs HFS+ -format UDZO`: Demo.app, an Applications symlink and a dot folder.
const fixture = new Uint8Array(
  NodeFS.readFileSync(new URL("../../../test/fixtures/disk-images/demo.dmg", import.meta.url)),
);

function encodeUtf16Be(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < value.length; i++) view.setUint16(i * 2, value.charCodeAt(i));
  return bytes;
}

/** The fixture's HFS+ volume stored as one raw chunk per sector, so most reads span many chunks. */
function sectorChunkedFixture(renames: ReadonlyArray<readonly [string, string]> = []) {
  const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.length);
  const plistOffset = Number(view.getBigUint64(fixture.length - 512 + 216));
  const plistLength = Number(view.getBigUint64(fixture.length - 512 + 224));
  const plist = new TextDecoder().decode(fixture.subarray(plistOffset, plistOffset + plistLength));
  const encoded = /\(Apple_HFS : \d+\)<\/string>\s*<key>Data<\/key>\s*<data>([^<]*)</.exec(
    plist,
  )![1]!;
  const table = new DataView(new Uint8Array(NodeBuffer.Buffer.from(encoded, "base64")).buffer);
  const sectors = Number(table.getBigUint64(16));
  const volume = new Uint8Array(sectors * 512);
  for (let at = 204; table.getUint32(at) !== 0xffffffff; at += 40) {
    if (table.getUint32(at) !== 0x80000005) continue;
    const offset = Number(table.getBigUint64(24) + table.getBigUint64(at + 24));
    const inflated = NodeZlib.inflateSync(
      fixture.subarray(offset, offset + Number(table.getBigUint64(at + 32))),
    );
    volume.set(inflated, Number(table.getBigUint64(at + 8)) * 512);
  }

  for (const [from, to] of renames) {
    if (from.length !== to.length) throw new Error(`rename must preserve length: ${from} -> ${to}`);
    const source = encodeUtf16Be(from);
    const target = encodeUtf16Be(to);
    let replaced = 0;
    for (let at = 0; at <= volume.length - source.length; at += 2) {
      if (source.every((byte, index) => volume[at + index] === byte)) {
        volume.set(target, at);
        replaced += 1;
      }
    }
    if (replaced === 0) throw new Error(`missing fixture name: ${from}`);
  }

  const mish = new Uint8Array(204 + (sectors + 1) * 40);
  const mishView = new DataView(mish.buffer);
  mish.set(new TextEncoder().encode("mish"));
  mishView.setUint32(200, sectors + 1);
  for (let sector = 0; sector <= sectors; sector++) {
    const at = 204 + sector * 40;
    const stored = sector < sectors;
    mishView.setUint32(at, stored ? 0x00000001 : 0xffffffff);
    mishView.setBigUint64(at + 8, BigInt(sector));
    mishView.setBigUint64(at + 16, stored ? 1n : 0n);
    mishView.setBigUint64(at + 24, BigInt(sector * 512));
    mishView.setBigUint64(at + 32, stored ? 512n : 0n);
  }
  const blkx = new TextEncoder().encode(
    `<plist><dict><key>blkx</key><array><dict><key>Data</key><data>${NodeBuffer.Buffer.from(mish).toString("base64")}</data><key>Name</key><string>disk image (Apple_HFS : 0)</string></dict></array></dict></plist>`,
  );
  const image = new Uint8Array(volume.length + blkx.length + 512);
  image.set(volume);
  image.set(blkx, volume.length);
  image.set(new TextEncoder().encode("koly"), image.length - 512);
  const trailer = new DataView(image.buffer, image.length - 512);
  trailer.setBigUint64(216, BigInt(volume.length));
  trailer.setBigUint64(224, BigInt(blkx.length));
  return image;
}

describe("listDiskImage", () => {
  it.each([
    ["a zlib UDIF image", fixture],
    ["an image stored as one raw chunk per sector", sectorChunkedFixture()],
  ])("lists an HFS+ volume from %s and reads its files", async (_, image) => {
    const listing = await listDiskImage(bytesSource(image));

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

  it("keeps a slash typed in a Finder name inside that name", async () => {
    const listing = await listDiskImage(
      bytesSource(
        sectorChunkedFixture([
          ["Demo 1.0", "Demo 1/0"],
          ["Contents", "Cont/nts"],
          ["readme.txt", "read/e.txt"],
        ]),
      ),
    );

    expect(listing.volume).toBe("Demo 1:0");
    expect(
      listing.entries
        .map(({ path, directory, link }) => ({ path, directory, link }))
        .toSorted((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      { path: ".background", directory: true, link: undefined },
      { path: ".background/read:e.txt", directory: false, link: undefined },
      { path: "Applications", directory: false, link: "/Applications" },
      { path: "Demo.app", directory: true, link: undefined },
      { path: "Demo.app/Cont:nts", directory: true, link: undefined },
      { path: "Demo.app/Cont:nts/Info.plist", directory: false, link: undefined },
      { path: "Demo.app/Cont:nts/MacOS", directory: true, link: undefined },
      { path: "Demo.app/Cont:nts/MacOS/Demo", directory: false, link: undefined },
    ]);
    expect(
      new TextDecoder().decode(await listing.readFile("Demo.app/Cont:nts/MacOS/Demo", 1024)),
    ).toBe("#!/bin/sh\necho demo\n");
  });
});
