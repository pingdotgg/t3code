// check:changed runs the tests beside a changed file. A test elsewhere that reads one by path (readFileSync, new URL)
// wasn't run, and CI found what it would have: a change to dev-electron.mjs failed electron-launcher.test.mjs, which
// runs that file in a VM, in CI first.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import { pathReaderTests } from "./path-readers.fork.mjs";

const ROOT = NodePath.join(import.meta.dirname, "..");

it("a changed file selects the tests that read it by path", () => {
  const selected = pathReaderTests(ROOT, ["apps/desktop/scripts/dev-electron.mjs"]);
  assert.include(selected, "scripts/dev-runner.desktopEnv.fork.test.mjs");
  assert.notInclude(selected, "apps/desktop/scripts/dev-electron.mjs");
});

it("a path that only shares the file's name selects nothing", () => {
  // Joined here, so this file doesn't name the path itself.
  assert.deepEqual(
    pathReaderTests(ROOT, [["fork", "no-such-dir", "dev-electron.mjs"].join("/")]),
    [],
  );
});

it("outside a git checkout, as the Ultra gate's export of the tree is, it selects the same", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "path-readers-"));
  try {
    const scripts = NodePath.join(root, "apps", "desktop", "scripts");
    NodeFS.mkdirSync(scripts, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(scripts, "dev-electron.mjs"), "");
    NodeFS.writeFileSync(
      NodePath.join(scripts, "electron-launcher.test.mjs"),
      'new URL("./dev-electron.mjs", import.meta.url);\n',
    );
    assert.deepEqual(pathReaderTests(root, ["apps/desktop/scripts/dev-electron.mjs"]), [
      "apps/desktop/scripts/electron-launcher.test.mjs",
    ]);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("a path from the root into a dot folder is the root's, not the test's own folder's", () => {
  assert.include(
    pathReaderTests(ROOT, [".github/scripts/ci-changes.cjs"]),
    "scripts/check-changed.test.ts",
  );
});

it("a search git couldn't run is an error, not an empty selection", () => {
  // A folder that isn't there: git can't start in it, checkout or not.
  const missing = NodePath.join(NodeOS.tmpdir(), `path-readers-missing-${process.pid}`);
  assert.throws(() => pathReaderTests(missing, ["apps/x/y.mjs"]), /git grep/);
});
