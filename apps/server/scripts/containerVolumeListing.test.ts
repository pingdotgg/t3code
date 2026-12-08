import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  COPY_SCRIPT,
  ContainerVolumeInventoryParseError,
  type ListingEntry,
  PROBE_SCRIPT,
  buildDockerRunArgs,
  compareListings,
  findCaseCollisions,
  parseInventory,
  probeDigest,
} from "./containerVolumeListing.ts";

const T = "\t";

const entry = (overrides: Partial<ListingEntry> & { readonly path: string }): ListingEntry => ({
  type: "File",
  perm: 0o644,
  sizeBytes: 10,
  mtimeSec: 1000,
  linkTarget: null,
  ...overrides,
});

const CREATED_AT_SEC = 5000;

it.effect("builds the exact docker run argv for copy and probe modes", () =>
  Effect.sync(() => {
    const copy = buildDockerRunArgs({
      volume: "dev-t3-abc",
      image: "busybox:1.37",
      script: COPY_SCRIPT,
      outDir: "/tmp/out",
    });
    assert.deepStrictEqual(copy, [
      "run",
      "--rm",
      "--pull",
      "never",
      "--network",
      "none",
      "--read-only",
      "-v",
      "dev-t3-abc:/v:ro",
      "-v",
      "/tmp/out:/out",
      "busybox:1.37",
      "sh",
      "-c",
      COPY_SCRIPT,
      "sh",
      "/v",
      "/out",
    ]);

    const probe = buildDockerRunArgs({
      volume: "dev-t3-abc",
      image: "busybox:1.37",
      script: PROBE_SCRIPT,
    });
    assert.deepStrictEqual(probe, [
      "run",
      "--rm",
      "--pull",
      "never",
      "--network",
      "none",
      "--read-only",
      "-v",
      "dev-t3-abc:/v:ro",
      "busybox:1.37",
      "sh",
      "-c",
      PROBE_SCRIPT,
      "sh",
      "/v",
    ]);

    for (const script of [COPY_SCRIPT, PROBE_SCRIPT]) {
      assert.notInclude(script, "/v ");
      assert.notInclude(script, "/out");
    }
  }),
);

it.effect("parses entries, symlinks, hashes and other databases", () =>
  Effect.gen(function* () {
    const hash = "a".repeat(64);
    const output = [
      `E${T}B${T}regular empty file${T}644${T}0${T}100${T}worktrees/r/d/empty`,
      `E${T}B${T}symbolic link${T}777${T}5${T}100${T}worktrees/r/d/link`,
      `L${T}B${T}worktrees/r/d/link${T}sub/file`,
      `E${T}B${T}directory${T}755${T}4096${T}100${T}worktrees/r/d`,
      `E${T}B${T}socket${T}644${T}0${T}100${T}worktrees/r/d/sock`,
      `H${T}B${T}${hash}${T}userdata/statev2.sqlite`,
      `E${T}A${T}regular file${T}644${T}3${T}100${T}userdata/statev2.sqlite`,
      `D${T}userdata/state.sqlite`,
      "",
    ].join("\n");
    const parsed = yield* parseInventory(output);
    const byPath = new Map(parsed.before.entries.map((item) => [item.path, item]));
    assert.equal(byPath.get("worktrees/r/d/empty")?.type, "File");
    assert.equal(byPath.get("worktrees/r/d/link")?.type, "SymbolicLink");
    assert.equal(byPath.get("worktrees/r/d/link")?.linkTarget, "sub/file");
    assert.equal(byPath.get("worktrees/r/d")?.type, "Directory");
    assert.equal(byPath.get("worktrees/r/d/sock")?.type, "Other");
    assert.equal(byPath.get("worktrees/r/d/empty")?.perm, 0o644);
    assert.deepStrictEqual(parsed.before.hashes, [
      { path: "userdata/statev2.sqlite", sha256: hash },
    ]);
    assert.equal(parsed.after.entries.length, 1);
    assert.deepStrictEqual(parsed.otherDatabases, ["userdata/state.sqlite"]);
  }),
);

it.effect("parses the tree lines without letting them into the probe digest", () =>
  Effect.gen(function* () {
    const listed = [
      `E${T}B${T}regular file${T}644${T}3${T}100${T}userdata/statev2.sqlite`,
      `H${T}B${T}${"b".repeat(64)}${T}userdata/statev2.sqlite`,
      `D${T}userdata/state.sqlite`,
    ];
    const tree = [
      `T${T}directory${T}4096${T}.`,
      `T${T}regular file${T}12${T}./userdata/settings.json`,
      `T${T}directory${T}4096${T}./userdata`,
      `T${T}regular empty file${T}0${T}./notes`,
      `T${T}symbolic link${T}4${T}./link`,
    ];
    const withTree = yield* parseInventory([...listed, ...tree, ""].join("\n"));
    const withoutTree = yield* parseInventory([...listed, ""].join("\n"));
    assert.deepStrictEqual(withTree.tree, [
      { path: "link", type: "SymbolicLink", sizeBytes: 4 },
      { path: "notes", type: "File", sizeBytes: 0 },
      { path: "userdata", type: "Directory", sizeBytes: 4096 },
      { path: "userdata/settings.json", type: "File", sizeBytes: 12 },
    ]);
    assert.deepStrictEqual(withoutTree.tree, []);
    assert.equal(withTree.treeRootListed, true);
    assert.equal(withoutTree.treeRootListed, false);
    assert.equal(
      probeDigest(withTree.before, withTree.otherDatabases),
      probeDigest(withoutTree.before, withoutTree.otherDatabases),
    );
  }),
);

it.effect("pairs paths a Mac disk would fold into one name", () =>
  Effect.sync(() => {
    const composed = "caf\u00e9";
    const decomposed = "cafe\u0301";
    const paths = ["Docs/README.md", "docs", "docs/readme.md", composed, decomposed, "Makefile"];
    assert.deepStrictEqual(findCaseCollisions(paths.map((path) => ({ path }))), [
      ["Docs/README.md", "docs/readme.md"],
      [composed, decomposed],
    ]);
    assert.deepStrictEqual(findCaseCollisions([{ path: "a" }, { path: "b" }]), []);
  }),
);

it.effect("fails on a line with a missing field or an embedded tab", () =>
  Effect.gen(function* () {
    const bad = [
      `E${T}B${T}regular file${T}644${T}3${T}100`,
      `E${T}B${T}regular file${T}644${T}3${T}100${T}a${T}b`,
      `L${T}B${T}nowhere${T}target`,
      `H${T}B${T}notahash${T}file`,
      `D`,
      `X${T}whatever`,
      `T${T}regular file${T}3`,
      `T${T}regular file${T}x${T}./a`,
      `T${T}regular file${T}3${T}/v/a`,
      `T${T}regular file${T}3${T}./a${T}b`,
    ];
    for (const line of bad) {
      const exit = yield* Effect.exit(parseInventory(`${line}\n`));
      assert.isTrue(Exit.isFailure(exit), line);
      const error = Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "";
      assert.include(error, "ContainerVolumeInventoryParseError", line);
    }
    assert.instanceOf(
      new ContainerVolumeInventoryParseError({ line: "x" }),
      ContainerVolumeInventoryParseError,
    );
  }),
);

const comparatorCases: ReadonlyArray<{
  readonly name: string;
  readonly expected: ReadonlyArray<ListingEntry>;
  readonly actual: ReadonlyArray<ListingEntry>;
  readonly rootGitFileExempt?: boolean;
  readonly result: {
    readonly missing?: ReadonlyArray<string>;
    readonly changed?: ReadonlyArray<string>;
    readonly modifiedAfterCopy?: ReadonlyArray<string>;
    readonly extra?: ReadonlyArray<string>;
  };
}> = [
  {
    name: "missing file",
    expected: [entry({ path: "a" })],
    actual: [],
    result: { missing: ["a"] },
  },
  {
    name: "perm change",
    expected: [entry({ path: "a", perm: 0o755 })],
    actual: [entry({ path: "a", perm: 0o644 })],
    result: { changed: ["a"] },
  },
  {
    name: "same size, newer mtime",
    expected: [entry({ path: "a" })],
    actual: [entry({ path: "a", mtimeSec: CREATED_AT_SEC + 100 })],
    result: {},
  },
  {
    name: "different size, mtime after createdAt",
    expected: [entry({ path: "a" })],
    actual: [entry({ path: "a", sizeBytes: 99, mtimeSec: CREATED_AT_SEC + 100 })],
    result: { modifiedAfterCopy: ["a"] },
  },
  {
    name: "different size, older mtime",
    expected: [entry({ path: "a" })],
    actual: [entry({ path: "a", sizeBytes: 99, mtimeSec: CREATED_AT_SEC - 100 })],
    result: { changed: ["a"] },
  },
  {
    name: "symlink target change",
    expected: [entry({ path: "l", type: "SymbolicLink", linkTarget: "x" })],
    actual: [entry({ path: "l", type: "SymbolicLink", linkTarget: "y" })],
    result: { changed: ["l"] },
  },
  {
    name: "directory size difference",
    expected: [entry({ path: "d", type: "Directory", perm: 0o755, sizeBytes: 4096 })],
    actual: [entry({ path: "d", type: "Directory", perm: 0o755, sizeBytes: 64 })],
    result: {},
  },
  {
    name: "root .git file with different size",
    expected: [entry({ path: ".git", sizeBytes: 50 })],
    actual: [entry({ path: ".git", sizeBytes: 120 })],
    rootGitFileExempt: true,
    result: {},
  },
  {
    name: "root .git file replaced by a directory",
    expected: [entry({ path: ".git", sizeBytes: 50 })],
    actual: [entry({ path: ".git", type: "Directory", perm: 0o755 })],
    rootGitFileExempt: true,
    result: { changed: [".git"] },
  },
  {
    name: "nested .git file with different size",
    expected: [entry({ path: "sub/.git", sizeBytes: 50 })],
    actual: [entry({ path: "sub/.git", sizeBytes: 120 })],
    rootGitFileExempt: true,
    result: { changed: ["sub/.git"] },
  },
  {
    name: "root .git directory is compared in full",
    expected: [
      entry({ path: ".git", type: "Directory", perm: 0o755 }),
      entry({ path: ".git/HEAD", sizeBytes: 21 }),
    ],
    actual: [
      entry({ path: ".git", type: "Directory", perm: 0o755 }),
      entry({ path: ".git/HEAD", sizeBytes: 40 }),
    ],
    rootGitFileExempt: true,
    result: { changed: [".git/HEAD"] },
  },
  {
    name: "extra entry",
    expected: [],
    actual: [entry({ path: "new" })],
    result: { extra: ["new"] },
  },
];

it.effect.each(comparatorCases)("compares listings: $name", (testCase) =>
  Effect.sync(() => {
    const differences = compareListings(testCase.expected, testCase.actual, {
      createdAtSec: CREATED_AT_SEC,
      ...(testCase.rootGitFileExempt === undefined
        ? {}
        : { rootGitFileExempt: testCase.rootGitFileExempt }),
    });
    assert.deepStrictEqual(differences, {
      missing: [],
      changed: [],
      modifiedAfterCopy: [],
      extra: [],
      ...testCase.result,
    });
  }),
);
