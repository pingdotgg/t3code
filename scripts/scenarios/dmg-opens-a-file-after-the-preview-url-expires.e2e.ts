import * as NodeZlib from "node:zlib";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runPromise, test, WEB } from "./t3.ts";

async function diskWithAnUncachedMember() {
  const image = await runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* path.fromFileUrl(
        new URL("../../apps/web/test/fixtures/disk-images/demo.dmg", import.meta.url),
      );
      return Buffer.from(yield* fs.readFile(fixture));
    }),
  );
  const trailer = Buffer.from(image.subarray(-512));
  const plistOffset = Number(trailer.readBigUInt64BE(216));
  const plist = image.toString("utf8", plistOffset, image.length - 512);
  const match =
    /<key>CFName<\/key>\s*<string>disk image \(Apple_HFS : 4\)<\/string>\s*<key>Data<\/key>\s*<data>([^<]+)<\/data>/.exec(
      plist,
    )!;
  const table = Buffer.from(match[1]!, "base64");
  const runSize = 40;
  const splitRun = 204 + 3 * runSize;
  const start = Number(table.readBigUInt64BE(splitRun + 24));
  const length = Number(table.readBigUInt64BE(splitRun + 32));
  const original = NodeZlib.inflateSync(image.subarray(start, start + length));
  // The final eight sectors hold readme.txt. Give them a run separate from Applications.
  const readmeStart = original.length - 8 * 512;
  const preceding = NodeZlib.deflateSync(original.subarray(0, readmeStart));
  const readme = NodeZlib.deflateSync(original.subarray(readmeStart));
  const part = (startSector: bigint, sectors: bigint, offset: number, stored: Buffer) => {
    const run = Buffer.alloc(runSize);
    run.writeUInt32BE(0x80000005);
    run.writeBigUInt64BE(startSector, 8);
    run.writeBigUInt64BE(sectors, 16);
    run.writeBigUInt64BE(BigInt(offset), 24);
    run.writeBigUInt64BE(BigInt(stored.length), 32);
    return run;
  };
  const sector = table.readBigUInt64BE(splitRun + 8);
  const expanded = Buffer.concat([
    table.subarray(0, splitRun),
    part(sector, 24n, plistOffset, preceding),
    part(sector + 24n, 8n, plistOffset + preceding.length, readme),
    table.subarray(splitRun + runSize),
  ]);
  expanded.writeUInt32BE(table.readUInt32BE(200) + 1, 200);
  const metadata = Buffer.from(plist.replace(match[1]!, expanded.toString("base64")));
  const storedEnd = plistOffset + preceding.length + readme.length;
  trailer.writeBigUInt64BE(BigInt(storedEnd), 32);
  trailer.writeBigUInt64BE(BigInt(storedEnd), 216);
  trailer.writeBigUInt64BE(BigInt(metadata.length), 224);
  return Buffer.concat([image.subarray(0, plistOffset), preceding, readme, metadata, trailer]);
}

test(
  "The disk image preview can open an unread member after its original URL expires",
  WEB,
  async ({ t3, app, browser, screen }) => {
    let firstAsset: string | undefined;
    let expired = false;
    await browser.route(/\/api\/assets\//, (route) => {
      const url = route.request.url;
      if (route.request.headers.range === "bytes=-512") firstAsset ??= url;
      // Model the expired grant while allowing real requests with a freshly minted URL.
      if (expired && url === firstAsset) return route.fulfill({ status: 404, body: "Not Found" });
      return route.continue();
    });

    await t3.project("demo", { "installer.dmg": await diskWithAnUncachedMember() });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("installer.dmg");
    await screen.getByRole("option", "installer.dmg", { exact: false }).tap();
    await screen.getByRole("button", ".background", { exact: true }).tap({ timeout: 120_000 });
    const readme = screen.getByRole("button", "readme.txt", { exact: true });
    await readme.waitFor();
    expired = true;
    await readme.tap();

    const result = screen.getByText(
      /^(background|The file could not be loaded\. Close it and try again\.)$/,
    );
    await result.waitFor({ timeout: 120_000 });
    try {
      expect(await result.textContent()).toBe("background");
    } finally {
      await app.screenshot("disk-image-member-after-url-expiry");
    }
  },
);
