import { assert, describe, it } from "@effect/vitest";

import * as HostProcess from "./HostProcess.ts";

describe("HostProcess.resolveElectronNodeExecutable", () => {
  it("resolves the bundled macOS Helper executable when running from a .app bundle", () => {
    const main = "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";
    const helper =
      "/Applications/T3 Code (Beta).app/Contents/Frameworks/T3 Code (Beta) Helper.app/Contents/MacOS/T3 Code (Beta) Helper";

    assert.equal(
      HostProcess.resolveElectronNodeExecutable(main, "darwin", (p) => p === helper),
      helper,
    );
  });

  it("falls back to execPath when the macOS Helper binary does not exist", () => {
    const main = "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";

    assert.equal(
      HostProcess.resolveElectronNodeExecutable(main, "darwin", () => false),
      main,
    );
  });

  it("is idempotent when execPath is already the macOS Helper executable", () => {
    const helper =
      "/Applications/T3 Code (Beta).app/Contents/Frameworks/T3 Code (Beta) Helper.app/Contents/MacOS/T3 Code (Beta) Helper";

    assert.equal(
      HostProcess.resolveElectronNodeExecutable(helper, "darwin", (p) => p === helper),
      helper,
    );
  });

  it("returns execPath unchanged for plain Node binaries and non-macOS platforms", () => {
    assert.equal(
      HostProcess.resolveElectronNodeExecutable("/opt/homebrew/bin/node", "darwin", () => true),
      "/opt/homebrew/bin/node",
    );
    const main = "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";
    assert.equal(
      HostProcess.resolveElectronNodeExecutable(main, "linux", () => true),
      main,
    );
    assert.equal(
      HostProcess.resolveElectronNodeExecutable(main, "win32", () => true),
      main,
    );
  });
});
