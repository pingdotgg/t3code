import * as NodeZlib from "node:zlib";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runPromise, test, WEB } from "./t3.ts";

async function diskImage() {
  const image = await runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* path.fromFileUrl(
        new URL("../../apps/web/test/fixtures/disk-images/empty-first-volume.dmg", import.meta.url),
      );
      return Buffer.from(yield* fs.readFile(fixture));
    }),
  );
  const trailer = Buffer.from(image.subarray(-512));
  const plistOffset = Number(trailer.readBigUInt64BE(216));
  const plist = image.toString("utf8", plistOffset, image.length - 512);
  const match =
    /<key>CFName<\/key><string>Empty \(Apple_HFS : 1\)<\/string>\s*<key>Data<\/key><data>([^<]+)<\/data>/.exec(
      plist,
    )!;
  const table = Buffer.from(match[1]!, "base64");
  const start = Number(table.readBigUInt64BE(228));
  const length = Number(table.readBigUInt64BE(236));
  const firstVolume = NodeZlib.inflateSync(image.subarray(start, start + length));
  const volumeHeader = 1024;
  const blockSize = firstVolume.readUInt32BE(volumeHeader + 40);
  const catalogBlock = firstVolume.readUInt32BE(volumeHeader + 272 + 16);
  // Only the catalog's B-tree node size is damaged. The volume header and extents still open.
  firstVolume.writeUInt16BE(0, catalogBlock * blockSize + 32);
  const damagedVolume = NodeZlib.deflateSync(firstVolume);
  table.writeBigUInt64BE(BigInt(plistOffset), 228);
  table.writeBigUInt64BE(BigInt(damagedVolume.length), 236);
  const metadata = Buffer.from(plist.replace(match[1]!, table.toString("base64")));
  trailer.writeBigUInt64BE(BigInt(plistOffset + damagedVolume.length), 32);
  trailer.writeBigUInt64BE(BigInt(plistOffset + damagedVolume.length), 216);
  trailer.writeBigUInt64BE(BigInt(metadata.length), 224);
  return Buffer.concat([image.subarray(0, plistOffset), damagedVolume, metadata, trailer]);
}

test(
  "A disk image preview still opens a readable volume after an unreadable catalog",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo", { "installer.dmg": await diskImage() });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("installer.dmg");
    await screen.getByRole("option", "installer.dmg", { exact: false }).tap();
    const result = screen.getByText(/^(Demo\.app|This disk image is damaged\.)$/);
    await result.waitFor({ timeout: 120_000 });
    try {
      expect(await result.textContent()).toBe("Demo.app");
    } finally {
      await app.screenshot("disk-image-with-unreadable-first-catalog");
    }
  },
);
