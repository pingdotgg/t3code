/* oxlint-disable effecttsgo/node-builtin-import -- host repository test inspects real git bare repo files */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  captureWorkTree,
  FETCH,
  fetchFromArchive,
  fetchFromVm,
  holdCaptureTurn,
  hostRepositoryPath,
  importEntries,
  makeHostRepository,
  SliceClock,
  SliceMillis,
} from "./hostRepository.ts";
import { CALL_DEADLINE_MS } from "./hostGit.ts";
import { RouteOwner, RouteTop } from "./vmScope.ts";

const LINUX = HostProcess.Platform.defaultValue() === "linux";
const REPO = NodePath.resolve(import.meta.dirname, "../../../..");
const PYTHON = NodeChildProcess.spawnSync("sh", ["-c", "command -v python3"], {
  encoding: "utf8",
}).stdout.trim();

// client.py's stand-in, which git-remote-invz can't tell from it: the VM's repository served by git upload-pack, here on
// the host, as the VM serves its own.
const STAND_IN_CLIENT = `import os, sys
route_file, project, mode = sys.argv[1:4]
if mode != "--git-upload-pack":
    sys.exit(78)
os.execvp("git", ["git", "upload-pack", "--strict", os.path.join(project, ".git")])
`;

// One that tells the test it runs, by its pid on the socket the route file's place names, and never answers git.
const SILENT_CLIENT = `import os, signal, socket, sys
told = socket.socket(socket.AF_UNIX)
told.connect(sys.argv[1])
told.sendall(str(os.getpid()).encode())
while True:
    signal.pause()
`;

// One that sends more than any bound a test sets: a ref advertisement git reads to its end, which never comes.
const ENDLESS_CLIENT = `import sys
out = sys.stdout.buffer
for n in range(20000):
    line = f"{'1' * 40} refs/heads/b{n}\\n".encode()
    out.write(b"%04x" % (len(line) + 4) + line)
out.flush()
`;

const ROOMY_FETCH = { deadline: "1 minute", maxBytes: 1 << 30 } as const;

// One that says 1 MB on its stderr, within the fetch's byte bound, and ends refused.
const LOUD_CLIENT = `import sys
sys.stderr.buffer.write(b"said\\n" * 200000)
sys.stderr.flush()
sys.exit(1)
`;

// A VM's view, short of a VM: a mount namespace of its own, where a tmpfs hides what's outside it. As root that's
// unshare --mount; otherwise a user namespace's root, where the system allows one. Neither, and the test can't run.
const CONFINE = (() => {
  if (!LINUX) return null;
  const confine =
    NodeOS.userInfo().uid === 0
      ? ["unshare", "--mount"]
      : ["unshare", "--user", "--map-root-user", "--mount"];
  const tried = NodeChildProcess.spawnSync(confine[0]!, [
    ...confine.slice(1),
    "sh",
    "-c",
    "mount -t tmpfs none /mnt",
  ]);
  return tried.status === 0 ? confine : null;
})();

// client.py's stand-in for a confined VM: upload-pack run where the route file's "hide" folders are empty tmpfs.
const CONFINED_CLIENT = `import json, os, shlex, sys
route_file, project, mode = sys.argv[1:4]
if mode != "--git-upload-pack":
    sys.exit(78)
route = json.load(open(route_file))
script = "".join(f"mount -t tmpfs none {shlex.quote(folder)} && " for folder in route["hide"])
script += "exec git upload-pack --strict " + shlex.quote(os.path.join(project, ".git"))
os.execvp(route["confine"][0], [*route["confine"], "sh", "-c", script])
`;

// The tests' own git, on their own repositories alone: none of the caller's GIT_*, and no user's or system's config.
const OWN_GIT_ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** The tests' own git's environment, with git reading the objects in `objects` as a repository's own too. */
const withAlternates = (objects: string) => ({
  ...OWN_GIT_ENV,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
});

/** PATH with `bin` first, for a stand-in git a test puts there: set, and a way to put it back. */
const pathFirst = (bin: string) => {
  const was = process.env.PATH;
  process.env.PATH = `${bin}:${was ?? "/usr/bin:/bin"}`;
  return () => {
    process.env.PATH = was;
  };
};

const home = () =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "host-repo-")));

/** The test's own look into a repository. */
const git = (gitDir: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["--git-dir", gitDir, ...args], {
    encoding: "utf8",
    env: OWN_GIT_ENV,
  });

/** `ref`'s tree, recursively: each entry's mode, object and path, exactly as named. */
const treeOf = (gitDir: string, ref: string) =>
  git(gitDir, "ls-tree", "-r", "-z", ref)
    .split("\0")
    .filter((line) => line !== "")
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode, , id] = line.slice(0, tab).split(" ");
      return { mode, id: id!, path: line.slice(tab + 1) };
    });

/**
 * A socket in `h` the silent client tells it runs on, held open by it, so it closes as the client ends. Killed with git's
 * group, client.py holds none of git's output, so a fetch can end before it has, and under load does.
 */
const told = (h: string, name = "told") => {
  const path = NodePath.join(h, `${name}.sock`);
  const server = NodeNet.createServer();
  const running = new Promise<{ readonly ended: Promise<void> }>((resolve) =>
    server.once("connection", (socket) => {
      const ended = new Promise<void>((closed) => socket.once("close", () => closed()));
      socket.once("data", () => resolve({ ended }));
    }),
  );
  server.listen(path);
  return { path, running, close: () => server.close() };
};

describe("the host's own repository for a routed project", () => {
  it.effect(
    "is made bare in the zone's home, its folder the user's alone, every object it takes checked, no hook",
    () =>
      Effect.gen(function* () {
        const h = home();
        const gitDir = hostRepositoryPath(h, "/home/invz-z/projects/web");
        assert.match(gitDir, new RegExp(`^${h}/\\.invz/repos/[0-9a-f]{64}\\.git$`));
        assert.deepStrictEqual(yield* makeHostRepository(gitDir, "sha256"), {
          kind: "made",
          gitDir,
        });
        assert.equal(git(gitDir, "rev-parse", "--is-bare-repository").trim(), "true");
        assert.equal(git(gitDir, "rev-parse", "--show-object-format").trim(), "sha256");
        for (const [key, value] of [
          ["transfer.fsckobjects", "true"],
          ["fetch.fsckobjects", "true"],
          ["receive.fsckobjects", "true"],
          ["core.hookspath", "/dev/null"],
        ] as const) {
          assert.equal(git(gitDir, "config", "--get", key).trim(), value, key);
        }
        assert.equal(NodeFS.statSync(NodePath.dirname(gitDir)).mode & 0o777, 0o700);
      }),
  );

  it.effect(
    "a link is stored as a link, its target the data, never what it names; a name with a newline is that name",
    () =>
      Effect.gen(function* () {
        const gitDir = hostRepositoryPath(home(), "/p");
        yield* makeHostRepository(gitDir, "sha1");
        const odd = 'line\nbreak "quoted" \\back.txt';
        const imported = yield* importEntries(
          gitDir,
          "refs/invz/captures/test",
          [
            { kind: "link", path: "docs/passwd", target: Buffer.from("/etc/passwd") },
            { kind: "link", path: "docs/odd", target: Buffer.from([0x2f, 0xff, 0x0a]) },
            {
              kind: "file",
              path: "bin/run",
              executable: true,
              content: Buffer.from("#!/bin/sh\n"),
            },
            { kind: "file", path: odd, executable: false, content: Buffer.from("x\n") },
          ],
          0,
        );
        assert.equal(imported.kind, "imported", JSON.stringify(imported));
        const tree = treeOf(gitDir, "refs/invz/captures/test");
        assert.deepStrictEqual(
          tree.map(({ mode, path }) => [mode, path]),
          [
            ["100755", "bin/run"],
            ["120000", "docs/odd"],
            ["120000", "docs/passwd"],
            ["100644", odd],
          ],
        );
        const blob = (id: string) =>
          NodeChildProcess.execFileSync("git", ["--git-dir", gitDir, "cat-file", "blob", id], {
            env: OWN_GIT_ENV,
          });
        assert.isTrue(blob(tree[1]!.id).equals(Buffer.from([0x2f, 0xff, 0x0a])));
        assert.equal(blob(tree[2]!.id).toString("utf8"), "/etc/passwd");
      }),
  );

  it.effect(
    "its folder, already there, is made the user's alone; a link there is refused, nothing made where it leads",
    () =>
      Effect.gen(function* () {
        const h = home();
        const repos = NodePath.join(h, ".invz", "repos");
        NodeFS.mkdirSync(repos, { recursive: true });
        NodeFS.chmodSync(repos, 0o755);
        assert.equal((yield* makeHostRepository(hostRepositoryPath(h, "/p"), "sha1")).kind, "made");
        assert.equal(NodeFS.statSync(repos).mode & 0o777, 0o700);
        const other = home();
        const elsewhere = NodePath.join(other, "elsewhere");
        NodeFS.mkdirSync(elsewhere);
        NodeFS.mkdirSync(NodePath.join(other, ".invz"));
        NodeFS.symlinkSync(elsewhere, NodePath.join(other, ".invz", "repos"));
        const linked = yield* makeHostRepository(hostRepositoryPath(other, "/p"), "sha1");
        assert.equal(linked.kind, "refused", JSON.stringify(linked));
        assert.deepStrictEqual(NodeFS.readdirSync(elsewhere), []);
      }),
  );

  it.effect("an import fast-import refuses leaves no crash report in the repository", () =>
    Effect.gen(function* () {
      const gitDir = hostRepositoryPath(home(), "/p");
      yield* makeHostRepository(gitDir, "sha1");
      const imported = yield* importEntries(
        gitDir,
        "refs/invz/captures/bad",
        [{ kind: "file", path: "a//b", executable: false, content: Buffer.from("x\n") }],
        0,
      );
      assert.equal(imported.kind, "refused", JSON.stringify(imported));
      assert.deepStrictEqual(
        NodeFS.readdirSync(gitDir).filter((name) => name.startsWith("fast_import_crash_")),
        [],
      );
    }),
  );

  it.effect(
    "a capture says the commit it wrote, though another capture moves its ref meanwhile",
    () =>
      Effect.gen(function* () {
        const h = home();
        const gitDir = hostRepositoryPath(h, "/projects/p");
        yield* makeHostRepository(gitDir, "sha1");
        const ref = "refs/invz/captures/raced";
        const file = (path: string, text: string) =>
          ({ kind: "file", path, executable: false, content: Buffer.from(text) }) as const;
        yield* importEntries(
          gitDir,
          "refs/invz/captures/other",
          [file("theirs.txt", "theirs\n")],
          0,
        );
        const theirs = git(gitDir, "rev-parse", "refs/invz/captures/other").trim();
        // git as it is, but once this capture has moved its ref, another capture moves the same ref to its commit.
        const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim();
        const bin = NodePath.join(h, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          [
            "#!/bin/sh",
            `case " $* " in *" update-ref ${ref} "*) '${real}' "$@"; said=$?; '${real}' update-ref ${ref} ${theirs}; exit $said;; esac`,
            `exec '${real}' "$@"`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const mine = yield* Effect.acquireUseRelease(
          Effect.sync(() => pathFirst(bin)),
          () => importEntries(gitDir, ref, [file("mine.txt", "mine\n")], 0),
          (putBack) => Effect.sync(putBack),
        );
        assert.equal(mine.kind, "imported", JSON.stringify(mine));
        assert.equal(
          git(gitDir, "rev-parse", ref).trim(),
          theirs,
          "the other capture moved the ref",
        );
        const said = mine.kind === "imported" ? mine : null;
        assert.deepStrictEqual(
          treeOf(gitDir, said?.tree ?? "").map(({ path: named }) => named),
          ["mine.txt"],
        );
        assert.equal(git(gitDir, "rev-parse", `${said?.commit ?? ""}^{tree}`).trim(), said?.tree);
      }),
  );

  /**
   * In `h`'s bin, git as it is, but a call whose arguments hold one of `holds` runs the silent client on a socket of its
   * own, which tells the test it runs, and never answers: those sockets, in order.
   */
  const silentWhere = (h: string, holds: ReadonlyArray<string>) => {
    NodeFS.writeFileSync(NodePath.join(h, "silent.py"), SILENT_CLIENT);
    const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    const sockets = holds.map((_, index) => told(h, `held-${index}`));
    const bin = NodePath.join(h, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(
      NodePath.join(bin, "git"),
      [
        "#!/bin/sh",
        'case " $* " in',
        ...holds.map(
          (held, index) =>
            `  *" ${held} "*) exec '${PYTHON}' -I '${h}/silent.py' '${sockets[index]!.path}';;`,
        ),
        "esac",
        `exec '${real}' "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return sockets;
  };

  const file = (path: string, text: string) =>
    ({ kind: "file", path, executable: false, content: Buffer.from(text) }) as const;

  it.effect.skipIf(PYTHON === "")(
    "an import interrupted once its commit is made leaves no ref of its own, and the ref it would move as it was",
    () =>
      Effect.gen(function* () {
        const h = home();
        const gitDir = hostRepositoryPath(h, "/projects/p");
        yield* makeHostRepository(gitDir, "sha1");
        const ref = "refs/invz/captures/interrupted";
        yield* importEntries(gitDir, ref, [file("before.txt", "before\n")], 0);
        const before = git(gitDir, "rev-parse", ref).trim();
        // The tree's lookup after fast-import never answers, as one the checkpoint service's timeout cuts off.
        const [lookup] = silentWhere(h, ["rev-parse"]);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => pathFirst(NodePath.join(h, "bin"))),
          () =>
            Effect.gen(function* () {
              const importing = yield* importEntries(
                gitDir,
                ref,
                [file("after.txt", "after\n")],
                0,
              ).pipe(Effect.forkChild({ startImmediately: true }));
              yield* Effect.promise(() => lookup!.running);
              yield* Fiber.interrupt(importing);
            }),
          (putBack) =>
            Effect.sync(() => {
              putBack();
              lookup!.close();
            }),
        );
        assert.equal(
          git(gitDir, "for-each-ref", "refs/invz/import").trim(),
          "",
          "its own ref is left",
        );
        assert.equal(
          git(gitDir, "rev-parse", ref).trim(),
          before,
          "the ref it would move was moved",
        );
      }),
  );

  it.effect.skipIf(PYTHON === "")(
    "an interrupted import's own ref, its deletion never answering, goes no later than the deadline, nor the interrupt",
    () =>
      Effect.gen(function* () {
        const h = home();
        const gitDir = hostRepositoryPath(h, "/projects/p");
        yield* makeHostRepository(gitDir, "sha1");
        const [lookup, deletion] = silentWhere(h, ["rev-parse", "update-ref -d"]);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => pathFirst(NodePath.join(h, "bin"))),
          () =>
            Effect.gen(function* () {
              const importing = yield* importEntries(
                gitDir,
                "refs/invz/captures/interrupted",
                [file("a.txt", "a\n")],
                0,
              ).pipe(Effect.forkChild({ startImmediately: true }));
              yield* Effect.promise(() => lookup!.running);
              const interrupting = yield* Fiber.interrupt(importing).pipe(
                Effect.forkChild({ startImmediately: true }),
              );
              // The deletion, the import's finalizer, runs and never answers: its deadline ends it, and the interrupt.
              yield* Effect.promise(() => deletion!.running);
              yield* TestClock.adjust(Duration.millis(CALL_DEADLINE_MS));
              yield* Fiber.join(interrupting);
            }),
          (putBack) =>
            Effect.sync(() => {
              putBack();
              lookup!.close();
              deletion!.close();
            }),
        );
      }),
  );

  it("nothing on a held capture's path forks a fiber, which would inherit the turn it holds", () => {
    // The routed capture's own modules, from baselineTurn down to the walk. Lines are read whole, so a comment naming a
    // fork fails it too: a false alarm, never a fork missed.
    const files = [
      "hostCheckpoints.ts",
      "hostRepository.ts",
      "vmWorkTree.ts",
      "vmScope.ts",
      "hostGit.ts",
    ];
    const fork =
      /\b(?:Effect\.fork\w*|forkDaemon|forkIn|forkScoped|runFork\w*|Fiber(?:Set|Map|Handle)\.run\w*|Effect\.run(?:Promise|Sync|Fork)\w*)\b/;
    const forks = files.flatMap((file) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8")
        .split("\n")
        .flatMap((line, at) => (fork.test(line) ? [`${file}:${at + 1}`] : [])),
    );
    assert.deepStrictEqual(forks, []);
  });

  it.effect("a ref a capture may not write is refused, and nothing is made", () =>
    Effect.gen(function* () {
      const gitDir = hostRepositoryPath(home(), "/p");
      yield* makeHostRepository(gitDir, "sha1");
      for (const ref of ["HEAD", "refs/../../x", "refs/a b", "main"]) {
        const imported = yield* importEntries(gitDir, ref, [], 0);
        assert.equal(imported.kind, "refused", ref);
      }
      assert.equal(git(gitDir, "for-each-ref").trim(), "");
    }),
  );

  it.effect(
    "a capture held in another host repository's turn is refused, never a second turn",
    () =>
      Effect.gen(function* () {
        const h = home();
        const project = NodePath.join(h, "project");
        NodeFS.mkdirSync(project);
        NodeFS.writeFileSync(NodePath.join(project, "f"), "f\n");
        const [gitDir, other] = [hostRepositoryPath(h, project), hostRepositoryPath(h, "/other")];
        yield* makeHostRepository(gitDir, "sha1");
        let walked = 0;
        const captured = yield* holdCaptureTurn(
          other,
          Duration.seconds(1),
          () => "busy" as const,
        )(
          captureWorkTree({
            gitDir,
            project,
            ref: "refs/invz/captures/1",
            bounds: { fileBytes: 1 << 20, entries: 100, totalBytes: 1 << 20 },
            platform: HostProcess.Platform.defaultValue(),
            when: 0,
            leaveOut: () => {
              walked += 1;
              return false;
            },
          }),
        );
        assert.deepStrictEqual(captured, {
          kind: "refused",
          reason: `a capture into ${gitDir} can't run in ${other}'s capture turn`,
        });
        assert.equal(walked, 0, "entries the walk met");
        assert.equal(git(gitDir, "for-each-ref").trim(), "");
      }),
  );
});

describe("the host's own repository reads no user's or system's config", () => {
  // A user config naming hooks, two ways: a hooks folder, and a hook by name (git 2.54 and later).
  const h = home();
  const marker = NodePath.join(h, "hook-ran");
  const before = process.env.GIT_CONFIG_GLOBAL;
  beforeAll(() => {
    const hook = NodePath.join(h, "hook.sh");
    NodeFS.writeFileSync(hook, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const hooks = NodePath.join(h, "hooks");
    NodeFS.mkdirSync(hooks);
    NodeFS.copyFileSync(hook, NodePath.join(hooks, "reference-transaction"));
    NodeFS.chmodSync(NodePath.join(hooks, "reference-transaction"), 0o755);
    const user = NodePath.join(h, "gitconfig");
    NodeFS.writeFileSync(
      user,
      `[core]\n\thooksPath = ${hooks}\n[hook "trap"]\n\tcommand = ${hook}\n\tevent = reference-transaction\n`,
    );
    process.env.GIT_CONFIG_GLOBAL = user;
  });
  afterAll(() => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  });

  it.effect("a hook either names never runs, on a capture or anywhere", () =>
    Effect.gen(function* () {
      const gitDir = hostRepositoryPath(h, "/p");
      yield* makeHostRepository(gitDir, "sha1");
      const imported = yield* importEntries(gitDir, "refs/invz/captures/hooked", [], 0);
      assert.equal(imported.kind, "imported", JSON.stringify(imported));
      assert.isFalse(NodeFS.existsSync(marker), "a hook the user's config names ran");
    }),
  );
});

describe("the host's own repository takes none of the caller's GIT_* environment", () => {
  // Each changes what git init makes, one way each: a template copied in, the default branch, shared permissions.
  const h = home();
  const templates = NodePath.join(h, "templates");
  const set = {
    GIT_TEMPLATE_DIR: templates,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "init.defaultBranch",
    GIT_CONFIG_VALUE_0: "from-count",
    GIT_CONFIG_PARAMETERS: "'core.sharedrepository'='0666'",
  };
  const before = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]));
  beforeAll(() => {
    NodeFS.mkdirSync(templates);
    NodeFS.writeFileSync(NodePath.join(templates, "from-template-dir"), "x\n");
    Object.assign(process.env, set);
  });
  afterAll(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it.effect("no template, config or setting of theirs reaches what git makes there", () =>
    Effect.gen(function* () {
      const gitDir = hostRepositoryPath(h, "/p");
      assert.equal((yield* makeHostRepository(gitDir, "sha1")).kind, "made");
      const text = (name: string) => NodeFS.readFileSync(NodePath.join(gitDir, name), "utf8");
      assert.deepStrictEqual(
        {
          template: NodeFS.existsSync(NodePath.join(gitDir, "from-template-dir")),
          defaultBranch: text("HEAD").includes("from-count"),
          shared: text("config").includes("shared"),
        },
        { template: false, defaultBranch: false, shared: false },
      );
    }),
  );
});

describe.runIf(PYTHON !== "")("the VM's commits fetched into the host's own repository", () => {
  it.effect("through invz:: alone: its branches and HEAD, no tag, every object checked", () =>
    Effect.gen(function* () {
      const h = home();
      const project = NodePath.join(h, "project");
      NodeFS.mkdirSync(project);
      const work = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
          { cwd: project, encoding: "utf8", env: OWN_GIT_ENV },
        ).trim();
      work("init", "-q", "-b", "main");
      work("commit", "-q", "--allow-empty", "-m", "base");
      work("branch", "feature");
      work("tag", "v1");
      const head = work("rev-parse", "main");
      const helpers = NodePath.join(h, "helpers");
      NodeFS.mkdirSync(helpers);
      NodeFS.copyFileSync(
        NodePath.join(REPO, "fork/ultra/vm/git-remote-invz"),
        NodePath.join(helpers, "git-remote-invz"),
      );
      NodeFS.chmodSync(NodePath.join(helpers, "git-remote-invz"), 0o755);
      NodeFS.writeFileSync(NodePath.join(helpers, "client.py"), STAND_IN_CLIENT);
      const gitDir = hostRepositoryPath(h, project);
      yield* makeHostRepository(gitDir, "sha1");
      const fetched = yield* fetchFromVm({
        gitDir,
        project,
        routeFile: NodePath.join(h, "vm-route.json"),
        helpers,
        ...ROOMY_FETCH,
      });
      assert.deepStrictEqual(fetched, { kind: "fetched" });
      assert.deepStrictEqual(
        git(gitDir, "for-each-ref", "--format=%(refname) %(objectname)").trim().split("\n"),
        [
          `refs/invz/vm/HEAD ${head}`,
          `refs/invz/vm/heads/feature ${head}`,
          `refs/invz/vm/heads/main ${head}`,
        ],
      );
      git(gitDir, "fsck", "--strict", "--no-dangling");
    }),
  );

  it.effect("its HEAD unborn, the VM's branches are fetched all the same, and no HEAD", () =>
    Effect.gen(function* () {
      const h = home();
      const project = NodePath.join(h, "project");
      NodeFS.mkdirSync(project);
      const work = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
          { cwd: project, encoding: "utf8", env: OWN_GIT_ENV },
        ).trim();
      work("init", "-q", "-b", "main");
      work("commit", "-q", "--allow-empty", "-m", "base");
      work("symbolic-ref", "HEAD", "refs/heads/gone");
      const main = work("rev-parse", "main");
      const helpers = NodePath.join(h, "helpers");
      NodeFS.mkdirSync(helpers);
      NodeFS.copyFileSync(
        NodePath.join(REPO, "fork/ultra/vm/git-remote-invz"),
        NodePath.join(helpers, "git-remote-invz"),
      );
      NodeFS.chmodSync(NodePath.join(helpers, "git-remote-invz"), 0o755);
      NodeFS.writeFileSync(NodePath.join(helpers, "client.py"), STAND_IN_CLIENT);
      const gitDir = hostRepositoryPath(h, project);
      yield* makeHostRepository(gitDir, "sha1");
      const fetched = yield* fetchFromVm({
        gitDir,
        project,
        routeFile: NodePath.join(h, "vm-route.json"),
        helpers,
        ...ROOMY_FETCH,
      });
      assert.deepStrictEqual(fetched, { kind: "fetched" });
      assert.deepStrictEqual(
        git(gitDir, "for-each-ref", "--format=%(refname) %(objectname)").trim().split("\n"),
        [`refs/invz/vm/heads/main ${main}`],
      );
    }),
  );

  it.effect(
    "an object fsck refuses is refused, the fetch with it, where git unchecked takes it",
    () =>
      Effect.gen(function* () {
        const h = home();
        const project = NodePath.join(h, "project");
        NodeFS.mkdirSync(project);
        const work = (input: string | undefined, ...args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync(
            "git",
            ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
            {
              cwd: project,
              encoding: "utf8",
              env: OWN_GIT_ENV,
              ...(input === undefined ? {} : { input }),
            },
          ).trim();
        work(undefined, "init", "-q", "-b", "main");
        // .gitmodules as a link, which git's own index refuses: made by plumbing, as a VM's git could make it.
        const blob = work("../outside", "hash-object", "-w", "--stdin");
        const tree = work(`120000 blob ${blob}\t.gitmodules\n`, "mktree");
        work(
          undefined,
          "update-ref",
          "refs/heads/main",
          work(undefined, "commit-tree", tree, "-m", "bad"),
        );
        const helpers = NodePath.join(h, "helpers");
        NodeFS.mkdirSync(helpers);
        NodeFS.copyFileSync(
          NodePath.join(REPO, "fork/ultra/vm/git-remote-invz"),
          NodePath.join(helpers, "git-remote-invz"),
        );
        NodeFS.chmodSync(NodePath.join(helpers, "git-remote-invz"), 0o755);
        NodeFS.writeFileSync(NodePath.join(helpers, "client.py"), STAND_IN_CLIENT);
        const gitDir = hostRepositoryPath(h, project);
        yield* makeHostRepository(gitDir, "sha1");
        const fetched = yield* fetchFromVm({
          gitDir,
          project,
          routeFile: NodePath.join(h, "vm-route.json"),
          helpers,
          ...ROOMY_FETCH,
        });
        assert.equal(fetched.kind, "refused");
        assert.match(fetched.kind === "refused" ? fetched.reason : "", /gitmodulesSymlink/);
        assert.equal(git(gitDir, "for-each-ref").trim(), "");
        // The same, unchecked, is taken: it's the check that refuses it.
        const unchecked = NodePath.join(h, "unchecked.git");
        NodeChildProcess.execFileSync("git", ["init", "-q", "--bare", unchecked], {
          env: OWN_GIT_ENV,
        });
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "transfer.fsckObjects=false",
            "-c",
            "fetch.fsckObjects=false",
            "--git-dir",
            unchecked,
            "fetch",
            "-q",
            NodePath.join(project, ".git"),
            "+refs/heads/*:refs/heads/*",
          ],
          { env: OWN_GIT_ENV },
        );
        assert.notEqual(git(unchecked, "for-each-ref").trim(), "");
      }),
  );

  it("its config allows no transport but invz's own: without that allowance, git refuses invz", () => {
    const h = home();
    const gitDir = NodePath.join(h, "host.git");
    NodeChildProcess.execFileSync("git", ["init", "-q", "--bare", gitDir], { env: OWN_GIT_ENV });
    const ran = NodeChildProcess.spawnSync(
      "git",
      [
        ...FETCH.filter(([key]) => key !== "protocol.invz.allow").flatMap(([key, value]) => [
          "-c",
          `${key}=${value}`,
        ]),
        "--git-dir",
        gitDir,
        "fetch",
        "invz::/p",
        "+refs/heads/*:refs/x/*",
      ],
      { encoding: "utf8", env: OWN_GIT_ENV },
    );
    assert.notEqual(ran.status, 0);
    assert.match(ran.stderr, /transport 'invz' not allowed/);
  });

  describe.runIf(CONFINE !== null)("in a VM that can't see outside its project", () => {
    it.effect(
      "a VM whose .git reaches outside it, by a link, alternates or a commondir, gives the host nothing from there",
      () =>
        Effect.gen(function* () {
          const h = home();
          // Outside the VM: a repository holding a secret, which the VM's repository names three ways.
          const outside = NodePath.join(h, "outside");
          const sh = (cwd: string, input: string | undefined, ...args: ReadonlyArray<string>) =>
            NodeChildProcess.execFileSync(
              "git",
              ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
              {
                cwd,
                encoding: "utf8",
                env: OWN_GIT_ENV,
                ...(input === undefined ? {} : { input }),
              },
            ).trim();
          NodeFS.mkdirSync(outside);
          sh(outside, undefined, "init", "-q", "-b", "main");
          const secret = sh(outside, "SECRET\n", "hash-object", "-w", "--stdin");
          const secretTree = sh(outside, `100644 blob ${secret}\tsecret.txt\n`, "mktree");
          const secretCommit = sh(outside, undefined, "commit-tree", secretTree, "-m", "secret");
          sh(outside, undefined, "update-ref", "refs/heads/main", secretCommit);
          const looseSecret = NodePath.join(
            outside,
            ".git/objects",
            secret.slice(0, 2),
            secret.slice(2),
          );
          const projectFor = (
            name: string,
            reach: (git: string) => string,
            then?: (git: string) => void,
          ) => {
            const project = NodePath.join(h, name);
            NodeFS.mkdirSync(project);
            sh(project, undefined, "init", "-q", "-b", "main");
            sh(project, undefined, "commit", "-q", "--allow-empty", "-m", "base");
            const git = NodePath.join(project, ".git");
            sh(project, undefined, "update-ref", "refs/heads/reach", reach(git));
            then?.(git);
            return project;
          };
          const linked = projectFor("linked", (git) => {
            // The secret's object in the VM's .git as a link to the one outside, and a commit of the VM's naming it.
            const object = NodePath.join(git, "objects", secret.slice(0, 2), secret.slice(2));
            NodeFS.mkdirSync(NodePath.dirname(object), { recursive: true });
            NodeFS.symlinkSync(looseSecret, object);
            const tree = sh(
              NodePath.dirname(git),
              `100644 blob ${secret}\tsecret.txt\n`,
              "mktree",
              "--missing",
            );
            return sh(NodePath.dirname(git), undefined, "commit-tree", tree, "-m", "linked");
          });
          const alternate = projectFor("alternate", (git) => {
            NodeFS.writeFileSync(
              NodePath.join(git, "objects/info/alternates"),
              `${outside}/.git/objects\n`,
            );
            return secretCommit;
          });
          // Last, so the refs it names are outside's: what git there takes for the project's own.
          const common = projectFor(
            "common",
            (git) => sh(NodePath.dirname(git), undefined, "rev-parse", "HEAD"),
            (git) => NodeFS.writeFileSync(NodePath.join(git, "commondir"), `${outside}/.git\n`),
          );
          const helpers = NodePath.join(h, "helpers");
          NodeFS.mkdirSync(helpers);
          NodeFS.copyFileSync(
            NodePath.join(REPO, "fork/ultra/vm/git-remote-invz"),
            NodePath.join(helpers, "git-remote-invz"),
          );
          NodeFS.chmodSync(NodePath.join(helpers, "git-remote-invz"), 0o755);
          NodeFS.writeFileSync(NodePath.join(helpers, "client.py"), CONFINED_CLIENT);
          const routeFile = NodePath.join(h, "vm-route.json");
          NodeFS.writeFileSync(routeFile, JSON.stringify({ confine: CONFINE, hide: [outside] }));
          const has = (gitDir: string, object: string) =>
            NodeChildProcess.spawnSync("git", ["--git-dir", gitDir, "cat-file", "-e", object], {
              env: OWN_GIT_ENV,
            }).status === 0;
          for (const project of [linked, alternate, common]) {
            // The host's git reading the VM's .git itself, as before ADR 6, takes the secret from outside.
            const direct = NodePath.join(h, `direct-${NodePath.basename(project)}.git`);
            NodeChildProcess.execFileSync("git", ["init", "-q", "--bare", direct], {
              env: OWN_GIT_ENV,
            });
            NodeChildProcess.spawnSync(
              "git",
              [
                "--git-dir",
                direct,
                "fetch",
                "-q",
                NodePath.join(project, ".git"),
                "+refs/heads/*:refs/heads/*",
              ],
              { env: OWN_GIT_ENV },
            );
            assert.isTrue(has(direct, secret), `${project}: the host's own git read the secret`);
            // Through the VM, which can't see outside: the secret never reaches the host, and what it took is whole.
            const gitDir = hostRepositoryPath(h, project);
            yield* makeHostRepository(gitDir, "sha1");
            const fetched = yield* fetchFromVm({
              gitDir,
              project,
              routeFile,
              helpers,
              ...ROOMY_FETCH,
            });
            assert.equal(fetched.kind, "refused", `${project}: ${JSON.stringify(fetched)}`);
            assert.isFalse(
              has(gitDir, secret),
              `${project}: the secret reached the host's repository`,
            );
            git(gitDir, "fsck", "--strict", "--no-dangling");
          }
          // A VM repository that reaches nowhere is fetched through the same confinement.
          const clean = NodePath.join(h, "clean");
          NodeFS.mkdirSync(clean);
          sh(clean, undefined, "init", "-q", "-b", "main");
          sh(clean, undefined, "commit", "-q", "--allow-empty", "-m", "base");
          const cleanDir = hostRepositoryPath(h, clean);
          yield* makeHostRepository(cleanDir, "sha1");
          assert.deepStrictEqual(
            yield* fetchFromVm({
              gitDir: cleanDir,
              project: clean,
              routeFile,
              helpers,
              ...ROOMY_FETCH,
            }),
            { kind: "fetched" },
          );
          assert.equal(
            git(cleanDir, "rev-parse", "refs/invz/vm/heads/main").trim(),
            sh(clean, undefined, "rev-parse", "HEAD"),
          );
        }),
    );
  });

  it.effect(
    "each fetch takes the VM's refs as they are: all or none, and none it no longer has",
    () =>
      Effect.gen(function* () {
        const h = home();
        const project = NodePath.join(h, "project");
        NodeFS.mkdirSync(project);
        const work = (...args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync(
            "git",
            ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
            { cwd: project, encoding: "utf8", env: OWN_GIT_ENV },
          ).trim();
        work("init", "-q", "-b", "main");
        work("commit", "-q", "--allow-empty", "-m", "base");
        work("branch", "feature");
        const helpers = NodePath.join(h, "helpers");
        NodeFS.mkdirSync(helpers);
        NodeFS.copyFileSync(
          NodePath.join(REPO, "fork/ultra/vm/git-remote-invz"),
          NodePath.join(helpers, "git-remote-invz"),
        );
        NodeFS.chmodSync(NodePath.join(helpers, "git-remote-invz"), 0o755);
        NodeFS.writeFileSync(NodePath.join(helpers, "client.py"), STAND_IN_CLIENT);
        const gitDir = hostRepositoryPath(h, project);
        yield* makeHostRepository(gitDir, "sha1");
        const fetch = fetchFromVm({
          gitDir,
          project,
          routeFile: NodePath.join(h, "vm-route.json"),
          helpers,
          ...ROOMY_FETCH,
        });
        const refs = () =>
          git(gitDir, "for-each-ref", "--format=%(refname) %(objectname)").trim().split("\n");
        assert.deepStrictEqual(yield* fetch, { kind: "fetched" });
        const base = work("rev-parse", "main");
        // One ref held: the fetch is refused, and every ref is as it was, none advanced alone.
        work("commit", "-q", "--allow-empty", "-m", "next");
        NodeFS.writeFileSync(NodePath.join(gitDir, "refs/invz/vm/HEAD.lock"), "");
        assert.equal((yield* fetch).kind, "refused");
        assert.deepStrictEqual(refs(), [
          `refs/invz/vm/HEAD ${base}`,
          `refs/invz/vm/heads/feature ${base}`,
          `refs/invz/vm/heads/main ${base}`,
        ]);
        NodeFS.rmSync(NodePath.join(gitDir, "refs/invz/vm/HEAD.lock"));
        // A branch deleted and HEAD unborn since: neither is left behind.
        work("branch", "-D", "feature");
        work("symbolic-ref", "HEAD", "refs/heads/gone");
        assert.deepStrictEqual(yield* fetch, { kind: "fetched" });
        assert.deepStrictEqual(refs(), [`refs/invz/vm/heads/main ${work("rev-parse", "main")}`]);
      }),
  );

  it.effect(
    "what a VM has git print, the server keeps a bounded part of: a refusal's reason stays small",
    () =>
      Effect.gen(function* () {
        const vm = vmServing(LOUD_CLIENT);
        yield* makeHostRepository(vm.gitDir, "sha1");
        const fetched = yield* fetchFromVm({
          gitDir: vm.gitDir,
          project: "/p",
          routeFile: NodePath.join(vm.h, "vm-route.json"),
          helpers: vm.helpers,
          ...ROOMY_FETCH,
        });
        assert.equal(fetched.kind, "refused");
        const reason = fetched.kind === "refused" ? fetched.reason : "";
        assert.isAtMost(reason.length, 64 * 1024 + 200, `${reason.length} characters kept`);
        assert.match(reason, /… and \d+ bytes more, not kept$/);
      }),
  );

  /** A host's repository, and git-remote-invz beside `client` as its client.py, in a home of their own. */
  const vmServing = (client: string) => {
    const h = home();
    const helpers = NodePath.join(h, "helpers");
    NodeFS.mkdirSync(helpers);
    NodeFS.copyFileSync(
      NodePath.join(REPO, "fork/ultra/vm/git-remote-invz"),
      NodePath.join(helpers, "git-remote-invz"),
    );
    NodeFS.chmodSync(NodePath.join(helpers, "git-remote-invz"), 0o755);
    NodeFS.writeFileSync(NodePath.join(helpers, "client.py"), client);
    return { h, helpers, gitDir: hostRepositoryPath(h, "/p") };
  };

  it.effect(
    "a VM that never answers is cut off at the deadline, and nothing git started is left",
    () =>
      Effect.gen(function* () {
        const vm = vmServing(SILENT_CLIENT);
        yield* makeHostRepository(vm.gitDir, "sha1");
        yield* Effect.acquireUseRelease(
          Effect.sync(() => told(vm.h)),
          (socket) =>
            Effect.gen(function* () {
              const fetching = yield* fetchFromVm({
                gitDir: vm.gitDir,
                project: "/p",
                routeFile: socket.path,
                helpers: vm.helpers,
                deadline: "1 minute",
                maxBytes: 1 << 20,
              }).pipe(Effect.forkChild({ startImmediately: true }));
              const client = yield* Effect.promise(() => socket.running);
              yield* TestClock.adjust("1 minute");
              assert.deepStrictEqual(yield* Fiber.join(fetching), {
                kind: "refused",
                reason: "the VM's commits weren't fetched within 60000 ms",
              });
              yield* Effect.promise(() => client.ended);
            }),
          (socket) => Effect.sync(() => socket.close()),
        );
      }),
  );

  it.effect("interrupted, it ends once git has, and nothing git started is left", () =>
    Effect.gen(function* () {
      const vm = vmServing(SILENT_CLIENT);
      yield* makeHostRepository(vm.gitDir, "sha1");
      yield* Effect.acquireUseRelease(
        Effect.sync(() => told(vm.h)),
        (socket) =>
          Effect.gen(function* () {
            const fetching = yield* fetchFromVm({
              gitDir: vm.gitDir,
              project: "/p",
              routeFile: socket.path,
              helpers: vm.helpers,
              ...ROOMY_FETCH,
            }).pipe(Effect.forkChild({ startImmediately: true }));
            const client = yield* Effect.promise(() => socket.running);
            yield* Fiber.interrupt(fetching);
            yield* Effect.promise(() => client.ended);
          }),
        (socket) => Effect.sync(() => socket.close()),
      );
    }),
  );

  it.effect(
    "a VM that sends more than the fetch may take is cut off, and the fetch refused, saying so",
    () =>
      Effect.gen(function* () {
        const vm = vmServing(ENDLESS_CLIENT);
        yield* makeHostRepository(vm.gitDir, "sha1");
        const fetched = yield* fetchFromVm({
          gitDir: vm.gitDir,
          project: "/p",
          routeFile: NodePath.join(vm.h, "vm-route.json"),
          helpers: vm.helpers,
          deadline: "1 minute",
          maxBytes: 65536,
        });
        assert.equal(fetched.kind, "refused");
        assert.match(
          fetched.kind === "refused" ? fetched.reason : "",
          /the VM sent more than 65536 bytes, more than a fetch from it may take/,
        );
        assert.equal(git(vm.gitDir, "for-each-ref").trim(), "");
      }),
  );
});

describe.runIf(LINUX)(
  "a routed project's working tree captured into the host's own repository",
  () => {
    /** The descriptors this process holds in `folder`, as /proc/self/fd says where each leads. */
    const heldIn = (folder: string) => {
      const real = NodeFS.realpathSync(folder);
      return NodeFS.readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return NodeFS.readlinkSync(`/proc/self/fd/${fd}`).startsWith(real);
        } catch {
          return false;
        }
      });
    };

    it.effect(
      "is read as data and imported: a link stays a link, a FIFO and .git are skipped",
      () =>
        Effect.gen(function* () {
          const h = home();
          const project = NodePath.join(h, "project");
          NodeFS.mkdirSync(NodePath.join(project, ".git"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(project, "main.ts"), "export {};\n");
          NodeFS.symlinkSync("/etc/passwd", NodePath.join(project, "passwd"));
          NodeChildProcess.execFileSync("mkfifo", [NodePath.join(project, "pipe")]);
          const gitDir = hostRepositoryPath(h, project);
          yield* makeHostRepository(gitDir, "sha1");
          const captured = yield* captureWorkTree({
            gitDir,
            project,
            ref: "refs/invz/captures/1",
            bounds: { fileBytes: 1 << 20, entries: 100, totalBytes: 1 << 20 },
            platform: "linux",
            when: 0,
          });
          assert.equal(captured.kind, "captured", JSON.stringify(captured));
          assert.deepStrictEqual(
            treeOf(gitDir, "refs/invz/captures/1").map(({ mode, path }) => [mode, path]),
            [
              ["100644", "main.ts"],
              ["120000", "passwd"],
            ],
          );
          assert.deepStrictEqual(captured.kind === "captured" ? captured.skipped : [], [
            { path: ".git", why: "a repository's own git" },
            { path: "pipe", why: "a FIFO" },
          ]);
        }),
    );

    it.effect(
      "a large capture keeps the event loop turning: its walk and its stream are built in slices",
      () =>
        Effect.gen(function* () {
          const h = home();
          const project = NodePath.join(h, "project");
          // A walk held the event loop for about 700 ms over 20,000 files, all at once (R6).
          for (let i = 0; i < 20_000; i++) {
            const folder = NodePath.join(project, `d${Math.floor(i / 100)}`);
            if (i % 100 === 0) NodeFS.mkdirSync(folder, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(folder, `f${i}`), `file ${i}\n`);
          }
          const gitDir = hostRepositoryPath(h, project);
          yield* makeHostRepository(gitDir, "sha1");
          // A slice's time is counted in reads of its clock, never measured: a shared runner's stalls aren't the walk's.
          // Each turn of the event loop closes a tally of the reads made in it, and of the paths the walk met in it.
          const reads: Array<number> = [];
          const paths: Array<number> = [];
          let read = 0;
          let met = 0;
          let turning = false;
          const tally = () => {
            if (turning) return;
            turning = true;
            setImmediate(() => {
              turning = false;
              reads.push(read);
              paths.push(met);
              read = 0;
              met = 0;
            });
          };
          let total = 0;
          const clock = () => {
            tally();
            read += 1;
            total += 1;
            return total;
          };
          const captured = yield* captureWorkTree({
            gitDir,
            project,
            ref: "refs/invz/captures/1",
            bounds: { fileBytes: 1 << 20, entries: 100_000, totalBytes: 1 << 30 },
            platform: "linux",
            when: 0,
            leaveOut: () => {
              tally();
              met += 1;
              return false;
            },
          }).pipe(
            Effect.provideService(SliceClock, clock),
            Effect.provideService(SliceMillis, 100),
          );
          reads.push(read);
          paths.push(met);
          assert.equal(captured.kind, "captured", JSON.stringify(captured).slice(0, 200));
          // Its walk and stream read the clock at each of their steps, 20,200 paths' worth and more.
          assert.isAbove(total, 40_000, "reads of the slice clock");
          // A slice is its first read and 100 steps; the walk's last and the stream's first can share one turn.
          assert.isAtMost(Math.max(...reads), 2 * 101, "the most reads one turn of the loop took");
          assert.isAtMost(Math.max(...paths), 2 * 101, "the most paths the walk met in one turn");
        }),
    );

    it.effect("a capture stopped in its walk closes every descriptor the walk opened", () =>
      Effect.gen(function* () {
        const h = home();
        const project = NodePath.join(h, "project");
        const deep = NodePath.join(project, "a", "b", "c", "d");
        NodeFS.mkdirSync(deep, { recursive: true });
        for (let i = 0; i < 50; i++) NodeFS.writeFileSync(NodePath.join(deep, `f${i}`), `${i}\n`);
        const gitDir = hostRepositoryPath(h, project);
        yield* makeHostRepository(gitDir, "sha1");
        const reached = yield* Deferred.make<void>();
        const capturing = yield* captureWorkTree({
          gitDir,
          project,
          ref: "refs/invz/captures/1",
          bounds: { fileBytes: 1 << 20, entries: 1000, totalBytes: 1 << 20 },
          platform: "linux",
          when: 0,
          leaveOut: (path) => {
            if (path === "a/b/c/d/f10") Deferred.doneUnsafe(reached, Exit.void);
            return false;
          },
        }).pipe(
          Effect.provideService(SliceMillis, 0),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(reached);
        // Stopped in its walk, it holds descriptors in the project: its folders', and a file's it may be reading.
        assert.isAbove(heldIn(project).length, 0);
        yield* Fiber.interrupt(capturing);
        assert.deepStrictEqual(heldIn(project), []);
      }),
    );

    it.effect(
      "a capture's deadline ends it mid-walk: no step after it, and every descriptor closed",
      () =>
        Effect.gen(function* () {
          const h = home();
          const project = NodePath.join(h, "project");
          const deep = NodePath.join(project, "a", "b", "c", "d");
          NodeFS.mkdirSync(deep, { recursive: true });
          for (let i = 0; i < 50; i++) NodeFS.writeFileSync(NodePath.join(deep, `f${i}`), `${i}\n`);
          const gitDir = hostRepositoryPath(h, project);
          yield* makeHostRepository(gitDir, "sha1");
          let steps = 0;
          const reached = yield* Deferred.make<void>();
          const capturing = yield* captureWorkTree({
            gitDir,
            project,
            ref: "refs/invz/captures/1",
            bounds: { fileBytes: 1 << 20, entries: 1000, totalBytes: 1 << 20 },
            platform: "linux",
            when: 0,
            leaveOut: (path) => {
              steps += 1;
              if (path === "a/b/c/d/f10") Deferred.doneUnsafe(reached, Exit.void);
              return false;
            },
          }).pipe(
            Effect.timeoutOption(Duration.seconds(5)),
            Effect.provideService(SliceMillis, 0),
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(reached);
          yield* TestClock.adjust(Duration.seconds(5));
          const at = steps;
          assert.isTrue(Option.isNone(yield* Fiber.join(capturing)), "it ended at its deadline");
          // Its walk stopped where the deadline found it, short of its 54 steps (4 folders, 50 files), and took no more.
          assert.isBelow(at, 54, "steps the walk took before its deadline");
          assert.isAtMost(steps - at, 1, "steps the walk took past its deadline");
          assert.deepStrictEqual(heldIn(project), []);
        }),
    );

    it.effect(
      "two captures of one project take turns: one's walk ends before the other's starts",
      () =>
        Effect.gen(function* () {
          const h = home();
          const [project, other] = [NodePath.join(h, "project"), NodePath.join(h, "other")];
          for (const folder of [project, other]) {
            NodeFS.mkdirSync(folder);
            for (let i = 0; i < 20; i++)
              NodeFS.writeFileSync(NodePath.join(folder, `f${i}`), `${i}\n`);
            yield* makeHostRepository(hostRepositoryPath(h, folder), "sha1");
          }
          const steps: Array<string> = [];
          const capture = (name: string, folder: string) =>
            captureWorkTree({
              gitDir: hostRepositoryPath(h, folder),
              project: folder,
              ref: `refs/invz/captures/${name}`,
              bounds: { fileBytes: 1 << 20, entries: 1000, totalBytes: 1 << 20 },
              platform: "linux",
              when: 0,
              leaveOut: () => {
                steps.push(name);
                return false;
              },
            }).pipe(Effect.provideService(SliceMillis, 0));
          yield* Effect.all([capture("a", project), capture("b", project), capture("c", other)], {
            concurrency: "unbounded",
          });
          // All of one capture's steps, then all of the other's; another project's walk goes on beside them.
          assert.match(
            steps.filter((name) => name !== "c").join(""),
            /^(?:a{20}b{20}|b{20}a{20})$/,
          );
          assert.notMatch(steps.join(""), /^(?:[ab]+c+|c+[ab]+)$/);
        }),
    );

    it.effect(
      "a capture holding its host repository's turn walks in it, never waiting on itself",
      () =>
        Effect.gen(function* () {
          const h = home();
          const project = NodePath.join(h, "project");
          NodeFS.mkdirSync(project);
          NodeFS.writeFileSync(NodePath.join(project, "f"), "f\n");
          const gitDir = hostRepositoryPath(h, project);
          yield* makeHostRepository(gitDir, "sha1");
          const walking = yield* Deferred.make<void>();
          const capturing = yield* holdCaptureTurn(
            gitDir,
            Duration.seconds(30),
            () => "busy" as const,
          )(
            captureWorkTree({
              gitDir,
              project,
              ref: "refs/invz/captures/1",
              bounds: { fileBytes: 1 << 20, entries: 100, totalBytes: 1 << 20 },
              platform: "linux",
              when: 0,
              leaveOut: () => {
                Deferred.doneUnsafe(walking, Exit.void);
                return false;
              },
            }),
          ).pipe(Effect.forkChild({ startImmediately: true }));
          // Its walk began as it started: the turn it holds was its own, not one it waited for.
          assert.isTrue(yield* Deferred.isDone(walking), "its walk began");
          const captured = yield* Fiber.join(capturing);
          assert.equal(captured.kind, "captured", JSON.stringify(captured));
        }),
    );
  },
);

describe("a checkpoint the archive holds, once its project is unrouted", () => {
  it.effect("is fetched into the project, so a staged restore of it can be committed there", () =>
    Effect.gen(function* () {
      const h = home();
      const project = NodePath.join(h, "project");
      NodeFS.mkdirSync(project);
      const identity = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
      const work = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", [...identity, ...args], {
          cwd: project,
          encoding: "utf8",
          env: OWN_GIT_ENV,
        }).trim();
      work("init", "-q", "-b", "main");
      NodeFS.writeFileSync(NodePath.join(project, "a.txt"), "one\n");
      work("add", "a.txt");
      work("commit", "-q", "-m", "base");
      const archive = hostRepositoryPath(h, project);
      yield* makeHostRepository(archive, "sha1");
      const ref = "refs/t3/checkpoints/thread/turn/1";
      const imported = yield* importEntries(
        archive,
        ref,
        [
          { kind: "file", path: "a.txt", executable: false, content: Buffer.from("two\n") },
          { kind: "file", path: "b.txt", executable: false, content: Buffer.from("new\n") },
        ],
        0,
      );
      assert.equal(imported.kind, "imported", JSON.stringify(imported));
      const commit = git(archive, "rev-parse", `${ref}^{commit}`).trim();
      // Restored from the archive's objects as alternates alone, the index names blobs the project hasn't: no commit.
      NodeChildProcess.execFileSync(
        "git",
        ["restore", "--source", commit, "--worktree", "--staged", "--", "."],
        { cwd: project, env: withAlternates(NodePath.join(archive, "objects")) },
      );
      const unfetched = NodeChildProcess.spawnSync(
        "git",
        [...identity, "commit", "-q", "-m", "restored"],
        {
          cwd: project,
          encoding: "utf8",
          env: OWN_GIT_ENV,
        },
      );
      assert.notEqual(unfetched.status, 0);
      assert.match(unfetched.stderr, /invalid object|unable to read/);
      work("reset", "-q", "--hard", "main");
      // Fetched into it first, as the same ref: restored as T3 restores a checkpoint, then committed, all whole.
      assert.deepStrictEqual(
        yield* fetchFromArchive({ gitDir: archive, project, ref, deadline: "1 minute" }),
        { kind: "fetched" },
      );
      work("restore", "--source", ref, "--worktree", "--staged", "--", ".");
      work("commit", "-q", "-m", "restored");
      assert.equal(
        work("rev-parse", "HEAD^{tree}"),
        git(archive, "rev-parse", `${ref}^{tree}`).trim(),
      );
      assert.equal(NodeFS.readFileSync(NodePath.join(project, "b.txt"), "utf8"), "new\n");
      work("fsck", "--strict", "--no-dangling");
    }),
  );

  it.effect(
    "while the zone's route file routes its project, or can't be read, nothing is fetched into it",
    () =>
      Effect.gen(function* () {
        const h = home();
        const project = NodePath.join(h, "project");
        NodeFS.mkdirSync(project);
        NodeChildProcess.execFileSync("git", ["init", "-q", project], { env: OWN_GIT_ENV });
        const archive = hostRepositoryPath(h, project);
        yield* makeHostRepository(archive, "sha1");
        const ref = "refs/t3/checkpoints/thread/turn/1";
        const content = Buffer.from("one\n");
        const imported = yield* importEntries(
          archive,
          ref,
          [{ kind: "file", path: "a.txt", executable: false, content }],
          0,
        );
        assert.equal(imported.kind, "imported", JSON.stringify(imported));
        const client = NodePath.join(h, "client.py");
        NodeFS.writeFileSync(client, "# the broker's client\n", { mode: 0o644 });
        const routeFile = NodePath.join(h, "vm-route.json");
        const route = (routes: ReadonlyArray<unknown>) =>
          NodeFS.writeFileSync(
            routeFile,
            JSON.stringify({ client, socket: NodePath.join(h, "vm.sock"), routes }),
            { mode: 0o644 },
          );
        const fetch = fetchFromArchive({
          gitDir: archive,
          project,
          ref,
          deadline: "1 minute",
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            ...process.env,
            INVAPP_VM_ROUTE: routeFile,
          }),
          Effect.provideService(RouteOwner, NodeOS.userInfo().uid),
          Effect.provideService(RouteTop, h),
        );
        const why = (done: { readonly kind: string; readonly reason?: string }) =>
          done.kind === "refused" ? (done.reason ?? "") : done.kind;
        route([{ project, argv: ["true"] }]);
        assert.match(
          why(yield* fetch),
          /^nothing is fetched from the archive into .*\/project while it may be routed: .*\/project is .*\/project's, whose agents run in its microVM$/,
        );
        NodeFS.chmodSync(routeFile, 0o666);
        assert.match(
          why(yield* fetch),
          /while it may be routed: .*vm-route\.json is root's, but others/,
        );
        assert.equal(git(NodePath.join(project, ".git"), "for-each-ref").trim(), "");
        // Unrouted, it is.
        NodeFS.chmodSync(routeFile, 0o644);
        route([]);
        assert.deepStrictEqual(yield* fetch, { kind: "fetched" });
      }),
  );

  it.effect(
    "an object fsck refuses isn't taken, though the project's own config turns fsck off, where git unchecked takes it",
    () =>
      Effect.gen(function* () {
        const h = home();
        const project = NodePath.join(h, "project");
        const projectGit = NodePath.join(project, ".git");
        NodeFS.mkdirSync(project);
        NodeChildProcess.execFileSync("git", ["init", "-q", project], { env: OWN_GIT_ENV });
        // The project's config turning the check off: the fetch's command line is over it.
        for (const key of ["fetch.fsckObjects", "transfer.fsckObjects"]) {
          git(projectGit, "config", key, "false");
        }
        const archive = hostRepositoryPath(h, project);
        yield* makeHostRepository(archive, "sha1");
        const plumb = (input: string | undefined, ...args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync(
            "git",
            ["--git-dir", archive, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
            { encoding: "utf8", env: OWN_GIT_ENV, ...(input === undefined ? {} : { input }) },
          ).trim();
        // .gitmodules as a link, which git's own index refuses: made by plumbing.
        const blob = plumb("../outside", "hash-object", "-w", "--stdin");
        const tree = plumb(`120000 blob ${blob}\t.gitmodules\n`, "mktree");
        const ref = "refs/t3/checkpoints/thread/turn/1";
        plumb(undefined, "update-ref", ref, plumb(undefined, "commit-tree", tree, "-m", "bad"));
        const fetched = yield* fetchFromArchive({
          gitDir: archive,
          project,
          ref,
          deadline: "1 minute",
        });
        assert.equal(fetched.kind, "refused");
        assert.match(fetched.kind === "refused" ? fetched.reason : "", /gitmodulesSymlink/);
        assert.equal(git(projectGit, "for-each-ref", "refs/t3").trim(), "");
        // The same, as the project's config has it, is taken: it's the fetch's own check that refuses it.
        NodeChildProcess.execFileSync(
          "git",
          ["--git-dir", projectGit, "fetch", "-q", archive, `+${ref}:${ref}`],
          { env: OWN_GIT_ENV },
        );
        assert.notEqual(git(projectGit, "for-each-ref", "refs/t3").trim(), "");
      }),
  );

  it.effect("no hook of the project's runs, where a fetch as git makes it runs one", () =>
    Effect.gen(function* () {
      const h = home();
      const project = NodePath.join(h, "project");
      const projectGit = NodePath.join(project, ".git");
      NodeFS.mkdirSync(project);
      NodeChildProcess.execFileSync("git", ["init", "-q", project], { env: OWN_GIT_ENV });
      const archive = hostRepositoryPath(h, project);
      yield* makeHostRepository(archive, "sha1");
      const ref = "refs/t3/checkpoints/thread/turn/1";
      const content = Buffer.from("one\n");
      const imported = yield* importEntries(
        archive,
        ref,
        [{ kind: "file", path: "a.txt", executable: false, content }],
        0,
      );
      assert.equal(imported.kind, "imported", JSON.stringify(imported));
      const ran = NodePath.join(h, "ran");
      const hook = NodePath.join(projectGit, "hooks", "reference-transaction");
      NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho "$1" >> '${ran}'\n`);
      NodeFS.chmodSync(hook, 0o755);
      assert.deepStrictEqual(
        yield* fetchFromArchive({ gitDir: archive, project, ref, deadline: "1 minute" }),
        { kind: "fetched" },
      );
      assert.ok(!NodeFS.existsSync(ran), "the project's hook ran");
      NodeChildProcess.execFileSync(
        "git",
        ["--git-dir", projectGit, "fetch", "-q", archive, `+${ref}:refs/t3/plain`],
        { env: OWN_GIT_ENV },
      );
      assert.ok(NodeFS.existsSync(ran), "the hook is one a fetch runs");
    }),
  );

  it.effect("from no transport but the file one: an archive named by another is refused", () =>
    Effect.gen(function* () {
      const h = home();
      const project = NodePath.join(h, "project");
      NodeFS.mkdirSync(project);
      NodeChildProcess.execFileSync("git", ["init", "-q", project], { env: OWN_GIT_ENV });
      const fetched = yield* fetchFromArchive({
        gitDir: "http://127.0.0.1:9/archive.git",
        project,
        ref: "refs/t3/checkpoints/thread/turn/1",
        deadline: "1 minute",
      });
      assert.equal(fetched.kind, "refused");
      assert.match(
        fetched.kind === "refused" ? fetched.reason : "",
        /transport 'http' not allowed/,
      );
    }),
  );

  it.effect(
    "the file transport alone, over the project's own config: a rewrite of the archive to http it allows is refused",
    () =>
      Effect.gen(function* () {
        const h = home();
        const project = NodePath.join(h, "project");
        const projectGit = NodePath.join(project, ".git");
        NodeFS.mkdirSync(project);
        NodeChildProcess.execFileSync("git", ["init", "-q", project], { env: OWN_GIT_ENV });
        const archive = hostRepositoryPath(h, project);
        yield* makeHostRepository(archive, "sha1");
        // The user's own, in the project's config: http allowed by name, over the fetch's default of never, and the
        // archive's path rewritten to an address there.
        git(projectGit, "config", "protocol.http.allow", "always");
        git(projectGit, "config", "url.http://127.0.0.1:9/archive.git.insteadOf", archive);
        const fetched = yield* fetchFromArchive({
          gitDir: archive,
          project,
          ref: "refs/t3/checkpoints/thread/turn/1",
          deadline: "1 minute",
        });
        assert.equal(fetched.kind, "refused");
        assert.match(
          fetched.kind === "refused" ? fetched.reason : "",
          /transport 'http' not allowed/,
        );
      }),
  );

  it.effect("a ref the archive doesn't give is refused, and nothing is fetched", () =>
    Effect.gen(function* () {
      const h = home();
      const project = NodePath.join(h, "project");
      NodeFS.mkdirSync(project);
      NodeChildProcess.execFileSync("git", ["init", "-q", project], { env: OWN_GIT_ENV });
      const archive = hostRepositoryPath(h, project);
      yield* makeHostRepository(archive, "sha1");
      for (const ref of ["HEAD", "refs/../x", "-c", "refs/t3/a b"]) {
        const fetched = yield* fetchFromArchive({
          gitDir: archive,
          project,
          ref,
          deadline: "1 minute",
        });
        assert.equal(fetched.kind, "refused", ref);
      }
      assert.equal(git(NodePath.join(project, ".git"), "for-each-ref").trim(), "");
    }),
  );
});
