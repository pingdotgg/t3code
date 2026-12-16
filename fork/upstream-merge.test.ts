// Run: node --test fork/upstream-merge.test.ts
// fork/upstream-merge.sh on repositories of its own (the fork's a partial clone, as the daily sync's is): a merge stopped by a
// failed fetch of upstream's files is undone, not left half merged to stop every later run; and a file under .github/ that
// isn't in fork/reviewed-github.txt as it is (a workflow, a composite action, a script) fails the check, by name.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const SCRIPT = NodePath.join(import.meta.dirname, "upstream-merge.sh");
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-upstream-merge-"));
NodeTest.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
NodeFS.writeFileSync(NodePath.join(home, "gitconfig"), "");
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: NodePath.join(home, "gitconfig"),
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(dir: string, ...args: string[]): string {
  return NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env,
  }).trim();
}

function write(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, name), text);
  }
}

const blob = (text: string | Buffer) =>
  NodeChildProcess.execFileSync("git", ["hash-object", "--stdin"], {
    input: text,
    encoding: "utf8",
    env,
  }).trim();

const lines = (from: number, to: number, change: Readonly<Record<number, string>> = {}) =>
  Array.from({ length: to - from + 1 }, (_, index) => change[from + index] ?? String(from + index))
    .map((line) => `${line}\n`)
    .join("");

/** FORK.md as the script reads it: the table of upstream files the fork edits. */
const forkMd = (edited: ReadonlyArray<string>) =>
  [
    "# The fork",
    "",
    "## Upstream files edited",
    "",
    "One row each.",
    "",
    "| File | Why |",
    "| ---- | --- |",
    ...edited.map((file) => `| \`${file}\` | the fork's |`),
    "",
    "## The fork's own files",
    "",
  ].join("\n");

/** Upstream's repository (its first commit) and the fork's clone of it, with the fork's commit on main. */
function world(options: {
  readonly upstream: Readonly<Record<string, string>>;
  readonly fork?: Readonly<Record<string, string>>;
  readonly edited?: ReadonlyArray<string>;
  /** Files under .github/ listed as read: path and the content read. */
  readonly reviewed: Readonly<Record<string, string>>;
}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(home, "world-"));
  const up = NodePath.join(dir, "up");
  const fork = NodePath.join(dir, "fork");
  NodeFS.mkdirSync(up);
  git(up, "init", "-q", "-b", "main");
  git(up, "config", "uploadpack.allowFilter", "true");
  git(up, "config", "uploadpack.allowAnySHA1InWant", "true");
  write(up, options.upstream);
  git(up, "add", "-A");
  git(up, "commit", "-qm", "upstream's first");
  git(dir, "clone", "-q", `file://${up}`, fork);
  git(fork, "remote", "rename", "origin", "upstream");
  git(fork, "config", "remote.upstream.promisor", "true");
  git(fork, "config", "remote.upstream.partialclonefilter", "blob:none");
  write(fork, {
    ...options.fork,
    "FORK.md": forkMd(options.edited ?? []),
    "fork/ok.test.ts": 'import * as NodeTest from "node:test";\nNodeTest.test("ok", () => {});\n',
    "fork/reviewed-github.txt": Object.entries(options.reviewed)
      .map(([path, text]) => `${blob(text)}  ${path}\n`)
      .join(""),
  });
  NodeFS.copyFileSync(SCRIPT, NodePath.join(fork, "fork", "upstream-merge.sh"));
  NodeFS.chmodSync(NodePath.join(fork, "fork", "upstream-merge.sh"), 0o755);
  git(fork, "add", "-A");
  git(fork, "commit", "-qm", "the fork's");
  return { up, fork };
}

function upstreamCommits(up: string, files: Readonly<Record<string, string>>, moves = {}) {
  for (const [from, to] of Object.entries(moves)) git(up, "mv", from, to as string);
  write(up, files);
  git(up, "add", "-A");
  git(up, "commit", "-qm", "upstream's next");
  return git(up, "rev-parse", "HEAD");
}

function merge(fork: string, ...args: string[]) {
  return NodeChildProcess.spawnSync(
    "bash",
    [NodePath.join(fork, "fork", "upstream-merge.sh"), ...args],
    {
      encoding: "utf8",
      env,
    },
  );
}

const CI = "name: CI\non: push\n";

NodeTest.test(
  "a merge that stops at a fetch of upstream's files is undone, and the next run merges",
  () => {
    const { up, fork } = world({
      upstream: { "big.txt": lines(1, 200), "a.txt": "one\n", ".github/workflows/ci.yml": CI },
      // The fork's line in upstream's file, which upstream then moves: the merge reads both sides' files, as git does.
      fork: { "big.txt": lines(1, 200, { 5: "five, the fork's" }) },
      edited: ["moved.txt"],
      reviewed: { ".github/workflows/ci.yml": CI },
    });
    const head = git(fork, "rev-parse", "HEAD");
    const next = upstreamCommits(
      up,
      { "moved.txt": lines(1, 200, { 150: "150, upstream's" }), "a.txt": "two\n" },
      { "big.txt": "moved.txt" },
    );
    // Upstream's new a.txt is gone from where its files are fetched: the fetch fails once the merge has begun on the tree.
    const missing = git(up, "rev-parse", `${next}:a.txt`);
    const object = NodePath.join(up, ".git", "objects", missing.slice(0, 2), missing.slice(2));
    const kept = NodeFS.readFileSync(object);
    NodeFS.rmSync(object, { force: true });

    const stopped = merge(fork);
    NodeAssert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
    NodeAssert.match(
      stopped.stderr,
      /the merge stopped with no conflict: a fetch of upstream's files failed/,
    );
    NodeAssert.doesNotMatch(stopped.stdout, /^conflicts:/m);
    NodeAssert.equal(git(fork, "status", "--porcelain"), "", "the tree is as it was");
    NodeAssert.equal(git(fork, "rev-parse", "HEAD"), head);
    NodeAssert.throws(() => git(fork, "rev-parse", "-q", "--verify", "MERGE_HEAD"));

    NodeFS.mkdirSync(NodePath.dirname(object), { recursive: true });
    NodeFS.writeFileSync(object, kept);
    const again = merge(fork);
    NodeAssert.equal(again.status, 0, again.stdout + again.stderr);
    NodeAssert.match(again.stdout, /merge checks passed/);
    NodeAssert.equal(git(fork, "rev-parse", "HEAD^2"), next);
    NodeAssert.equal(git(fork, "show", "HEAD:a.txt"), "two");
  },
);

// The fork edits one file of upstream's, as FORK.md's table says.
const EDITS = {
  upstream: { "a.txt": "one\n" },
  fork: { "a.txt": "the fork's\n" },
  edited: ["a.txt"],
};

// A workflow, the composite action it runs, and a script.
const GITHUB = {
  ".github/workflows/ci.yml": CI,
  ".github/actions/setup/action.yml": "name: Setup\nruns:\n  using: composite\n  steps: []\n",
  ".github/scripts/changes.cjs": "module.exports = {};\n",
};

NodeTest.test("every file under .github/ read as it is passes the check", () => {
  const { fork } = world({
    ...EDITS,
    upstream: { ...EDITS.upstream, ...GITHUB },
    reviewed: GITHUB,
  });
  const checked = merge(fork, "--check");
  NodeAssert.equal(checked.status, 0, checked.stdout + checked.stderr);
  NodeAssert.match(checked.stdout, /^\.github\/: 3 files, 0 of them unread$/m);
});

// Review rounds grow faster than a pull request's size, so a branch over the line is split before it is opened. The
// size is shown on every --check and warned about past the line; it never fails the check: a big change can be one idea.
NodeTest.test(
  "--check shows a branch's size against the fork's main, and warns past the split line",
  () => {
    const { fork } = world({ ...EDITS, reviewed: {} });
    git(fork, "checkout", "-q", "-b", "small");
    write(fork, { "fork/notes.txt": lines(1, 40) });
    git(fork, "add", "-A");
    git(fork, "commit", "-qm", "a small change");
    const small = merge(fork, "--check");
    NodeAssert.equal(small.status, 0, small.stdout + small.stderr);
    NodeAssert.match(small.stdout, /^branch size: 40 lines changed in 1 file against main$/m);
    NodeAssert.doesNotMatch(small.stdout, /split line/);

    git(fork, "checkout", "-q", "-b", "big");
    write(fork, { "fork/big.txt": lines(1, 700) });
    git(fork, "add", "-A");
    git(fork, "commit", "-qm", "a big change");
    const big = merge(fork, "--check");
    NodeAssert.equal(big.status, 0, big.stdout + big.stderr);
    NodeAssert.match(big.stdout, /^branch size: 740 lines changed in 2 files against main$/m);
    NodeAssert.match(big.stdout, /over the split line \(600 lines or 10 files\)/);

    git(fork, "checkout", "-q", "main");
    NodeAssert.doesNotMatch(merge(fork, "--check").stdout, /^branch size:/m);
  },
);

NodeTest.test(
  "--check says a branch's size is unavailable when git can't diff it, not zero",
  () => {
    const { fork } = world({ ...EDITS, reviewed: {} });
    write(fork, { "fork/notes.txt": lines(1, 40) });
    git(fork, "add", "-A");
    git(fork, "commit", "-qm", "notes on main");
    git(fork, "checkout", "-q", "-b", "small");
    write(fork, { "fork/notes.txt": lines(1, 40, { 1: "changed" }) });
    git(fork, "add", "-A");
    git(fork, "commit", "-qm", "a small change");
    // The base's copy of the changed file is gone, as an unfetched blob of a partial clone is.
    const blob = git(fork, "rev-parse", "main:fork/notes.txt");
    NodeFS.rmSync(NodePath.join(fork, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const result = merge(fork, "--check");
    NodeAssert.match(result.stdout, /^branch size: unavailable \(git diff against main failed\)$/m);
    NodeAssert.doesNotMatch(result.stdout, /^branch size: 0 lines/m);
  },
);

NodeTest.test(
  "--check measures against the fork's remote main, not a stale local main a checkout kept from upstream",
  () => {
    const { up, fork } = world({ ...EDITS, reviewed: {} });
    // The fork's main is on its own remote; the checkout's local main is upstream's old one, tracking nothing.
    git(fork, "update-ref", "refs/remotes/gh/main", git(fork, "rev-parse", "HEAD"));
    git(fork, "checkout", "-q", "-b", "small");
    git(fork, "branch", "-f", "main", git(up, "rev-parse", "HEAD"));
    git(fork, "branch", "--unset-upstream", "main");
    write(fork, { "fork/notes.txt": lines(1, 40) });
    git(fork, "add", "-A");
    git(fork, "commit", "-qm", "a small change");
    const small = merge(fork, "--check");
    NodeAssert.equal(small.status, 0, small.stdout + small.stderr);
    NodeAssert.match(small.stdout, /^branch size: 40 lines changed in 1 file against gh\/main$/m);
  },
);

NodeTest.test(
  "two branches that each list a file they edit merge cleanly, and the merge passes the check",
  () => {
    const files = ["a.txt", "k.txt", "m.txt", "r.txt", "w.txt"];
    const { fork } = world({
      upstream: Object.fromEntries([...files, "b.txt", "y.txt"].map((file) => [file, "one\n"])),
      fork: Object.fromEntries(files.map((file) => [file, "the fork's\n"])),
      edited: files,
      reviewed: {},
    });
    const branch = (name: string, file: string) => {
      git(fork, "switch", "-qc", name, "main");
      write(fork, { [file]: "the fork's\n", "FORK.md": forkMd([...files, file].toSorted()) });
      git(fork, "commit", "-qam", `${name} edits ${file}`);
    };
    branch("one", "b.txt");
    branch("two", "y.txt");
    git(fork, "switch", "-q", "main");
    git(fork, "merge", "-q", "--no-edit", "one");
    git(fork, "merge", "-q", "--no-edit", "two");
    const checked = merge(fork, "--check");
    NodeAssert.equal(checked.status, 0, checked.stdout + checked.stderr);
    NodeAssert.match(checked.stdout, /^upstream files edited: 7$/m);
  },
);

for (const [why, files, named] of [
  [
    "adds a workflow",
    { ".github/workflows/new.yml": "name: New\non: push\n" },
    ".github/workflows/new.yml",
  ],
  [
    "changes a workflow",
    { ".github/workflows/ci.yml": "name: CI\non: push\njobs: {}\n" },
    ".github/workflows/ci.yml",
  ],
  [
    "changes a composite action",
    {
      ".github/actions/setup/action.yml":
        "name: Setup\nruns:\n  using: composite\n  steps: [{ run: id, shell: bash }]\n",
    },
    ".github/actions/setup/action.yml",
  ],
  ["adds a script", { ".github/scripts/new.mjs": "console.log(1);\n" }, ".github/scripts/new.mjs"],
] as const)
  NodeTest.test(`a merge that ${why} no person has read fails the check, naming it`, () => {
    const { up, fork } = world({
      ...EDITS,
      upstream: { ...EDITS.upstream, ...GITHUB },
      reviewed: GITHUB,
    });
    const next = upstreamCommits(up, files);
    const merged = merge(fork);
    NodeAssert.equal(merged.status, 1, merged.stdout + merged.stderr);
    NodeAssert.equal(git(fork, "rev-parse", "HEAD^2"), next, "the merge itself is made");
    NodeAssert.match(merged.stdout, /^files under \.github\/ no person has read as they are/m);
    NodeAssert.match(
      merged.stdout,
      new RegExp(`^  [0-9a-f]{40}  ${named.replaceAll(".", "\\.")}$`, "m"),
    );
    NodeAssert.match(merged.stdout, /merge checks failed/);

    // Read, and listed: the check passes.
    NodeFS.appendFileSync(
      NodePath.join(fork, "fork", "reviewed-github.txt"),
      `${git(fork, "rev-parse", `HEAD:${named}`)}  ${named}\n`,
    );
    git(fork, "commit", "-qam", "read");
    const checked = merge(fork, "--check");
    NodeAssert.equal(checked.status, 0, checked.stdout + checked.stderr);
  });

// --check type-checks fork/workflows with the repository's own compiler, which the daily sync's merge job (Node alone)
// hasn't installed: there this test has nothing to run the check with.
const TSGO = NodePath.join(import.meta.dirname, "..", "node_modules", ".bin", "effect-tsgo");

NodeTest.test(
  "--check fails where the fork's workflows don't type-check, by file and line, and passes where they do",
  NodeFS.existsSync(TSGO) ? {} : { skip: "the repository's dependencies aren't installed" },
  () => {
    const { fork } = world({
      upstream: { "a.txt": "one\n" },
      edited: ["a.txt"],
      fork: {
        "a.txt": "one, the fork's\n",
        "fork/workflows/tsconfig.json": `${JSON.stringify({
          compilerOptions: { strict: true, noEmit: true, types: [] },
          include: ["*.ts"],
        })}\n`,
        "fork/workflows/flow.ts": "export const runs: number = 1;\n",
      },
      reviewed: {},
    });
    // The compiler the check runs is the repository's: here, this checkout's.
    NodeFS.symlinkSync(
      NodePath.join(import.meta.dirname, "..", "node_modules"),
      NodePath.join(fork, "node_modules"),
    );
    const typed = merge(fork, "--check");
    NodeAssert.equal(typed.status, 0, typed.stdout + typed.stderr);
    NodeAssert.match(typed.stdout, /^fork\/workflows: type-checked$/m);

    write(fork, { "fork/workflows/flow.ts": 'export const runs: number = "one";\n' });
    git(fork, "commit", "-qam", "a type error");
    const wrong = merge(fork, "--check");
    NodeAssert.equal(wrong.status, 1, wrong.stdout + wrong.stderr);
    NodeAssert.match(wrong.stdout, /^ {2}fork\/workflows\/flow\.ts\(1,14\): error TS2322: /m);
    NodeAssert.match(wrong.stdout, /^merge checks failed$/m);

    // No tsconfig is no pass, and no compiler isn't either.
    git(fork, "rm", "-q", "fork/workflows/tsconfig.json");
    git(fork, "commit", "-qm", "no tsconfig");
    const unconfigured = merge(fork, "--check");
    NodeAssert.equal(unconfigured.status, 1, unconfigured.stdout + unconfigured.stderr);
    NodeAssert.match(unconfigured.stdout, /^fork\/workflows doesn't type-check /m);
    NodeFS.rmSync(NodePath.join(fork, "node_modules"));
    const untyped = merge(fork, "--check");
    NodeAssert.equal(untyped.status, 1, untyped.stdout + untyped.stderr);
    NodeAssert.match(untyped.stdout, /fork\/workflows can't be type-checked: .*vp i/);
  },
);

NodeTest.test(
  "--check fails where an upstream sync moves a server module the workflows' globals import, under the fork's own config",
  NodeFS.existsSync(TSGO) ? {} : { skip: "the repository's dependencies aren't installed" },
  () => {
    // fork/workflows/tsconfig.json as it is, but for its `extends`: what it checks, and how, with the base's skipLibCheck,
    // which takes no error from a .d.ts, an import it can't resolve among them. The globals' file is named as the fork's.
    const workflows = NodePath.join(import.meta.dirname, "workflows");
    const config = JSON.parse(
      NodeFS.readFileSync(NodePath.join(workflows, "tsconfig.json"), "utf8").replace(
        /^\s*\/\/.*$/gm,
        "",
      ),
    );
    const globals = NodeFS.readdirSync(NodePath.join(workflows, "types")).find((name) =>
      name.startsWith("globals."),
    )!;
    const { up, fork } = world({
      upstream: { "a.txt": "one\n", "server/api.ts": 'export const name: string = "api";\n' },
      edited: ["a.txt"],
      fork: {
        "a.txt": "one, the fork's\n",
        "fork/workflows/tsconfig.json": `${JSON.stringify({
          compilerOptions: {
            ...config.compilerOptions,
            strict: true,
            noEmit: true,
            types: [],
            skipLibCheck: true,
            module: "NodeNext",
            moduleResolution: "NodeNext",
            allowImportingTsExtensions: true,
          },
          include: config.include,
          exclude: config.exclude,
        })}\n`,
        [`fork/workflows/types/${globals}`]:
          'import * as Api from "../../../server/api.ts";\n\ndeclare global {\n  const T3: typeof Api;\n}\n',
        "fork/workflows/flow.ts": "export const named: string = T3.name;\n",
      },
      reviewed: {},
    });
    NodeFS.symlinkSync(
      NodePath.join(import.meta.dirname, "..", "node_modules"),
      NodePath.join(fork, "node_modules"),
    );
    const typed = merge(fork, "--check");
    NodeAssert.equal(typed.status, 0, typed.stdout + typed.stderr);

    // The daily sync (Node alone, no type-check) takes upstream's move; the Fork job's --check after it must see it.
    upstreamCommits(up, {}, { "server/api.ts": "server/moved.ts" });
    const synced = merge(fork);
    NodeAssert.equal(synced.status, 0, synced.stdout + synced.stderr);
    const checked = merge(fork, "--check");
    NodeAssert.equal(checked.status, 1, checked.stdout + checked.stderr);
    NodeAssert.match(
      checked.stdout,
      new RegExp(
        `^ {2}fork/workflows/types/${globals.replaceAll(".", "\\.")}\\(1,\\d+\\): error TS2307: `,
        "m",
      ),
    );
  },
);

// fork/sync-ultra.sh --baseline runs these tests on upstream's own tree with fork/ alone: there is no FORK.md, and .github/
// is upstream's, which no list of the fork's holds. Only there is FORK.md missing.
const ROOT = NodePath.join(import.meta.dirname, "..");
const BASELINE = NodeFS.existsSync(NodePath.join(ROOT, "FORK.md"))
  ? {}
  : {
      skip: "upstream's own tree (fork/sync-ultra.sh --baseline, no FORK.md): no list of the fork's holds its .github/",
    };
const LIST_TEST = "the fork's list holds every file under .github/ of this tree as it is";

/**
 * The files under <root>/.github/ that the list doesn't name as they are, read as fork/upstream-merge.sh reads both: the list
 * from a "#" on is a comment, then a blob id, white space and a path; a file is its content's blob, a link its target's
 * text's, as git holds it. Anything else there git can't hold as read, and throws.
 */
function unread(root: string, list: string): string[] {
  const listed = new Set(
    list
      .split("\n")
      .map((line) => /^([^ \t]+)[ \t]+(.+)$/.exec(line.replace(/#.*/, "")))
      .filter((match) => match !== null)
      .map(([, id, path]) => `${id}\t${path}`),
  );
  return NodeFS.readdirSync(NodePath.join(root, ".github"), { recursive: true, encoding: "utf8" })
    .map((name) => `.github/${name.split(NodePath.sep).join("/")}`)
    .sort()
    .filter((name) => {
      const at = NodePath.join(root, name);
      const kind = NodeFS.lstatSync(at);
      if (kind.isDirectory()) return false;
      if (!kind.isFile() && !kind.isSymbolicLink())
        throw new Error(`${name} is neither a file nor a link`);
      const content = kind.isSymbolicLink() ? NodeFS.readlinkSync(at) : NodeFS.readFileSync(at);
      return !listed.has(`${blob(content)}\t${name}`);
    });
}

NodeTest.test(LIST_TEST, BASELINE, () => {
  // The files themselves, not git: a gate runs in an exported tree with no .git (.github/workflows/ultra.yml).
  NodeAssert.ok(
    NodeFS.readdirSync(NodePath.join(ROOT, ".github")).length > 0,
    "no files under .github/",
  );
  const list = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "reviewed-github.txt"),
    "utf8",
  );
  NodeAssert.deepEqual(
    unread(ROOT, list),
    [],
    "files under .github/ not in fork/reviewed-github.txt as they are",
  );
});

NodeTest.test("the list is read as the script reads it, and a link as git holds it", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-reviewed-"));
  try {
    NodeFS.mkdirSync(NodePath.join(root, ".github/workflows"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, ".github/workflows/a.yml"), "name: a\n");
    NodeFS.symlinkSync("a.yml", NodePath.join(root, ".github/workflows/b.yml"));
    const a = blob("name: a\n");
    // A tab between, and a comment from its "#" on: as the script reads them (white space before a "#" would stay in the path).
    const listed = `# read\n${a}\t.github/workflows/a.yml#read by a person\n`;
    NodeAssert.deepEqual(unread(root, listed), [".github/workflows/b.yml"]);
    // The link is its target's text to git ("a.yml"), never what it points at.
    NodeAssert.deepEqual(unread(root, `${listed}${a}  .github/workflows/b.yml\n`), [
      ".github/workflows/b.yml",
    ]);
    NodeAssert.deepEqual(unread(root, `${listed}${blob("a.yml")}  .github/workflows/b.yml\n`), []);
    // Anything else there fails.
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(root, ".github/workflows/pipe")]);
    NodeAssert.throws(
      () => unread(root, listed),
      /\.github\/workflows\/pipe is neither a file nor a link/,
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test(
  "the list's test runs on the fork's tree, and is skipped, saying so, on upstream's own",
  BASELINE,
  () => {
    const read = (tree: string) => {
      const ran = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--test",
          `--test-name-pattern=${LIST_TEST}`,
          NodePath.join(tree, "fork", "upstream-merge.test.ts"),
        ],
        { encoding: "utf8", env: { PATH: env.PATH, HOME: home } },
      );
      const count = (what: string) =>
        Number(new RegExp(`^ℹ ${what} (\\d+)$`, "m").exec(ran.stdout)?.[1]);
      return {
        status: ran.status,
        pass: count("pass"),
        skipped: count("skipped"),
        out: ran.stdout,
      };
    };
    const tree = NodeFS.mkdtempSync(NodePath.join(home, "tree-"));
    write(tree, { ".github/workflows/ci.yml": CI });
    NodeFS.mkdirSync(NodePath.join(tree, "fork"));
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, "upstream-merge.test.ts"),
      NodePath.join(tree, "fork", "upstream-merge.test.ts"),
    );
    NodeFS.writeFileSync(
      NodePath.join(tree, "fork", "reviewed-github.txt"),
      `${blob(CI)}  .github/workflows/ci.yml\n`,
    );
    // Upstream's own tree, as --baseline makes it: fork/ beside upstream's files, and no FORK.md.
    const upstream = read(tree);
    NodeAssert.equal(upstream.status, 0, upstream.out);
    NodeAssert.deepEqual([upstream.pass, upstream.skipped], [0, 1], upstream.out);
    NodeAssert.match(
      upstream.out,
      /# upstream's own tree \(fork\/sync-ultra\.sh --baseline, no FORK\.md\)/,
    );
    // The fork's tree: it runs, and holds.
    write(tree, { "FORK.md": forkMd([]) });
    const fork = read(tree);
    NodeAssert.deepEqual([fork.status, fork.pass, fork.skipped], [0, 1, 0], fork.out);
  },
);

NodeTest.test(
  "added kit files under .agents/ stay outside FORK.md's table while edits to upstream .agents/ files still fail",
  () => {
    const { fork } = world({
      upstream: {
        "a.txt": "upstream\n",
        ".agents/skills/upstream-skill/SKILL.md": "upstream skill\n",
      },
      fork: {
        ".agents/STANDARD.md": "invincible standard\n",
        ".agents/skills/code-review/SKILL.md": "invincible skill\n",
      },
      reviewed: {},
    });
    const addedOnly = merge(fork, "--check");
    NodeAssert.equal(addedOnly.status, 0, addedOnly.stdout + addedOnly.stderr);

    // Editing an upstream file under .agents/ still fails the table check unless listed in FORK.md.
    write(fork, { ".agents/skills/upstream-skill/SKILL.md": "changed skill\n" });
    git(fork, "add", ".agents/skills/upstream-skill/SKILL.md");
    git(fork, "commit", "-qm", "edit upstream skill");
    const editedUpstream = merge(fork, "--check");
    NodeAssert.notEqual(editedUpstream.status, 0, "editing upstream .agents/ file must fail");
    NodeAssert.match(
      editedUpstream.stdout + editedUpstream.stderr,
      /\.agents\/skills\/upstream-skill\/SKILL\.md/,
    );
  },
);
