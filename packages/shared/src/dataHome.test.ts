// @effect-diagnostics nodeBuiltinImport:off - builds real data homes and SQLite files on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  DataHomeError,
  IN_PLACE_MODE,
  copyLegacyHome,
  dataModeOf,
  dataSourcePath,
  resolveDataHome,
  settleDataHome,
  useLegacyInPlace,
  useOwnHome,
} from "./dataHome.ts";
import { LEGACY_HOME_DIR_NAME, LEGACY_HOME_ENV } from "./legacyT3.ts";

const copyHooks = vi.hoisted(() => [] as Array<(source: string) => void>);
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: (...args: Parameters<typeof actual.copyFile>) => {
      for (const hook of copyHooks) hook(String(args[0]));
      return actual.copyFile(...args);
    },
  };
});

const isRoot = process.getuid?.() === 0;
const cleanups: Array<() => void> = [];
afterEach(() => {
  copyHooks.length = 0;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const makeHome = () => {
  const homeDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "l3-data-home-"));
  cleanups.push(() => {
    chmodTree(homeDirectory, 0o700, 0o600);
    NodeFS.rmSync(homeDirectory, { recursive: true, force: true });
  });
  return {
    homeDirectory,
    input: { env: {}, homeDirectory },
    l3Home: NodePath.join(homeDirectory, ".l3"),
    legacyHome: NodePath.join(homeDirectory, LEGACY_HOME_DIR_NAME),
  };
};

const write = (path: string, contents: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, contents);
};

function chmodTree(root: string, directoryMode: number, fileMode: number) {
  if (!NodeFS.existsSync(root)) return;
  const stat = NodeFS.lstatSync(root);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    NodeFS.chmodSync(root, 0o700);
    for (const entry of NodeFS.readdirSync(root)) {
      chmodTree(NodePath.join(root, entry), directoryMode, fileMode);
    }
    NodeFS.chmodSync(root, directoryMode);
    return;
  }
  NodeFS.chmodSync(root, fileMode);
}

/** Clears every write bit, keeping each file's other bits (a 0600 secret becomes 0400). */
function makeReadOnly(root: string) {
  const stat = NodeFS.lstatSync(root);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const entry of NodeFS.readdirSync(root)) makeReadOnly(NodePath.join(root, entry));
  }
  NodeFS.chmodSync(root, stat.mode & 0o7555);
}

/** A WAL database whose newest rows exist only in the -wal file. */
const writeWalDatabase = (stateDir: string) => {
  const build = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "l3-data-home-db-"));
  cleanups.push(() => NodeFS.rmSync(build, { recursive: true, force: true }));
  const databasePath = NodePath.join(build, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(databasePath);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE threads (id TEXT PRIMARY KEY);");
  db.exec("INSERT INTO threads VALUES ('checkpointed')");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");
  db.exec("INSERT INTO threads VALUES ('wal-1'); INSERT INTO threads VALUES ('wal-2');");
  // Snapshot the files while the writer is open, so closing cannot checkpoint them.
  NodeFS.mkdirSync(stateDir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    NodeFS.copyFileSync(
      `${databasePath}${suffix}`,
      NodePath.join(stateDir, `statev2.sqlite${suffix}`),
    );
  }
  db.close();
};

const readThreadIds = (databasePath: string) => {
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    return db
      .prepare("SELECT id FROM threads ORDER BY id")
      .all()
      .map((row) => String(row.id));
  } finally {
    db.close();
  }
};

const buildLegacyHome = (legacyHome: string) => {
  const state = NodePath.join(legacyHome, "userdata");
  writeWalDatabase(state);
  write(NodePath.join(state, "server-owner.sqlite"), "");
  write(NodePath.join(state, "settings.json"), '{"theme":"grove"}\n');
  write(NodePath.join(state, "keybindings.json"), "[]\n");
  write(NodePath.join(state, "environment-id"), "env-1\n");
  write(NodePath.join(state, "themes", "mine.json"), "{}\n");
  write(NodePath.join(state, "attachments", "a", "image.png"), "png");
  write(NodePath.join(state, "secrets", "token"), "secret");
  NodeFS.chmodSync(NodePath.join(state, "secrets", "token"), 0o600);
  write(NodePath.join(legacyHome, "workflows", "flow.ts"), "export {}\n");
  // Runtime state that must stay behind.
  write(NodePath.join(state, "server-runtime.json"), "{}");
  write(NodePath.join(state, "anonymous-id"), "anon");
  write(NodePath.join(state, "logs", "server.log"), "log");
  write(NodePath.join(state, "browser-artifacts", "x"), "x");
  for (const dir of ["caches", "runtime", "ssh-launch", "dev", "worktrees"]) {
    write(NodePath.join(legacyHome, dir, "marker"), dir);
  }
};

/** Path, type, size, mtime, mode and sha256 of everything under a directory. */
const snapshot = (root: string) => {
  const entries: Array<string> = [];
  const visit = (path: string) => {
    const stat = NodeFS.lstatSync(path);
    const relative = NodePath.relative(root, path) || ".";
    if (stat.isDirectory()) {
      entries.push(`${relative} dir ${stat.mode.toString(8)} ${stat.mtimeMs}`);
      for (const entry of NodeFS.readdirSync(path).toSorted()) visit(NodePath.join(path, entry));
      return;
    }
    const hash = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");
    entries.push(`${relative} file ${stat.mode.toString(8)} ${stat.size} ${stat.mtimeMs} ${hash}`);
  };
  visit(root);
  return entries;
};

const holdLock = (legacyHome: string) => {
  const db = new NodeSqlite.DatabaseSync(
    NodePath.join(legacyHome, "userdata", "server-owner.sqlite"),
  );
  db.exec("BEGIN EXCLUSIVE");
  return () => db.close();
};

const expectDataHomeError = async (run: () => unknown, code: DataHomeError["code"]) => {
  try {
    await run();
  } catch (error) {
    assert.instanceOf(error, DataHomeError);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected ${code}`);
};

/** Every folder 0700 and every file 0600, as `l3 data copy-t3` leaves them before any server starts. */
const assertPrivate = (root: string) => {
  const stat = NodeFS.lstatSync(root);
  if (stat.isDirectory()) {
    assert.equal(stat.mode & 0o777, 0o700, root);
    for (const entry of NodeFS.readdirSync(root)) assertPrivate(NodePath.join(root, entry));
    return;
  }
  assert.isTrue(stat.isFile(), `${root} is a regular file`);
  assert.equal(stat.mode & 0o777, 0o600, root);
};

/** `~/.l3` without the choice lock, which stays once any choice has run. */
const l3Entries = (l3Home: string) =>
  NodeFS.readdirSync(l3Home)
    .filter((entry) => entry !== ".data-home.lock")
    .toSorted();

/** What another process applying a data-home choice holds. */
const holdChoiceLock = (l3Home: string) => {
  NodeFS.mkdirSync(l3Home, { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(l3Home, ".data-home.lock"));
  db.exec("BEGIN EXCLUSIVE");
  return () => db.close();
};

const readPointer = (homeDirectory: string) =>
  JSON.parse(NodeFS.readFileSync(dataSourcePath(homeDirectory), "utf8")) as Record<string, unknown>;

describe("resolveDataHome", () => {
  it("uses L3CODE_HOME without prompting, even with upstream data", () => {
    const { homeDirectory, legacyHome } = makeHome();
    writeWalDatabase(NodePath.join(legacyHome, "userdata"));
    const custom = NodePath.join(homeDirectory, "custom");
    const dataHome = settleDataHome({ env: { L3CODE_HOME: custom }, homeDirectory });
    assert.deepInclude(dataHome, {
      home: custom,
      l3Home: custom,
      source: "env",
      needsChoice: false,
    });
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
  });

  it("records L3's own home silently when there is no upstream data", () => {
    const { input, l3Home, homeDirectory } = makeHome();
    const dataHome = settleDataHome(input);
    assert.deepInclude(dataHome, { home: l3Home, mode: "l3", needsChoice: false });
    assert.equal(readPointer(homeDirectory).mode, "l3");
    assert.equal(resolveDataHome(input).source, "pointer");
  });

  it("asks only when upstream data exists and L3 has none", () => {
    const { input, l3Home, legacyHome, homeDirectory } = makeHome();
    write(NodePath.join(legacyHome, "userdata", "state.sqlite"), "");
    const dataHome = settleDataHome(input);
    assert.deepInclude(dataHome, { home: l3Home, source: "detected", needsChoice: true });
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));

    write(NodePath.join(l3Home, "userdata", "statev2.sqlite"), "");
    assert.isFalse(resolveDataHome(input).needsChoice);
  });

  it("finds the upstream home through its environment variable", () => {
    const { homeDirectory } = makeHome();
    const legacyHome = NodePath.join(homeDirectory, "elsewhere");
    write(NodePath.join(legacyHome, "userdata", "statev2.sqlite"), "");
    const dataHome = resolveDataHome({ env: { [LEGACY_HOME_ENV]: legacyHome }, homeDirectory });
    assert.deepInclude(dataHome, { legacyHome, needsChoice: true });
  });

  it("keeps dev servers in L3's own home whatever the pointer says", () => {
    const { input, l3Home, legacyHome, homeDirectory } = makeHome();
    write(NodePath.join(legacyHome, "userdata", "statev2.sqlite"), "");
    useLegacyInPlace(input);
    const dataHome = settleDataHome({ ...input, development: true });
    assert.deepInclude(dataHome, { home: l3Home, source: "development", needsChoice: false });
    assert.equal(readPointer(homeDirectory).mode, IN_PLACE_MODE);
  });

  it("asks again when the pointer is unreadable", () => {
    const { input, legacyHome, homeDirectory } = makeHome();
    write(NodePath.join(legacyHome, "userdata", "statev2.sqlite"), "");
    write(dataSourcePath(homeDirectory), "{ not json");
    assert.isTrue(resolveDataHome(input).needsChoice);
  });
});

describe("in place", () => {
  it("points the server home at the upstream home", () => {
    const { input, legacyHome, l3Home } = makeHome();
    write(NodePath.join(legacyHome, "userdata", "statev2.sqlite"), "");
    useLegacyInPlace(input);
    assert.deepInclude(resolveDataHome(input), {
      home: legacyHome,
      l3Home,
      mode: IN_PLACE_MODE,
      source: "pointer",
      needsChoice: false,
    });
  });

  it("refuses while the upstream server holds its lock", async () => {
    const { input, legacyHome, homeDirectory } = makeHome();
    write(NodePath.join(legacyHome, "userdata", "statev2.sqlite"), "");
    write(NodePath.join(legacyHome, "userdata", "server-owner.sqlite"), "");
    const release = holdLock(legacyHome);
    try {
      await expectDataHomeError(() => useLegacyInPlace(input), "legacy-running");
    } finally {
      release();
    }
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
    useLegacyInPlace(input);
  });
});

describe("fresh", () => {
  it("points the server home at L3's own home", () => {
    const { input, l3Home, legacyHome } = makeHome();
    write(NodePath.join(legacyHome, "userdata", "statev2.sqlite"), "");
    useOwnHome(input);
    assert.deepInclude(resolveDataHome(input), {
      home: l3Home,
      mode: "l3",
      source: "pointer",
      needsChoice: false,
    });
  });
});

describe("copy", () => {
  it("drops unused pairing links from the copy while preserving paired sessions", async () => {
    const { input, legacyHome, l3Home } = makeHome();
    const state = NodePath.join(legacyHome, "userdata");
    const sourcePath = NodePath.join(state, "statev2.sqlite");
    NodeFS.mkdirSync(state, { recursive: true });
    {
      using source = new NodeSqlite.DatabaseSync(sourcePath);
      source.exec(`
        CREATE TABLE auth_pairing_links (id TEXT PRIMARY KEY, consumed_at TEXT);
        CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY);
        INSERT INTO auth_pairing_links VALUES ('unused', NULL), ('used', '2026-12-01');
        INSERT INTO auth_sessions VALUES ('paired-device');
      `);
    }
    write(NodePath.join(state, "server-owner.sqlite"), "");
    const before = NodeFS.readFileSync(sourcePath);
    await copyLegacyHome(input);

    using copy = new NodeSqlite.DatabaseSync(NodePath.join(l3Home, "userdata", "statev2.sqlite"), {
      readOnly: true,
    });
    assert.deepEqual(copy.prepare("SELECT id FROM auth_pairing_links").all(), [{ id: "used" }]);
    assert.deepEqual(copy.prepare("SELECT session_id FROM auth_sessions").all(), [
      { session_id: "paired-device" },
    ]);
    assert.deepEqual(NodeFS.readFileSync(sourcePath), before);
  });

  it.skipIf(isRoot)(
    "copies a read-only upstream home without changing it, WAL rows included",
    async () => {
      const { input, legacyHome, l3Home, homeDirectory } = makeHome();
      buildLegacyHome(legacyHome);
      const sourceDatabase = NodePath.join(legacyHome, "userdata", "statev2.sqlite");
      // Proof the fixture's newest rows live only in the WAL.
      const mainOnly = NodePath.join(homeDirectory, "main-only.sqlite");
      NodeFS.copyFileSync(sourceDatabase, mainOnly);
      assert.deepEqual(readThreadIds(mainOnly), ["checkpointed"]);
      NodeFS.rmSync(mainOnly);

      makeReadOnly(legacyHome);
      const before = snapshot(legacyHome);
      await copyLegacyHome(input);
      assert.deepEqual(snapshot(legacyHome), before);

      const state = NodePath.join(l3Home, "userdata");
      assert.deepEqual(readThreadIds(NodePath.join(state, "statev2.sqlite")), [
        "checkpointed",
        "wal-1",
        "wal-2",
      ]);
      const db = new NodeSqlite.DatabaseSync(NodePath.join(state, "statev2.sqlite"));
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      db.exec("INSERT INTO threads VALUES ('writable')");
      db.close();
      assert.deepEqual(NodeFS.readdirSync(state).toSorted(), [
        "attachments",
        "environment-id",
        "keybindings.json",
        "secrets",
        "settings.json",
        "statev2.sqlite",
        "themes",
      ]);
      assert.equal(NodeFS.readFileSync(NodePath.join(state, "secrets", "token"), "utf8"), "secret");
      assertPrivate(state);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(state, "attachments", "a", "image.png"), "utf8"),
        "png",
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(l3Home, "workflows", "flow.ts")));
      for (const skipped of ["caches", "runtime", "ssh-launch", "dev", "worktrees"]) {
        assert.isFalse(NodeFS.existsSync(NodePath.join(l3Home, skipped)), skipped);
      }
      assert.deepEqual(l3Entries(l3Home), ["data-source.json", "userdata", "workflows"]);
      assert.deepInclude(resolveDataHome(input), { home: l3Home, mode: "l3", source: "pointer" });
    },
  );

  it("refuses while the upstream server holds its lock", async () => {
    const { input, legacyHome, l3Home } = makeHome();
    buildLegacyHome(legacyHome);
    const release = holdLock(legacyHome);
    try {
      await expectDataHomeError(() => copyLegacyHome(input), "legacy-running");
    } finally {
      release();
    }
    assert.deepEqual(l3Entries(l3Home), []);
  });

  it("never replaces existing L3 data", async () => {
    const { input, legacyHome, l3Home } = makeHome();
    buildLegacyHome(legacyHome);
    write(NodePath.join(l3Home, "userdata", "settings.json"), "mine");
    await expectDataHomeError(() => copyLegacyHome(input), "destination-exists");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(l3Home, "userdata", "settings.json"), "utf8"),
      "mine",
    );
  });

  it.skipIf(isRoot)("leaves no L3 data and no pointer when the copy fails", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    const unreadable = NodePath.join(legacyHome, "userdata", "attachments", "a", "image.png");
    NodeFS.chmodSync(unreadable, 0o000);
    await expectDataHomeError(() => copyLegacyHome(input), "copy-failed");
    assert.isFalse(NodeFS.existsSync(NodePath.join(l3Home, "userdata")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(l3Home, "workflows")));
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
    assert.deepEqual(l3Entries(l3Home), []);
    assert.isTrue(resolveDataHome(input).needsChoice);
  });

  it("leaves no L3 data and no pointer when the copied database is corrupt", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    const state = NodePath.join(legacyHome, "userdata");
    for (const suffix of ["-wal", "-shm"])
      NodeFS.rmSync(NodePath.join(state, `statev2.sqlite${suffix}`));
    NodeFS.writeFileSync(NodePath.join(state, "statev2.sqlite"), "not a database".repeat(512));
    await expectDataHomeError(() => copyLegacyHome(input), "copy-failed");
    assert.deepEqual(l3Entries(l3Home), []);
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
  });

  it("removes staging folders a crashed copy left behind", async () => {
    const { input, legacyHome, l3Home } = makeHome();
    buildLegacyHome(legacyHome);
    write(NodePath.join(l3Home, ".import-999999999-abcdef", "userdata", "partial"), "x");
    await copyLegacyHome(input);
    assert.deepEqual(l3Entries(l3Home), ["data-source.json", "userdata", "workflows"]);
  });

  it.skipIf(isRoot)("makes group- and world-readable upstream files private", async () => {
    const { input, legacyHome, l3Home } = makeHome();
    buildLegacyHome(legacyHome);
    const legacyState = NodePath.join(legacyHome, "userdata");
    chmodTree(NodePath.join(legacyState, "secrets"), 0o755, 0o644);
    chmodTree(NodePath.join(legacyState, "attachments"), 0o777, 0o666);
    NodeFS.chmodSync(NodePath.join(legacyState, "settings.json"), 0o644);
    NodeFS.chmodSync(NodePath.join(legacyState, "attachments", "a", "image.png"), 0o755);
    NodeFS.chmodSync(NodePath.join(legacyHome, "workflows", "flow.ts"), 0o755);
    const before = snapshot(legacyHome);
    await copyLegacyHome(input);
    assert.deepEqual(snapshot(legacyHome), before);
    assertPrivate(NodePath.join(l3Home, "userdata"));
    assertPrivate(NodePath.join(l3Home, "workflows"));
  });

  it("copies linked files as independent files", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    const legacyState = NodePath.join(legacyHome, "userdata");
    const shared = NodePath.join(homeDirectory, "shared-theme.json");
    write(shared, "{}\n");
    NodeFS.symlinkSync(shared, NodePath.join(legacyState, "themes", "linked.json"));
    NodeFS.renameSync(NodePath.join(legacyState, "secrets"), NodePath.join(legacyState, "real"));
    NodeFS.symlinkSync("real", NodePath.join(legacyState, "secrets"));
    await copyLegacyHome(input);
    const state = NodePath.join(l3Home, "userdata");
    for (const path of [
      NodePath.join(state, "themes", "linked.json"),
      NodePath.join(state, "secrets"),
      NodePath.join(state, "secrets", "token"),
    ]) {
      assert.isFalse(NodeFS.lstatSync(path).isSymbolicLink(), path);
    }
    NodeFS.writeFileSync(NodePath.join(state, "secrets", "token"), "l3");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(legacyState, "real", "token"), "utf8"),
      "secret",
    );
  });

  it("refuses secrets linked outside the upstream data", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    const legacyState = NodePath.join(legacyHome, "userdata");
    const store = NodePath.join(homeDirectory, "secret-store");
    NodeFS.renameSync(NodePath.join(legacyState, "secrets"), store);
    NodeFS.symlinkSync(store, NodePath.join(legacyState, "secrets"));
    await expectDataHomeError(() => copyLegacyHome(input), "copy-failed");
    assert.deepEqual(l3Entries(l3Home), []);
  });

  it("refuses while an upstream server from before the ownership lock runs", async () => {
    const { input, legacyHome, l3Home } = makeHome();
    buildLegacyHome(legacyHome);
    const legacyState = NodePath.join(legacyHome, "userdata");
    NodeFS.rmSync(NodePath.join(legacyState, "server-owner.sqlite"));
    write(
      NodePath.join(legacyState, "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, startedAt: "" }),
    );
    await expectDataHomeError(() => copyLegacyHome(input), "legacy-running");
    await expectDataHomeError(() => useLegacyInPlace(input), "legacy-running");
    assert.deepEqual(l3Entries(l3Home), []);

    // A lock-aware server's leftover record names its owner and is released with the lock.
    write(
      NodePath.join(legacyState, "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, ownerId: "x", startedAt: "" }),
    );
    // Without the lock file nothing would keep a server from starting during the copy.
    await expectDataHomeError(() => copyLegacyHome(input), "copy-failed");
    assert.deepEqual(l3Entries(l3Home), []);
    write(NodePath.join(legacyState, "server-owner.sqlite"), "");
    await copyLegacyHome(input);
  });

  it("refuses a database with a hot rollback journal", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    write(NodePath.join(legacyHome, "userdata", "state.sqlite-journal"), "interrupted");
    await expectDataHomeError(() => copyLegacyHome(input), "copy-failed");
    assert.deepEqual(l3Entries(l3Home), []);
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
  });

  it("refuses when an upstream server creates database files during the copy", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    const legacyState = NodePath.join(legacyHome, "userdata");
    for (const suffix of ["-wal", "-shm"]) {
      NodeFS.rmSync(NodePath.join(legacyState, `statev2.sqlite${suffix}`));
    }
    // An older server without the ownership lock starts after the database was copied.
    copyHooks.push((source) => {
      if (source.endsWith("settings.json")) {
        write(NodePath.join(legacyState, "statev2.sqlite-wal"), "new rows");
      }
    });
    await expectDataHomeError(() => copyLegacyHome(input), "copy-failed");
    assert.deepEqual(l3Entries(l3Home), []);
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
  });

  it("rolls back published data when the pointer cannot be written", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    write(NodePath.join(dataSourcePath(homeDirectory), "blocker"), "x");
    await expectDataHomeError(() => copyLegacyHome(input), "copy-failed");
    assert.deepEqual(l3Entries(l3Home), ["data-source.json"]);
  });

  it("never adopts a copy that stopped while publishing", async () => {
    const { input, legacyHome, l3Home } = makeHome();
    buildLegacyHome(legacyHome);
    useOwnHome(input);
    // What a crash between publishing and committing leaves behind.
    write(NodePath.join(l3Home, ".import-incomplete"), "");
    write(NodePath.join(l3Home, "userdata", "statev2.sqlite"), "half");
    write(NodePath.join(l3Home, "workflows", "flow.ts"), "half");
    assert.deepInclude(settleDataHome(input), { home: l3Home, needsChoice: true });

    useOwnHome(input);
    assert.deepEqual(l3Entries(l3Home), ["data-source.json"]);
    assert.deepInclude(resolveDataHome(input), { mode: "l3", needsChoice: false });

    write(NodePath.join(l3Home, ".import-incomplete"), "");
    write(NodePath.join(l3Home, "userdata", "statev2.sqlite"), "half");
    await copyLegacyHome(input);
    assert.deepEqual(readThreadIds(NodePath.join(l3Home, "userdata", "statev2.sqlite")), [
      "checkpointed",
      "wal-1",
      "wal-2",
    ]);
  });
});

describe("dataModeOf", () => {
  it("is in place only on the upstream home", () => {
    const { input, legacyHome, l3Home } = makeHome();
    assert.equal(dataModeOf(`${legacyHome}/`, input), IN_PLACE_MODE);
    assert.equal(dataModeOf(l3Home, input), "l3");
  });

  it("is in place on a linked upstream home, by either path", () => {
    const { input, legacyHome, homeDirectory } = makeHome();
    const real = NodePath.join(homeDirectory, "real-upstream");
    NodeFS.mkdirSync(real);
    NodeFS.symlinkSync(real, legacyHome);
    assert.equal(dataModeOf(real, input), IN_PLACE_MODE);
    assert.equal(dataModeOf(legacyHome, input), IN_PLACE_MODE);
  });
});

describe("concurrent choices", () => {
  it("lets only one copy publish and never removes the winner's data", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    const results = await Promise.allSettled([copyLegacyHome(input), copyLegacyHome(input)]);
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result] : []));
    assert.lengthOf(failures, 1);
    assert.instanceOf(failures[0]?.reason, DataHomeError);
    assert.equal(failures[0]?.reason.code, "choice-in-progress");
    assert.deepEqual(readThreadIds(NodePath.join(l3Home, "userdata", "statev2.sqlite")), [
      "checkpointed",
      "wal-1",
      "wal-2",
    ]);
    assert.isTrue(NodeFS.existsSync(NodePath.join(l3Home, "workflows", "flow.ts")));
    assert.equal(readPointer(homeDirectory).mode, "l3");
    // The loser retrying later finds the winner's data and leaves it alone.
    await expectDataHomeError(() => copyLegacyHome(input), "destination-exists");
    assert.isTrue(NodeFS.existsSync(NodePath.join(l3Home, "userdata", "statev2.sqlite")));
  });

  it("refuses every choice while another process applies one, changing nothing", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    // A live copy mid-publish.
    write(NodePath.join(l3Home, ".import-incomplete"), "");
    write(NodePath.join(l3Home, "userdata", "statev2.sqlite"), "publishing");
    const release = holdChoiceLock(l3Home);
    try {
      await expectDataHomeError(() => useOwnHome(input), "choice-in-progress");
      await expectDataHomeError(() => useLegacyInPlace(input), "choice-in-progress");
      await expectDataHomeError(() => copyLegacyHome(input), "choice-in-progress");
      assert.deepInclude(settleDataHome(input), { needsChoice: true });
    } finally {
      release();
    }
    assert.equal(
      NodeFS.readFileSync(NodePath.join(l3Home, "userdata", "statev2.sqlite"), "utf8"),
      "publishing",
    );
    assert.isTrue(NodeFS.existsSync(NodePath.join(l3Home, ".import-incomplete")));
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
  });

  it("fails startup while another process keeps holding the lock", async () => {
    const { input, l3Home, homeDirectory } = makeHome();
    const release = holdChoiceLock(l3Home);
    try {
      await expectDataHomeError(() => settleDataHome(input), "choice-in-progress");
    } finally {
      release();
    }
    assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
  });

  it("keeps a choice another process recorded while the first-launch prompt was open", async () => {
    const { input, legacyHome, l3Home, homeDirectory } = makeHome();
    buildLegacyHome(legacyHome);
    useLegacyInPlace(input);
    const firstLaunch = { firstLaunch: true };
    useOwnHome(input, firstLaunch);
    await copyLegacyHome(input, firstLaunch);
    assert.equal(readPointer(homeDirectory).mode, IN_PLACE_MODE);
    assert.isFalse(NodeFS.existsSync(NodePath.join(l3Home, "userdata")));
    // An explicit `l3 data` switch still changes it.
    useOwnHome(input);
    assert.equal(readPointer(homeDirectory).mode, "l3");
  });
});
