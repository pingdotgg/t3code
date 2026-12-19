import { assert, describe, it } from "vite-plus/test";

import {
  decideTakeover,
  devBackendPattern,
  isVerifiedRunner,
  parseRunnerRecord,
} from "./dev-runner-guards.mjs";

const desktopDir = "/work/a/apps/desktop";
const runner = { command: "node scripts/dev-electron.mjs", cwd: desktopDir };

describe("runner record", () => {
  it("accepts a pid and rejects malformed or unsafe records", () => {
    assert.deepEqual(parseRunnerRecord('{"pid": 4242}'), { pid: 4242 });
    for (const text of ["", "not json", "{}", '{"pid":"7"}', '{"pid":1}', '{"pid":-3}']) {
      assert.isNull(parseRunnerRecord(text));
    }
  });
});

describe("takeover decision", () => {
  const decide = (overrides) =>
    decideTakeover({
      record: { pid: 100 },
      selfPid: 200,
      processInfo: runner,
      desktopDir,
      ...overrides,
    });

  it("stops a live runner from the same checkout", () => {
    assert.deepEqual(decide({}), { action: "stop", pid: 100 });
  });

  it("does nothing without a record, for a dead pid, or for itself", () => {
    assert.deepEqual(decide({ record: null }), { action: "none" });
    assert.deepEqual(decide({ processInfo: null }), { action: "none" });
    assert.deepEqual(decide({ selfPid: 100 }), { action: "none" });
  });

  it("treats a pid reused by another process as a stale record", () => {
    assert.deepEqual(decide({ processInfo: { command: "sleep 30", cwd: desktopDir } }), {
      action: "stale",
      pid: 100,
    });
    assert.deepEqual(decide({ processInfo: { ...runner, cwd: "/work/b/apps/desktop" } }), {
      action: "stale",
      pid: 100,
    });
  });

  it("will not stop or replace a runner whose working directory is unknown", () => {
    assert.deepEqual(decide({ processInfo: { ...runner, cwd: null } }), {
      action: "unverifiable",
      pid: 100,
    });
    assert.isFalse(isVerifiedRunner({ ...runner, cwd: null }, desktopDir));
  });

  it("matches the runner by its node entry script, not by a substring", () => {
    const at = (command) => isVerifiedRunner({ command, cwd: desktopDir }, desktopDir);
    assert.isTrue(at("/usr/local/bin/node --enable-source-maps scripts/dev-electron.mjs"));
    assert.isFalse(at("tail -f scripts/dev-electron.mjs"));
    assert.isFalse(at("node scripts/dev-electron.mjs.bak"));
  });
});

describe("dev process patterns", () => {
  const matches = (pattern, command) => new RegExp(pattern).test(command);
  const electron =
    "/work/a/apps/desktop/.electron-runtime/T3 Code (Dev).app/Contents/MacOS/Electron";

  it("matches the orphaned backend of this checkout only", () => {
    const pattern = devBackendPattern(desktopDir);
    assert.isTrue(
      matches(pattern, `${electron} /work/a/apps/server/dist/bin.mjs --bootstrap-fd 3`),
    );
    assert.isFalse(
      matches(pattern, `${electron} /work/b/apps/server/dist/bin.mjs --bootstrap-fd 3`),
    );
    assert.isFalse(matches(pattern, "node /work/a/apps/server/dist/bin.mjs serve"));
  });
});
