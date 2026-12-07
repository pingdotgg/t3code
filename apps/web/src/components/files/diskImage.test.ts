// @effect-diagnostics nodeBuiltinImport:off - a plain test that reads one binary fixture.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { bytesSource, listDiskImage } from "./diskImage";

// `hdiutil create -fs HFS+ -format UDZO`: Demo.app, an Applications symlink and a dot folder.
const fixture = new Uint8Array(
  NodeFS.readFileSync(new URL("../../../test/fixtures/disk-images/demo.dmg", import.meta.url)),
);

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

  it("keeps a slash typed in a Finder name inside that name", async () => {
    // `hdiutil create -fs HFS+ -format UDZO` of "1:2 notes.txt" and "Notes 12:05/a.txt"; Finder
    // shows the colon as a slash, and HFS+ stores it that way in the catalog.
    const listing = await listDiskImage(
      bytesSource(
        new Uint8Array(
          NodeFS.readFileSync(
            new URL("../../../test/fixtures/disk-images/slash-in-name.dmg", import.meta.url),
          ),
        ),
      ),
    );

    expect(
      listing.entries
        .map(({ path, directory }) => ({ path, directory }))
        .toSorted((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      { path: "1:2 notes.txt", directory: false },
      { path: "Notes 12:05", directory: true },
      { path: "Notes 12:05/a.txt", directory: false },
    ]);
    expect(new TextDecoder().decode(await listing.readFile("1:2 notes.txt", 1024))).toBe("half\n");
  });
});
