// @effect-diagnostics nodeBuiltinImport:off - builds real data homes on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { IN_PLACE_MODE, resolveDataHome } from "@l3tools/shared/dataHome";
import { LEGACY_HOME_DIR_NAME } from "@l3tools/shared/legacyT3";
import type * as Electron from "electron";

import { chooseDesktopDataHome } from "./DesktopDataHomeChoice.ts";

const homes: Array<string> = [];
afterEach(() => {
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

const makeHome = () => {
  const homeDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "l3-desktop-data-"));
  homes.push(homeDirectory);
  const legacyState = NodePath.join(homeDirectory, LEGACY_HOME_DIR_NAME, "userdata");
  NodeFS.mkdirSync(legacyState, { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(legacyState, "statev2.sqlite"));
  db.exec("CREATE TABLE t (id INTEGER)");
  db.close();
  NodeFS.writeFileSync(NodePath.join(legacyState, "server-owner.sqlite"), "");
  const dataHomeInput = { env: {}, homeDirectory };
  const dataHome = resolveDataHome(dataHomeInput);
  assert.isTrue(dataHome.needsChoice);
  return { homeDirectory, legacyState, dataHomeInput, dataHome };
};

/** Answers each dialog in turn and records what it showed. */
const scriptedDialogs = (responses: ReadonlyArray<number>, onShow?: (index: number) => void) => {
  const shown: Array<Electron.MessageBoxOptions> = [];
  return {
    shown,
    showMessageBox: async (options: Electron.MessageBoxOptions) => {
      shown.push(options);
      onShow?.(shown.length - 1);
      const response = responses[shown.length - 1];
      if (response === undefined) throw new Error(`unexpected dialog: ${options.message}`);
      return { response };
    },
  };
};

describe("chooseDesktopDataHome", () => {
  it("offers the four choices and records nothing on Quit", async () => {
    const { dataHome, dataHomeInput } = makeHome();
    const dialogs = scriptedDialogs([3]);
    assert.isFalse(
      await chooseDesktopDataHome({ ...dialogs, dataHome, dataHomeInput, title: "L3" }),
    );
    assert.equal(dialogs.shown[0]?.buttons?.length, 4);
    assert.equal(dialogs.shown[0]?.cancelId, 3);
    assert.isTrue(resolveDataHome(dataHomeInput).needsChoice);
  });

  it("uses the upstream data in place", async () => {
    const { dataHome, dataHomeInput } = makeHome();
    const dialogs = scriptedDialogs([0]);
    assert.isTrue(
      await chooseDesktopDataHome({ ...dialogs, dataHome, dataHomeInput, title: "L3" }),
    );
    assert.deepInclude(resolveDataHome(dataHomeInput), {
      home: dataHome.legacyHome,
      mode: IN_PLACE_MODE,
    });
  });

  it("copies the upstream data", async () => {
    const { dataHome, dataHomeInput } = makeHome();
    const dialogs = scriptedDialogs([1]);
    assert.isTrue(
      await chooseDesktopDataHome({ ...dialogs, dataHome, dataHomeInput, title: "L3" }),
    );
    assert.deepInclude(resolveDataHome(dataHomeInput), { home: dataHome.l3Home, mode: "l3" });
    assert.isTrue(NodeFS.existsSync(NodePath.join(dataHome.l3Home, "userdata", "statev2.sqlite")));
  });

  it("starts fresh", async () => {
    const { dataHome, dataHomeInput } = makeHome();
    const dialogs = scriptedDialogs([2]);
    assert.isTrue(
      await chooseDesktopDataHome({ ...dialogs, dataHome, dataHomeInput, title: "L3" }),
    );
    assert.deepInclude(resolveDataHome(dataHomeInput), { home: dataHome.l3Home, mode: "l3" });
    assert.isFalse(NodeFS.existsSync(NodePath.join(dataHome.l3Home, "userdata")));
  });

  it("asks to quit the upstream app and retries the copy", async () => {
    const { dataHome, dataHomeInput, legacyState } = makeHome();
    const lock = new NodeSqlite.DatabaseSync(NodePath.join(legacyState, "server-owner.sqlite"));
    lock.exec("BEGIN EXCLUSIVE");
    // Copy, then Retry once the upstream server has quit.
    const dialogs = scriptedDialogs([1, 0], (index) => {
      if (index === 1) lock.close();
    });
    assert.isTrue(
      await chooseDesktopDataHome({ ...dialogs, dataHome, dataHomeInput, title: "L3" }),
    );
    assert.equal(dialogs.shown[1]?.type, "warning");
    assert.deepInclude(resolveDataHome(dataHomeInput), { home: dataHome.l3Home, mode: "l3" });
  });

  it("goes back to the choice after a failed copy", async () => {
    const { dataHome, dataHomeInput } = makeHome();
    NodeFS.mkdirSync(NodePath.join(dataHome.l3Home, "userdata"), { recursive: true });
    // Copy fails (L3 data exists), Back, then Quit.
    const dialogs = scriptedDialogs([1, 0, 3]);
    assert.isFalse(
      await chooseDesktopDataHome({ ...dialogs, dataHome, dataHomeInput, title: "L3" }),
    );
    assert.equal(dialogs.shown[1]?.type, "error");
    assert.include(String(dialogs.shown[1]?.detail), "already exists");
  });
});
