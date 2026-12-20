import { describe, expect, it } from "vite-plus/test";

import { readOfficeEncryptedStreams } from "./officeEncryptedStreams";

const SECTOR = 512;
const STREAM_SECTORS = 8;
const FREE = 0xffffffff;
const END_OF_CHAIN = 0xfffffffe;

// Version 3 container: FAT in sector 0, directory in sector 1, then two 4 KiB streams.
function version3Container(sizeHighBits: number) {
  const sectors = 2 + STREAM_SECTORS * 2;
  const bytes = new ArrayBuffer(SECTOR * (sectors + 1));
  const view = new DataView(bytes);
  view.setUint32(0, 0xd0cf11e0);
  view.setUint32(4, 0xa1b11ae1);
  view.setUint16(26, 3, true);
  view.setUint16(28, 0xfffe, true);
  view.setUint16(30, 9, true);
  view.setUint16(32, 6, true);
  view.setUint32(44, 1, true);
  view.setUint32(48, 1, true);
  view.setUint32(56, 4096, true);
  view.setUint32(60, END_OF_CHAIN, true);
  view.setUint32(68, END_OF_CHAIN, true);
  for (let offset = 76; offset < SECTOR; offset += 4) view.setUint32(offset, FREE, true);
  view.setUint32(76, 0, true);

  const fat = SECTOR;
  for (let id = 0; id < SECTOR / 4; id++) view.setUint32(fat + id * 4, FREE, true);
  view.setUint32(fat, 0xfffffffd, true);
  view.setUint32(fat + 4, END_OF_CHAIN, true);
  for (let id = 2; id < sectors; id++) {
    const last = (id - 1) % STREAM_SECTORS === 0;
    view.setUint32(fat + id * 4, last ? END_OF_CHAIN : id + 1, true);
  }

  const directory = SECTOR * 2;
  function entry(index: number, name: string, type: number, start: number, size: number) {
    const offset = directory + index * 128;
    for (let i = 0; i < name.length; i++) view.setUint16(offset + i * 2, name.charCodeAt(i), true);
    view.setUint16(offset + 64, (name.length + 1) * 2, true);
    view.setUint8(offset + 66, type);
    view.setUint32(offset + 68, FREE, true);
    view.setUint32(offset + 72, FREE, true);
    view.setUint32(offset + 76, FREE, true);
    view.setUint32(offset + 116, start, true);
    view.setUint32(offset + 120, size, true);
    view.setUint32(offset + 124, sizeHighBits, true);
  }
  entry(0, "Root Entry", 5, END_OF_CHAIN, 0);
  view.setUint32(directory + 76, 1, true);
  entry(1, "EncryptionInfo", 2, 2, 4096);
  view.setUint32(directory + 128 + 72, 2, true);
  entry(2, "EncryptedPackage", 2, 2 + STREAM_SECTORS, 4096);
  new Uint8Array(bytes, SECTOR * 3, 4096).fill(1);
  new Uint8Array(bytes, SECTOR * (3 + STREAM_SECTORS), 4096).fill(2);
  return bytes;
}

describe("readOfficeEncryptedStreams", () => {
  it("ignores the upper 32 stream-size bits in version 3 containers", () => {
    const streams = readOfficeEncryptedStreams(version3Container(0xdeadbeef));

    expect(streams.info).toEqual(new Uint8Array(4096).fill(1));
    expect(streams.package).toEqual(new Uint8Array(4096).fill(2));
  });
});
