// @effect-diagnostics nodeBuiltinImport:off - a plain test that reads one binary fixture.
import * as NodeFS from "node:fs";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { bytesSource, httpByteSource, listDiskImage } from "./diskImage";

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
});

describe("httpByteSource", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Serves ranges from the URLs in `live`; others answer 404 like an expired grant. */
  function serve(live: Map<string, Uint8Array<ArrayBuffer>>) {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requested.push(url);
      const fixture = live.get(url);
      if (!fixture) return new Response("Not Found", { status: 404 });
      const range = /^bytes=(\d*)-(\d*)$/.exec(new Headers(init.headers).get("range") ?? "")!;
      const start = range[1] ? Number(range[1]) : fixture.length - Number(range[2]);
      const end = range[1] ? Number(range[2]) + 1 : fixture.length;
      return new Response(fixture.slice(start, end), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end - 1}/${fixture.length}` },
      });
    });
    return requested;
  }

  it("reads from a renewed URL once the original expires", async () => {
    const live = new Map([["/original", fixture]]);
    const requested = serve(live);
    const renew = vi.fn(async () => {
      live.set("/renewed", fixture);
      return "/renewed";
    });
    const changed = vi.fn();
    const source = await httpByteSource("/original", 1024, { renew, changed });
    expect(renew).not.toHaveBeenCalled();

    live.delete("/original");
    expect(await source.read(0, 16)).toEqual(fixture.slice(0, 16));
    expect(await source.read(16, 16)).toEqual(fixture.slice(16, 32));
    expect(renew).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    expect(requested).toEqual(["/original", "/original", "/renewed", "/renewed", "/renewed"]);
  });

  it("refuses a renewed URL that serves a different disk image", async () => {
    const rebuilt = withPartitionName("Rebuilt (Apple_HFS : 4)");
    const sameSize = fixture.slice();
    sameSize[sameSize.length - 512 + 100] = (sameSize[sameSize.length - 512 + 100]! + 1) % 256;
    for (const replacement of [rebuilt, sameSize]) {
      const live = new Map([["/original", fixture]]);
      serve(live);
      const changed = vi.fn();
      const renew = async () => {
        live.set("/renewed", replacement);
        return "/renewed";
      };
      const source = await httpByteSource("/original", 1024, { renew, changed });
      live.delete("/original");
      await expect(source.read(0, 16)).rejects.toMatchObject({ code: "file-load-failed" });
      expect(changed).toHaveBeenCalledTimes(1);
    }
  });

  it("fails a read when no fresh URL can be minted", async () => {
    const live = new Map([["/original", fixture]]);
    serve(live);
    const changed = vi.fn();
    const source = await httpByteSource("/original", 1024, { renew: async () => null, changed });
    live.delete("/original");
    await expect(source.read(0, 16)).rejects.toMatchObject({ code: "file-load-failed" });
    expect(changed).not.toHaveBeenCalled();
  });
});
