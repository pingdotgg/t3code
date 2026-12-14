const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  land,
  testing: { release, tryAcquire },
} = require("./landing-turn.cjs");
const { ELSEWHERE } = require("./landing-turn.env.testkit.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");

const MIGRATIONS_FILE = "apps/server/src/persistence/Migrations.ts";
const SHARED_TEST = "apps/server/src/persistence/Migrations.test.ts";
/** Migrations.ts's two registries: upstream's, and the fork's own ledger. */
const UPSTREAM = {
  folder: "Migrations",
  variable: "Migration",
  entries: "migrationEntries",
  stop: "toMigrationInclusive",
};
const FORK = {
  folder: "CodeShipMigrations",
  variable: "CodeShipMigration",
  entries: "codeShipMigrationEntries",
  stop: "toCodeShipMigrationInclusive",
};
const FORK_FIRST = [[1, "ForkFirst"]];

const stem = (id, name) => `${String(id).padStart(3, "0")}_${name}`;

/** Migrations.ts as the server writes it, for `[id, name]` pairs in each registry. */
function migrationsSource(migrations, fork = FORK_FIRST) {
  const variable = (registry, id) => `${registry.variable}${String(id).padStart(4, "0")}`;
  const imports = (registry, list) =>
    list.map(
      ([id, name]) =>
        `import ${variable(registry, id)} from "./${registry.folder}/${stem(id, name)}.ts";`,
    );
  const entries = (registry, list) => [
    `const ${registry.entries} = [`,
    ...list.map(([id, name]) => `  [${id}, "${name}", ${variable(registry, id)}],`),
    "] as const;",
    "",
  ];
  return [
    'import * as Effect from "effect/Effect";',
    "",
    ...imports(UPSTREAM, migrations),
    ...imports(FORK, fork),
    "",
    ...entries(UPSTREAM, migrations),
    ...entries(FORK, fork),
    "export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);",
    "",
  ].join("\n");
}

/**
 * A migration's test, named for it so git follows it by its content as it does a real one. It imports the migration
 * by its file, `own`, and runs the registry's migrations up to `before` and then `id`.
 */
const migrationTest = (name, before, id, own = stem(id, name), registry = UPSTREAM) =>
  [
    `import migration from "./${own}.ts";`,
    `describe("${name}", () => {`,
    `  it("adds ${name}", () => {});`,
    `  it("keeps what came before ${name}", () => {});`,
    `});`,
    `runMigrations({ ${registry.stop}: ${before} });`,
    `runMigrations({ ${registry.stop}: ${id} });`,
    "",
  ].join("\n");

/**
 * Commits Migrations.ts listing `migrations` in `registry` (the other one as `others` lists it), with a file and a
 * test that runs up to it for each of `added`.
 */
function commitMigrations(git, dir, migrations, added, message, registry = UPSTREAM, others) {
  const folder = path.join(dir, "apps/server/src/persistence", registry.folder);
  fs.mkdirSync(folder, { recursive: true });
  const source =
    registry === UPSTREAM
      ? migrationsSource(migrations, others)
      : migrationsSource(others ?? [[1, "First"]], migrations);
  fs.writeFileSync(path.join(dir, MIGRATIONS_FILE), source);
  for (const [id, name, before = id - 1] of added) {
    fs.writeFileSync(path.join(folder, `${stem(id, name)}.ts`), `export default "${name}";\n`);
    fs.writeFileSync(
      path.join(folder, `${stem(id, name)}.test.ts`),
      migrationTest(name, before, id, stem(id, name), registry),
    );
  }
  git(dir, "add", ".");
  git(dir, "commit", "-qm", message);
}

test("a lander whose new migrations took main's numbers renumbers them after main's last, one commit or several", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const single = clone("single");
    const several = clone("several");
    const earlier = clone("earlier");
    commitMigrations(
      git,
      earlier,
      [
        [1, "First"],
        [2, "Earlier"],
      ],
      [[2, "Earlier"]],
      "earlier",
    );
    git(earlier, "push", "-q", "origin", "HEAD:main");
    // Some migrations keep more tests beside the main one, as 055_OrchestrationV2 does.
    fs.mkdirSync(path.join(single, "apps/server/src/persistence/Migrations"), { recursive: true });
    fs.writeFileSync(
      path.join(single, "apps/server/src/persistence/Migrations/002_Single.events.test.ts"),
      migrationTest("SingleEvents", 1, 2, "002_Single"),
    );
    commitMigrations(
      git,
      single,
      [
        [1, "First"],
        [2, "Single"],
      ],
      [[2, "Single"]],
      "single",
    );
    commitMigrations(
      git,
      several,
      [
        [1, "First"],
        [2, "Alpha"],
      ],
      [[2, "Alpha"]],
      "alpha",
    );
    commitMigrations(
      git,
      several,
      [
        [1, "First"],
        [2, "Alpha"],
        [3, "Beta"],
      ],
      [[3, "Beta", 2]],
      "beta",
    );
    // A later commit that changes a renumbered migration follows it to its new file.
    const alpha = path.join(several, "apps/server/src/persistence/Migrations/002_Alpha.ts");
    fs.writeFileSync(alpha, 'export default "Alpha, fixed";\n');
    git(several, "commit", "-qam", "fix alpha");

    const landRenumbered = async (dir) => {
      const reports = [];
      const result = await land({
        cwd: dir,
        remote: origin,
        check: () => assert.fail("checked before the relaunch"),
        report: (text) => reports.push(text),
      });
      assert.equal(result.status, "rebased");
      assert.equal(git(dir, "status", "--porcelain"), "");
      return reports;
    };
    const files = (dir) =>
      git(dir, "ls-files", "apps/server/src/persistence/Migrations")
        .split("\n")
        .map((file) => path.posix.basename(file));
    const read = (dir, file) =>
      fs.readFileSync(path.join(dir, "apps/server/src/persistence/Migrations", file), "utf8");

    // An ignored file beside the migration, such as a log, is not the branch's and stays put.
    fs.appendFileSync(path.join(single, ".git/info/exclude"), "*.log\n");
    const log = path.join(single, "apps/server/src/persistence/Migrations/002_Single.log");
    fs.writeFileSync(log, "local\n");
    assert.deepEqual(await landRenumbered(single), ["renumbered migration 2 -> 3"]);
    assert.equal(fs.readFileSync(log, "utf8"), "local\n");
    assert.equal(
      git(single, "show", `HEAD:${MIGRATIONS_FILE}`),
      migrationsSource([
        [1, "First"],
        [2, "Earlier"],
        [3, "Single"],
      ]).trim(),
    );
    assert.deepEqual(files(single), [
      "001_First.test.ts",
      "001_First.ts",
      "002_Earlier.test.ts",
      "002_Earlier.ts",
      "003_Single.events.test.ts",
      "003_Single.test.ts",
      "003_Single.ts",
    ]);
    assert.equal(read(single, "003_Single.test.ts"), migrationTest("Single", 1, 3));
    assert.equal(
      read(single, "003_Single.events.test.ts"),
      migrationTest("SingleEvents", 1, 3, "003_Single"),
    );
    git(single, "push", "-q", "origin", "HEAD:main");

    assert.deepEqual(await landRenumbered(several), [
      "renumbered migration 2 -> 4",
      "renumbered migration 3 -> 5",
    ]);
    assert.equal(
      git(several, "rev-list", "--count", `${git(origin, "rev-parse", "main")}..HEAD`),
      "3",
    );
    assert.equal(
      git(several, "show", `HEAD:${MIGRATIONS_FILE}`),
      migrationsSource([
        [1, "First"],
        [2, "Earlier"],
        [3, "Single"],
        [4, "Alpha"],
        [5, "Beta"],
      ]).trim(),
    );
    assert.deepEqual(files(several).slice(-4), [
      "004_Alpha.test.ts",
      "004_Alpha.ts",
      "005_Beta.test.ts",
      "005_Beta.ts",
    ]);
    assert.equal(read(several, "004_Alpha.ts"), 'export default "Alpha, fixed";\n');
    assert.equal(read(several, "005_Beta.test.ts"), migrationTest("Beta", 4, 5));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander whose migration conflict edits an existing entry, on either side, still stops on the conflict", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const editsOnBranch = clone("branch");
    const editsOnMain = clone("main");
    commitMigrations(
      git,
      editsOnBranch,
      [
        [1, "Renamed"],
        [2, "Mine"],
      ],
      [[2, "Mine"]],
      "mine",
    );
    commitMigrations(
      git,
      editsOnMain,
      [
        [1, "First"],
        [2, "Mine"],
      ],
      [[2, "Mine"]],
      "mine",
    );
    const mover = clone("mover");
    commitMigrations(
      git,
      mover,
      [
        [1, "First"],
        [2, "Main"],
      ],
      [[2, "Main"]],
      "main",
    );
    git(mover, "push", "-q", "origin", "HEAD:main");

    for (const [dir, mainMigrations] of [
      [editsOnBranch, null],
      [
        editsOnMain,
        [
          [1, "Retitled"],
          [2, "Main"],
          [3, "Later"],
        ],
      ],
    ]) {
      if (mainMigrations) {
        commitMigrations(git, mover, mainMigrations, [[3, "Later"]], "retitled");
        git(mover, "push", "-q", "origin", "HEAD:main");
      }
      const before = git(dir, "rev-parse", "HEAD");
      await assert.rejects(
        () => land({ cwd: dir, remote: origin, check: () => assert.fail("checked") }),
        (error) => error.landingStatus === "conflict",
      );
      assert.equal(git(dir, "rev-parse", "HEAD"), before);
      assert.equal(git(dir, "status", "--porcelain"), "");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander refuses to renumber a migration main already has by name, or one a later commit still changes", async () => {
  const { root, origin, git, clone } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    // A branch stacked on one that already landed carries that one's migration under the number it had before.
    const stacked = clone("stacked");
    commitMigrations(
      git,
      stacked,
      [
        [1, "First"],
        [2, "Shared"],
      ],
      [[2, "Shared"]],
      "shared",
    );
    // A later commit changes the test whose numbers the renumbering rewrites, and may name the old number again.
    const retested = clone("retested");
    commitMigrations(
      git,
      retested,
      [
        [1, "First"],
        [2, "Mine"],
      ],
      [[2, "Mine"]],
      "mine",
    );
    const test = path.join(retested, "apps/server/src/persistence/Migrations/002_Mine.test.ts");
    fs.writeFileSync(
      test,
      `runMigrations({ toMigrationInclusive: 2 });\n${fs.readFileSync(test, "utf8")}`,
    );
    git(retested, "commit", "-qam", "test mine again");
    // A later commit adds a test under the number the renumbering moved its migration from.
    const untested = clone("untested");
    commitMigrations(
      git,
      untested,
      [
        [1, "First"],
        [2, "Solo"],
      ],
      [[2, "Solo"]],
      "solo",
    );
    const soloTest = path.join(untested, "apps/server/src/persistence/Migrations/002_Solo.test.ts");
    const soloText = fs.readFileSync(soloTest, "utf8");
    git(untested, "rm", "-q", soloTest);
    git(untested, "commit", "-q", "--amend", "--no-edit");
    fs.writeFileSync(soloTest, soloText);
    git(untested, "add", soloTest);
    git(untested, "commit", "-qm", "test solo");
    const mover = clone("mover");
    commitMigrations(
      git,
      mover,
      [
        [1, "First"],
        [2, "Shared"],
        [3, "MainOnly"],
      ],
      [
        [2, "Shared"],
        [3, "MainOnly"],
      ],
      "main",
    );
    git(mover, "push", "-q", "origin", "HEAD:main");

    for (const dir of [stacked, retested, untested]) {
      const before = git(dir, "rev-parse", "HEAD");
      await assert.rejects(
        () => land({ cwd: dir, remote: origin, check: () => assert.fail("checked") }),
        (error) => error.landingStatus === "conflict",
      );
      assert.equal(git(dir, "rev-parse", "HEAD"), before);
      assert.equal(git(dir, "status", "--porcelain"), "");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const FORK_DIR = `apps/server/src/persistence/${FORK.folder}`;
const SERVICE = "apps/server/src/workflow/Mine.ts";
/** A file elsewhere that imports the fork's migration Mine by its file. */
const service = (own) =>
  `import mine from "../persistence/CodeShipMigrations/${own}.ts";\nexport default mine;\n`;
const stopAt = (label, id) =>
  `it("${label}", () => runMigrations({ toCodeShipMigrationInclusive: ${id} }));`;
const THEIRS_STOP = stopAt("runs Theirs", 2);
const mineStop = (id) =>
  `it("runs Mine", () => runMigrations({ toCodeShipMigrationInclusive: ${id}, toMigrationInclusive: 1 }));`;
/** Lines a test keeps around its stop points, so git follows the file by its content. */
const KEEPS = [
  'it("keeps one", () => {});',
  'it("keeps two", () => {});',
  'it("keeps three", () => {});',
];
/** The shared Migrations.test.ts, with a stop at the fork's first migration and room between `top` and `bottom`. */
const sharedTest = ({ top = [], bottom = [] } = {}) =>
  [...top, stopAt("runs ForkFirst", 1), ...KEEPS, ...bottom, ""].join("\n");

/** Seeds main with a migration in each registry, and the shared test. */
function seedBothRegistries({ root, git }) {
  const seed = path.join(root, "seed");
  commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
  fs.writeFileSync(path.join(seed, SHARED_TEST), sharedTest());
  commitMigrations(git, seed, FORK_FIRST, [[1, "ForkFirst", 0]], "fork's first", FORK);
  git(seed, "push", "-q", "origin", "HEAD:main");
}

/** Main takes the fork's migration 2 as Theirs, with a stop at it on top of the shared test. */
function pushTheirs({ git, clone }) {
  const mover = clone("mover");
  fs.writeFileSync(path.join(mover, SHARED_TEST), sharedTest({ top: [THEIRS_STOP] }));
  commitMigrations(git, mover, [...FORK_FIRST, [2, "Theirs"]], [[2, "Theirs"]], "theirs", FORK);
  git(mover, "push", "-q", "origin", "HEAD:main");
}

test("a lander renumbers the fork's CodeShip migration, the paths that import it and the stop points the branch adds up to it", async () => {
  const repo = setup();
  const { root, origin, git, clone } = repo;
  try {
    seedBothRegistries(repo);
    const register = (dir) =>
      commitMigrations(git, dir, [...FORK_FIRST, [2, "Mine"]], [[2, "Mine"]], "mine", FORK);
    const useMine = (dir) => {
      fs.mkdirSync(path.join(dir, path.dirname(SERVICE)), { recursive: true });
      fs.writeFileSync(path.join(dir, SERVICE), service("002_Mine"));
      fs.writeFileSync(path.join(dir, SHARED_TEST), sharedTest({ bottom: [mineStop(2)] }));
    };
    const together = clone("together");
    useMine(together);
    register(together);
    // A commit before the one that registers Mine applies without stopping; the renumbering still moves what it adds.
    const before = clone("before");
    useMine(before);
    git(before, "add", ".");
    git(before, "commit", "-qm", "use mine");
    register(before);
    pushTheirs(repo);

    for (const lander of [together, before]) {
      const reports = [];
      const result = await land({
        cwd: lander,
        remote: origin,
        check: () => assert.fail("checked before the relaunch"),
        report: (text) => reports.push(text),
      });
      assert.equal(result.status, "rebased");
      assert.deepEqual(reports, ["renumbered CodeShip migration 2 -> 3"]);
      assert.equal(git(lander, "status", "--porcelain"), "");
      const show = (file) => git(lander, "show", `HEAD:${file}`);
      assert.equal(
        show(MIGRATIONS_FILE),
        migrationsSource([[1, "First"]], [...FORK_FIRST, [2, "Theirs"], [3, "Mine"]]).trim(),
      );
      assert.deepEqual(
        git(lander, "ls-files", FORK_DIR)
          .split("\n")
          .map((file) => path.posix.basename(file)),
        [
          "001_ForkFirst.test.ts",
          "001_ForkFirst.ts",
          "002_Theirs.test.ts",
          "002_Theirs.ts",
          "003_Mine.test.ts",
          "003_Mine.ts",
        ],
      );
      assert.equal(
        show(`${FORK_DIR}/003_Mine.test.ts`),
        migrationTest("Mine", 1, 3, "003_Mine", FORK).trim(),
      );
      assert.equal(show(SERVICE), service("003_Mine").trim());
      // Main's stop at its own 2 and the stop that was there before stay; only the one the branch added moves.
      assert.equal(
        show(SHARED_TEST),
        sharedTest({ top: [THEIRS_STOP], bottom: [mineStop(3)] }).trim(),
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** The fork's migration B's test, which its branch adds with A, before B: a stop after A, and room below. */
const bTest = (own, afterA, more = []) =>
  [
    `import migration from "./${own}.ts";`,
    stopAt("runs after A", afterA),
    ...KEEPS,
    ...more,
    "",
  ].join("\n");

test("a lander moves each stop point once across renumberings in both registries, and refuses one a later commit adds at an old number", async () => {
  const repo = setup();
  const { root, origin, git, clone } = repo;
  try {
    seedBothRegistries(repo);
    const upstream = [[1, "First"]];
    /** A branch that registers the fork's A, then the fork's B with upstream's UpMine in one commit. */
    const branch = (name) => {
      const dir = clone(name);
      fs.mkdirSync(path.join(dir, FORK_DIR), { recursive: true });
      fs.writeFileSync(path.join(dir, FORK_DIR, "003_B.test.ts"), bTest("003_B", 2));
      commitMigrations(git, dir, [...FORK_FIRST, [2, "A"]], [[2, "A"]], "a", FORK, upstream);
      fs.writeFileSync(path.join(dir, FORK_DIR, "003_B.ts"), 'export default "B";\n');
      fs.writeFileSync(path.join(dir, FORK_DIR, "003_B.fixture.ts"), `${stopAt("runs B", 3)}\n`);
      const fork = [...FORK_FIRST, [2, "A"], [3, "B"]];
      commitMigrations(
        git,
        dir,
        [...upstream, [2, "UpMine"]],
        [[2, "UpMine"]],
        "b",
        UPSTREAM,
        fork,
      );
      return dir;
    };
    const lands = branch("lands");
    // Applied without stopping, so its stop after B keeps B's old number, beside A's moved one.
    const swaps = branch("swaps");
    fs.writeFileSync(
      path.join(swaps, FORK_DIR, "003_B.test.ts"),
      bTest("003_B", 2, [stopAt("runs after B", 3)]),
    );
    git(swaps, "commit", "-qam", "test b");
    pushTheirs(repo);
    const upTheirs = clone("up-theirs");
    const theirs = [...upstream, [2, "UpTheirs"]];
    commitMigrations(git, upTheirs, theirs, [[2, "UpTheirs"]], "up theirs", UPSTREAM, [
      ...FORK_FIRST,
      [2, "Theirs"],
    ]);
    git(upTheirs, "push", "-q", "origin", "HEAD:main");

    const reports = [];
    const result = await land({
      cwd: lands,
      remote: origin,
      check: () => assert.fail("checked before the relaunch"),
      report: (text) => reports.push(text),
    });
    assert.equal(result.status, "rebased");
    assert.deepEqual(reports, [
      "renumbered CodeShip migration 2 -> 3",
      "renumbered migration 2 -> 3",
      "renumbered CodeShip migration 3 -> 4",
    ]);
    const show = (file) => git(lands, "show", `HEAD:${file}`);
    assert.equal(
      show(MIGRATIONS_FILE),
      migrationsSource(
        [...theirs, [3, "UpMine"]],
        [...FORK_FIRST, [2, "Theirs"], [3, "A"], [4, "B"]],
      ).trim(),
    );
    assert.equal(show(`${FORK_DIR}/003_A.test.ts`), migrationTest("A", 1, 3, "003_A", FORK).trim());
    assert.equal(show(`${FORK_DIR}/004_B.test.ts`), bTest("004_B", 3).trim());
    assert.equal(show(`${FORK_DIR}/004_B.fixture.ts`), stopAt("runs B", 4));
    assert.equal(
      show("apps/server/src/persistence/Migrations/003_UpMine.test.ts"),
      migrationTest("UpMine", 1, 3, "003_UpMine").trim(),
    );

    const before = git(swaps, "rev-parse", "HEAD");
    await assert.rejects(
      () => land({ cwd: swaps, remote: origin, check: () => assert.fail("checked") }),
      (error) =>
        error.landingStatus === "conflict" &&
        error.conflictFiles.includes(`${FORK_DIR}/004_B.test.ts`),
    );
    assert.equal(git(swaps, "rev-parse", "HEAD"), before);
    assert.equal(git(swaps, "status", "--porcelain"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const FLOW = "apps/server/src/flow/Flöw.test.ts";
const RENAMED = "apps/server/src/flow/Renamed.test.ts";
const SNAPSHOT = "apps/server/src/flow/flow.snapshot";
const runUpTo = (id) => `runMigrations({ toCodeShipMigrationInclusive: ${id} });`;
/** A test outside the registries, named outside ASCII, that imports the fork's A by its file and runs up to it. */
const flowTest = (ownA, afterA, more = []) =>
  [
    `import a from "../persistence/CodeShipMigrations/${ownA}.ts";`,
    runUpTo(afterA),
    ...KEEPS,
    ...more,
    "",
  ].join("\n");

test("a lander moves a stop point once in a file renamed between renumberings, and refuses one a later commit adds at an old number there", async () => {
  const repo = setup();
  const { root, origin, git, clone } = repo;
  try {
    seedBothRegistries(repo);
    /** A branch that registers the fork's A with a test that runs it, renames that test, then registers the fork's B. */
    const branch = (name) => {
      const dir = clone(name);
      fs.mkdirSync(path.join(dir, path.dirname(FLOW)), { recursive: true });
      fs.writeFileSync(path.join(dir, FLOW), flowTest("002_A", 2));
      // Not text: its bytes stay as they are, whatever path they hold.
      fs.writeFileSync(
        path.join(dir, SNAPSHOT),
        Buffer.concat([Buffer.from([0, 0xff]), Buffer.from(`/${FORK.folder}/002_A.ts`)]),
      );
      commitMigrations(git, dir, [...FORK_FIRST, [2, "A"]], [[2, "A"]], "a", FORK);
      git(dir, "mv", FLOW, RENAMED);
      git(dir, "commit", "-qm", "rename");
      commitMigrations(git, dir, [...FORK_FIRST, [2, "A"], [3, "B"]], [[3, "B"]], "b", FORK);
      return dir;
    };
    const renamed = branch("renamed");
    const snapshot = git(renamed, "rev-parse", `HEAD:${SNAPSHOT}`);
    // Applied without stopping, so its run up to B keeps B's old number, below A's and alike but for it.
    const appended = branch("appended");
    fs.writeFileSync(path.join(appended, RENAMED), flowTest("002_A", 2, [runUpTo(3)]));
    git(appended, "commit", "-qam", "test b");
    pushTheirs(repo);

    const reports = [];
    const result = await land({
      cwd: renamed,
      remote: origin,
      check: () => assert.fail("checked before the relaunch"),
      report: (text) => reports.push(text),
    });
    assert.equal(result.status, "rebased");
    assert.deepEqual(reports, [
      "renumbered CodeShip migration 2 -> 3",
      "renumbered CodeShip migration 3 -> 4",
    ]);
    const show = (file) => git(renamed, "show", `HEAD:${file}`);
    assert.equal(
      show(MIGRATIONS_FILE),
      migrationsSource([[1, "First"]], [...FORK_FIRST, [2, "Theirs"], [3, "A"], [4, "B"]]).trim(),
    );
    assert.equal(show(RENAMED), flowTest("003_A", 3).trim());
    assert.equal(show(`${FORK_DIR}/004_B.test.ts`), migrationTest("B", 3, 4, "004_B", FORK).trim());
    assert.equal(git(renamed, "rev-parse", `HEAD:${SNAPSHOT}`), snapshot);

    const before = git(appended, "rev-parse", "HEAD");
    await assert.rejects(
      () => land({ cwd: appended, remote: origin, check: () => assert.fail("checked") }),
      (error) => error.landingStatus === "conflict" && error.conflictFiles.includes(RENAMED),
    );
    assert.equal(git(appended, "rev-parse", "HEAD"), before);
    assert.equal(git(appended, "status", "--porcelain"), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lander refuses to renumber a CodeShip migration beside an edited entry, or one a later commit names by its old number", async () => {
  const repo = setup();
  const { root, origin, git, clone } = repo;
  try {
    seedBothRegistries(repo);
    const mine = [...FORK_FIRST, [2, "Mine"]];
    const edits = clone("edits");
    commitMigrations(
      git,
      edits,
      [
        [1, "Renamed"],
        [2, "Mine"],
      ],
      [[2, "Mine"]],
      "mine",
      FORK,
    );
    // A later commit applies without stopping, so the renumbering never rewrote what it adds.
    const imports = clone("imports");
    commitMigrations(git, imports, mine, [[2, "Mine"]], "mine", FORK);
    fs.mkdirSync(path.join(imports, path.dirname(SERVICE)), { recursive: true });
    fs.writeFileSync(path.join(imports, SERVICE), service("002_Mine"));
    git(imports, "add", ".");
    git(imports, "commit", "-qm", "use mine");
    const stops = clone("stops");
    commitMigrations(git, stops, mine, [[2, "Mine"]], "mine", FORK);
    fs.writeFileSync(path.join(stops, SHARED_TEST), sharedTest({ bottom: [mineStop(2)] }));
    git(stops, "commit", "-qam", "test mine");
    pushTheirs(repo);

    for (const [dir, stale] of [
      [edits, MIGRATIONS_FILE],
      [imports, SERVICE],
      [stops, SHARED_TEST],
    ]) {
      const before = git(dir, "rev-parse", "HEAD");
      await assert.rejects(
        () => land({ cwd: dir, remote: origin, check: () => assert.fail("checked") }),
        (error) => error.landingStatus === "conflict" && error.conflictFiles.includes(stale),
      );
      assert.equal(git(dir, "rev-parse", "HEAD"), before);
      assert.equal(git(dir, "status", "--porcelain"), "");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Lands a branch that appends migration 2 while another lander holds the turn and main takes migration 2 itself.
 * `edit` changes the branch's Migrations.ts further, in the same commit. `stacked` puts a second commit on the branch
 * and has main take the first one before its own migration. `frees` gives up the turn once the wait looked at main.
 */
async function landQueuedBehindMigration({ edit = (text) => text, stacked, frees }) {
  const { root, origin, git, clone, commit } = setup();
  try {
    const seed = path.join(root, "seed");
    commitMigrations(git, seed, [[1, "First"]], [[1, "First", 0]], "first migration");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const lander = clone("lander");
    const holder = clone("holder");
    const mover = clone("mover");
    const mine = [
      [1, "First"],
      [2, "Mine"],
    ];
    commitMigrations(git, lander, mine, [[2, "Mine"]], "mine");
    const registry = path.join(lander, MIGRATIONS_FILE);
    fs.writeFileSync(registry, edit(fs.readFileSync(registry, "utf8")));
    git(lander, "commit", "-qa", "--amend", "--no-edit", "--allow-empty");
    if (stacked) commit(lander, "feature.txt");
    const holding = tryAcquire({
      cwd: holder,
      remote: origin,
      runId: "holder",
      machine: ELSEWHERE,
    });
    let pushed = false;
    let looks = 0;
    return await land({
      cwd: lander,
      remote: origin,
      check: () => {
        if (!pushed) {
          pushed = true;
          const theirs = stacked
            ? [...mine, [3, "Theirs"]]
            : [
                [1, "First"],
                [2, "Theirs"],
              ];
          if (stacked) {
            // The first commit lands under another id, as a rebased parent branch does.
            commit(mover, "other.txt");
            commitMigrations(git, mover, mine, [[2, "Mine"]], "mine");
          }
          commitMigrations(git, mover, theirs, [theirs.at(-1)], "theirs");
          git(mover, "push", "-q", "origin", "HEAD:main");
        }
        return true;
      },
      // The wait's poll blocks the event loop while it runs git; a short pause would starve the conflict watch.
      pollMs: 2000,
      maxWaitMs: 180_000,
      conflictWatchMs: 100,
      onConflictLook: () => {
        if (frees && ++looks === 2) release({ cwd: holder, remote: origin }, holding);
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a queued lander ends its wait on a migration conflict its rebase cannot renumber", async () => {
  const result = await landQueuedBehindMigration({
    edit: (text) => text.replace('import * as Effect from "effect/Effect";', "// edited too"),
  });
  assert.equal(result.status, "conflict");
  assert.deepEqual(result.files, [MIGRATIONS_FILE]);
});

test("a queued lander keeps its place when its rebase can renumber, and lands", async () => {
  assert.equal((await landQueuedBehindMigration({ frees: true })).status, "landed");
});

test("a queued lander keeps its place when main took its parent's migration commit, and lands", async () => {
  const result = await landQueuedBehindMigration({ stacked: true, frees: true });
  assert.equal(result.status, "landed");
});
