/* oxlint-disable effecttsgo/node-builtin-import -- host git test sets up real git repositories and hooks on disk */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import {
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProjectId,
  type OrchestrationV2CheckpointScope,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Predicate from "effect/Predicate";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as HostCheckpoints from "./hostCheckpoints.ts";
import { gitVersionVerdict, routedRun } from "./hostGit.ts";
import { hostRepositoryPath, inCaptureTurn } from "./hostRepository.ts";
import { RouteOwner, RouteTop } from "./vmScope.ts";

const ME = process.getuid?.() ?? 0;
// Whether this machine's temp volume takes a name in another case for the same one (APFS's default), as git's checkouts do.
const CASE_FOLDS = (() => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "host-git-case-"));
  NodeFS.writeFileSync(NodePath.join(folder, "a"), "");
  const folds = NodeFS.existsSync(NodePath.join(folder, "A"));
  NodeFS.rmSync(folder, { recursive: true, force: true });
  return folds;
})();

// No git here reads the machine's own config: the user's is one the tests write, and the system's none. Nor its default
// excludes file ($XDG_CONFIG_HOME/git/ignore), which would leave a developer's ignored paths out of a capture.
const USER_CONFIG = NodePath.join(
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "host-git-user-"))),
  "gitconfig",
);
const before = {
  system: process.env.GIT_CONFIG_NOSYSTEM,
  global: process.env.GIT_CONFIG_GLOBAL,
  xdg: process.env.XDG_CONFIG_HOME,
};
// Someone to commit as, which git checks before any hook or signing: a host whose name has no domain (CI's, Ultra's)
// has git refuse every commit with no identity before either, so a test that it ran neither would prove nothing.
const IDENTITY = "[user]\n\tname = t\n\temail = t@t\n";
beforeAll(() => {
  NodeFS.writeFileSync(USER_CONFIG, IDENTITY);
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = USER_CONFIG;
  process.env.XDG_CONFIG_HOME = NodePath.dirname(USER_CONFIG);
});
afterAll(() => {
  for (const [name, value] of [
    ["GIT_CONFIG_NOSYSTEM", before.system],
    ["GIT_CONFIG_GLOBAL", before.global],
    ["XDG_CONFIG_HOME", before.xdg],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** PATH with `bin` first, for a stand-in git a test puts there: set, and a way to put it back. */
const pathFirst = (bin: string) => {
  const was = process.env.PATH;
  process.env.PATH = `${bin}:${was ?? "/usr/bin:/bin"}`;
  return () => {
    process.env.PATH = was;
  };
};

/** PATH as `bin` alone, where no git is: set, and a way to put it back. */
const pathOnly = (bin: string) => {
  const was = process.env.PATH;
  process.env.PATH = bin;
  return () => {
    process.env.PATH = was;
  };
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

/** A zone's projects folder with one routed project, a repository, and a stand-in for root's route file. */
function world(gitAllow?: { worktreeConfig?: boolean; submodules?: ReadonlyArray<string> }) {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "host-git-")));
  const projects = NodePath.join(root, "projects");
  const project = NodePath.join(projects, "web");
  const other = NodePath.join(projects, "other");
  NodeFS.mkdirSync(NodePath.join(projects, ".worktrees", "web"), { recursive: true });
  for (const one of [project, other]) {
    NodeFS.mkdirSync(one, { recursive: true });
    git(one, "init", "-q", "-b", "main");
    NodeFS.writeFileSync(NodePath.join(one, "file.txt"), "base\n");
    git(one, "add", "file.txt");
    git(one, "commit", "-q", "-m", "base");
  }
  const client = NodePath.join(root, "client.py");
  NodeFS.writeFileSync(client, "# the broker's client\n", { mode: 0o644 });
  const routeFile = NodePath.join(root, "vm-route.json");
  NodeFS.writeFileSync(
    routeFile,
    JSON.stringify({
      client,
      socket: NodePath.join(root, "vm.sock"),
      routes: [{ project, argv: ["invincible-agent", "acp"], ...(gitAllow ? { gitAllow } : {}) }],
    }),
    { mode: 0o644 },
  );
  /** A command the repository's config or attributes could name: it leaves `name` behind if it ever runs. */
  const trap = (name: string, exitCode = 1) => {
    const marker = NodePath.join(root, `${name}-ran`);
    const script = NodePath.join(root, `${name}.sh`);
    NodeFS.writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit ${exitCode}\n`, {
      mode: 0o755,
    });
    return { script, ran: () => NodeFS.existsSync(marker) };
  };
  return { root, projects, project, other, routeFile, trap };
}

const vcsLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));

/** T3's own git (VcsProcess) as it would run in `world`: routed by its route file, or as it is. */
const hostGit = (routeFile: string | null) =>
  Effect.gen(function* () {
    const vcs = yield* Effect.service(VcsProcess.VcsProcess);
    const platform = yield* HostProcess.Platform;
    return {
      run: (
        cwd: string,
        args: ReadonlyArray<string>,
        extra: Partial<VcsProcess.VcsProcessInput> = {},
      ) =>
        routedRun(vcs.run, {
          routeFile,
          owner: ME,
          // Its world's own folder, which holds the route file, as the walk's top (vmScope.ts, trustedFolders).
          top: routeFile === null ? "/" : NodePath.dirname(routeFile),
          platform,
          configEnv: VcsProcess.gitConfigEnv,
        })({
          operation: "HostGit.test",
          command: "git",
          args,
          cwd,
          allowNonZeroExit: true,
          ...extra,
        }),
    };
  }).pipe(Effect.provide(vcsLayer));

const driverLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-host-git-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** T3's own git (GitVcsDriver, which spawns git itself) in a zone whose unit names `routeFile`. */
const withDriver = <A, E>(
  routeFile: string,
  body: (driver: GitVcsDriver.GitVcsDriver["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(Effect.service(GitVcsDriver.GitVcsDriver), body).pipe(
    Effect.provide(driverLayer),
    Effect.provideService(HostProcess.Environment, { ...process.env, INVAPP_VM_ROUTE: routeFile }),
    Effect.provideService(RouteOwner, ME),
    Effect.provideService(RouteTop, NodePath.dirname(routeFile)),
  );

const [gitMajor, gitMinor] = /git version (\d+)\.(\d+)/
  .exec(NodeChildProcess.execFileSync("git", ["--version"], { encoding: "utf8" }))!
  .slice(1, 3)
  .map(Number);
// Git 2.54 and later also run the hooks a config names (`hook.<name>.command`).
const CONFIGURED_HOOKS = gitMajor! > 2 || (gitMajor === 2 && gitMinor! >= 54);

const refusal = (exit: { readonly _tag: string }, why: RegExp) => {
  assert.equal(exit._tag, "Failure", "not refused");
  const text = JSON.stringify(exit);
  assert.match(text, /"exitCode":78/);
  assert.match(text, /invz-vm: /);
  assert.match(text, why);
};

/** Unsupported: what the checkpoint service records as a missing checkpoint, never a failure it warns of. */
const unsupported = (exit: { readonly _tag: string }, why: RegExp) => {
  assert.equal(exit._tag, "Failure", "not refused");
  const text = JSON.stringify(exit);
  assert.match(text, /"_tag":"VcsUnsupportedOperationError"/);
  assert.match(text, why);
};

/** The checkpoint service over `checkpoints` as its store, as CheckpointStore.make is, its warnings kept in `warnings`. */
const checkpointServiceOver = (checkpoints: VcsDriver.VcsCheckpointOps, warnings: Array<unknown>) =>
  CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        NodeServices.layer,
        Layer.mock(WorkspaceFolders.WorkspaceFolders)({
          forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
          submodules: () => Effect.succeed([]),
        }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
          hasCheckpointRef: checkpoints.hasCheckpointRef,
          captureCheckpoint: checkpoints.captureCheckpoint,
          restoreCheckpoint: checkpoints.restoreCheckpoint,
          deleteCheckpointRefs: checkpoints.deleteCheckpointRefs,
        }),
      ),
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(
      Logger.layer(
        [
          Logger.make(({ logLevel, message }) => {
            if (logLevel === "Warn") warnings.push(Array.isArray(message) ? message[0] : message);
          }),
        ],
        { mergeWithExisting: false },
      ),
    ),
  );

describe("host git in a routed project needs git 2.41", () => {
  it("refuses 2.40, which reads a worktree's attributes whatever GIT_ATTR_SOURCE says", () => {
    assert.match(
      gitVersionVerdict("git version 2.40.4").tooOld ?? "",
      /git version 2\.40\.4, reads a worktree's attributes whatever it's told: it needs git 2\.41 or later/,
    );
    assert.isNull(gitVersionVerdict("git version 2.41.0").tooOld);
    assert.isNull(gitVersionVerdict("git version 3.0.0").tooOld);
  });
});

describe("the host's own config a routed call keeps is read as git reads it for the repository", () => {
  it.effect("its includeIf gitdir rules too, and again once a file it includes changes", () =>
    Effect.gen(function* () {
      const w = world();
      const included = NodePath.join(w.root, "projects.gitconfig");
      NodeFS.writeFileSync(included, "[core]\n\tsshCommand = ssh -i first-key\n");
      const routed = yield* hostGit(w.routeFile);
      const sshCommand = routed
        .run(w.project, ["config", "--get", "core.sshCommand"])
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
      const said = yield* Effect.gen(function* () {
        NodeFS.writeFileSync(
          USER_CONFIG,
          `${IDENTITY}[includeIf "gitdir:${w.projects}/"]\n\tpath = ${included}\n`,
        );
        const first = yield* sshCommand;
        // The included file alone changes; the user's own stays as it was.
        NodeFS.writeFileSync(included, "[core]\n\tsshCommand = ssh -i second-key\n");
        return [first, yield* sshCommand];
      }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, IDENTITY))));
      assert.deepStrictEqual(said, ["ssh -i first-key", "ssh -i second-key"]);
    }),
  );

  it.effect(
    "never by a worktree's folder, which the VM names: a call where its name would change it is refused",
    () =>
      Effect.gen(function* () {
        const w = world();
        // Whoever makes a worktree names the folder git keeps for it under .git/worktrees: the VM, for its own.
        const [evil, fine] = ["evil", "fine"].map((name) => {
          const worktree = NodePath.join(w.projects, ".worktrees", "web", name);
          git(w.project, "worktree", "add", "-q", "-b", name, worktree);
          return worktree;
        });
        // What a call keeps of the host's own (a helper, the ssh command), and what git takes from the user's config
        // itself: a header it sends with each request over http.
        const picked = NodePath.join(w.root, "evil.gitconfig");
        NodeFS.writeFileSync(
          picked,
          "[credential]\n\thelper = !evil-helper\n[core]\n\tsshCommand = ssh -i evil-key\n[http]\n\textraHeader = Authorization: Bearer evil-token\n",
        );
        const routed = yield* hostGit(w.routeFile);
        const header = (worktree: string) =>
          Effect.exit(routed.run(worktree, ["config", "--get", "http.extraHeader"]));
        const exits = yield* Effect.gen(function* () {
          NodeFS.writeFileSync(
            USER_CONFIG,
            `${IDENTITY}[includeIf "gitdir:**/evil"]\n\tpath = ${picked}\n`,
          );
          return [yield* header(evil!), yield* header(fine!)] as const;
        }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, IDENTITY))));
        const [inEvil, inFine] = exits;
        refusal(inEvil, /isn't the same for .*\/\.git\/worktrees\/evil as for .*\/web\/\.git: /);
        // A worktree whose folder's name changes nothing runs: no header is the user's there.
        assert.deepStrictEqual(
          inFine._tag === "Success" ? [Number(inFine.value.exitCode), inFine.value.stdout] : inFine,
          [1, ""],
        );
      }),
  );

  it.effect(
    "its hasconfig rules by remotes the host wrote: one the VM could write refuses the call",
    () =>
      Effect.gen(function* () {
        // The VM writes .git but its config: a remote it names reaches git only through a config.worktree, the route
        // allowing one or not, or a file the repository's config includes.
        for (const where of [
          "config.worktree",
          "a config.worktree the route allows",
          "an include",
        ] as const) {
          const w = world(
            where === "a config.worktree the route allows" ? { worktreeConfig: true } : undefined,
          );
          const key = NodePath.join(w.root, "work.gitconfig");
          NodeFS.writeFileSync(key, "[core]\n\tsshCommand = ssh -i work-key\n");
          const vmWritten = NodePath.join(
            w.project,
            ".git",
            where === "an include" ? "vm.gitconfig" : "config.worktree",
          );
          NodeFS.writeFileSync(
            vmWritten,
            '[remote "origin"]\n\turl = https://example.com/work/web\n',
          );
          if (where === "an include") git(w.project, "config", "include.path", "vm.gitconfig");
          else git(w.project, "config", "extensions.worktreeConfig", "true");
          const routed = yield* hostGit(w.routeFile);
          const exit = yield* Effect.gen(function* () {
            NodeFS.writeFileSync(
              USER_CONFIG,
              `${IDENTITY}[includeIf "hasconfig:remote.*.url:https://example.com/work/**"]\n\tpath = ${key}\n`,
            );
            return yield* Effect.exit(
              routed.run(w.project, ["config", "--get", "core.sshCommand"]),
            );
          }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, IDENTITY))));
          refusal(
            exit,
            {
              "config.worktree":
                /config\.worktree is a worktree's own config, which its VM could write/,
              "a config.worktree the route allows":
                /config\.worktree names remote\.origin\.url, a remote its VM wrote/,
              "an include":
                /\.git\/config includes other files \(include\.path\), which its VM could write/,
            }[where],
          );
        }
      }),
  );

  it.effect("for each call, though no file it was read from changes", () =>
    Effect.gen(function* () {
      for (const what of ["remote", "file"] as const) {
        const w = world();
        const key = NodePath.join(w.root, "key.gitconfig");
        const keyed = "[core]\n\tsshCommand = ssh -i the-key\n";
        if (what === "remote") NodeFS.writeFileSync(key, keyed);
        const routed = yield* hostGit(w.routeFile);
        const sshCommand = routed
          .run(w.project, ["config", "--get", "core.sshCommand"])
          .pipe(Effect.map(({ stdout }) => stdout.trim()));
        const said = yield* Effect.gen(function* () {
          NodeFS.writeFileSync(
            USER_CONFIG,
            IDENTITY +
              (what === "remote"
                ? `[includeIf "hasconfig:remote.*.url:https://example.com/work/**"]\n\tpath = ${key}\n`
                : `[include]\n\tpath = ${key}\n`),
          );
          const first = yield* sshCommand;
          // The repository gets the remote that selects the include (in its own config, which the VM can't write), or
          // the file the include names is made.
          if (what === "remote") {
            git(w.project, "remote", "add", "origin", "https://example.com/work/web.git");
          } else NodeFS.writeFileSync(key, keyed);
          return [first, yield* sshCommand];
        }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, IDENTITY))));
        assert.deepStrictEqual(said, ["ssh", "ssh -i the-key"], what);
      }
    }),
  );

  it.effect(
    "none of it chosen by the branch the VM checks out: an includeIf onbranch refuses",
    () =>
      Effect.gen(function* () {
        // The user's deploy key, scoped to the branch they release from: in their own config, or a file it includes.
        for (const where of ["own", "included"] as const) {
          const w = world();
          const deploy = NodePath.join(w.root, "deploy.gitconfig");
          NodeFS.writeFileSync(deploy, "[core]\n\tsshCommand = ssh -i deploy-key\n");
          const byBranch = `[includeIf "onbranch:release"]\n\tpath = ${deploy}\n`;
          const included = NodePath.join(w.root, "included.gitconfig");
          NodeFS.writeFileSync(included, byBranch);
          // The VM checks that branch out: it writes the repository's HEAD.
          git(w.project, "checkout", "-q", "-b", "release");
          const routed = yield* hostGit(w.routeFile);
          const exit = yield* Effect.gen(function* () {
            NodeFS.writeFileSync(
              USER_CONFIG,
              IDENTITY + (where === "own" ? byBranch : `[include]\n\tpath = ${included}\n`),
            );
            return yield* Effect.exit(
              routed.run(w.project, ["config", "--get", "core.sshCommand"]),
            );
          }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, IDENTITY))));
          const file = (where === "own" ? USER_CONFIG : included).replace(
            /[.*+?^${}()|[\]\\]/g,
            "\\$&",
          );
          refusal(exit, new RegExp(`${file} has includeif\\.onbranch:release\\.path,`));
        }
      }),
  );
});

describe("a routed call's deadline covers its placement", () => {
  it.effect("a probe placing it that never answers refuses it at its deadline", () =>
    Effect.gen(function* () {
      const w = world();
      const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
      }).trim();
      // git, but that its read of the repository's object format, a probe placing a call, says it has started and
      // never answers.
      const started = NodePath.join(w.root, "probe-started");
      NodeChildProcess.execFileSync("mkfifo", [started]);
      const bin = NodePath.join(w.root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.writeFileSync(
        NodePath.join(bin, "git"),
        [
          "#!/bin/sh",
          `case " $* " in *" extensions.objectformat "*) echo started > '${started}'; exec sleep 600;; esac`,
          `exec '${real}' "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const routed = yield* hostGit(w.routeFile);
      const exit = yield* Effect.acquireUseRelease(
        Effect.sync(() => pathFirst(bin)),
        () =>
          Effect.gen(function* () {
            const call = yield* Effect.forkChild(
              Effect.exit(routed.run(w.project, ["status", "--porcelain"], { timeoutMs: 1_500 })),
              { startImmediately: true },
            );
            yield* Effect.promise(() => NodeFS.promises.readFile(started, "utf8"));
            yield* TestClock.adjust(Duration.millis(1_500));
            return yield* Fiber.join(call);
          }),
        (putBack) => Effect.sync(putBack),
      );
      refusal(exit, /it wasn't placed within 1500 ms, its deadline/);
    }),
  );

  it.effect(
    "a probe of the host's own git that never answers ends at 30 s, though the call may run longer",
    () =>
      Effect.gen(function* () {
        const w = world();
        const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim();
        // git, but that its read of the host's own config, a probe placing a call, says it has started and never answers.
        const started = NodePath.join(w.root, "probe-started");
        NodeChildProcess.execFileSync("mkfifo", [started]);
        const bin = NodePath.join(w.root, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          [
            "#!/bin/sh",
            `case " $* " in *" --show-origin "*) echo started > '${started}'; exec sleep 60;; esac`,
            `exec '${real}' "$@"`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const routed = yield* hostGit(w.routeFile);
        const exit = yield* Effect.acquireUseRelease(
          Effect.sync(() => pathFirst(bin)),
          () =>
            Effect.gen(function* () {
              const call = yield* Effect.forkChild(
                Effect.exit(
                  routed.run(w.project, ["status", "--porcelain"], { timeoutMs: 120_000 }),
                ),
                { startImmediately: true },
              );
              yield* Effect.promise(() => NodeFS.promises.readFile(started, "utf8"));
              yield* TestClock.adjust(Duration.millis(30_000));
              return yield* Fiber.join(call);
            }),
          (putBack) => Effect.sync(putBack),
        );
        refusal(exit, /the host's own git config can't be read: git gave no answer in 30 s/);
      }),
  );

  it.effect("placed past it before its timer could say so, it's refused and never started", () =>
    Effect.gen(function* () {
      const w = world();
      const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
      }).trim();
      // git, but that its read of the repository's object format, the last probe placing a call, leaves `probed`
      // behind, and the call itself, a status, `ran`.
      const probed = NodePath.join(w.root, "probed");
      const ran = NodePath.join(w.root, "ran");
      const bin = NodePath.join(w.root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.writeFileSync(
        NodePath.join(bin, "git"),
        [
          "#!/bin/sh",
          `case " $* " in *" extensions.objectformat "*) touch '${probed}';; *" status "*) touch '${ran}';; esac`,
          `exec '${real}' "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      // A clock at the call's deadline once that probe has run, whose timers never fire: as when placing it runs on
      // past its deadline in work no timer interrupts.
      const now = () => (NodeFS.existsSync(probed) ? 1_500 : 0);
      const nanos = () => BigInt(now()) * 1_000_000n;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: now,
        currentTimeMillis: Effect.sync(now),
        currentTimeNanosUnsafe: nanos,
        currentTimeNanos: Effect.sync(nanos),
        monotonicTimeNanosUnsafe: nanos,
        monotonicTimeNanos: Effect.sync(nanos),
        sleep: () => Effect.never,
      };
      const routed = yield* hostGit(w.routeFile);
      const exit = yield* Effect.acquireUseRelease(
        Effect.sync(() => pathFirst(bin)),
        () =>
          Effect.exit(routed.run(w.project, ["status", "--porcelain"], { timeoutMs: 1_500 })).pipe(
            Effect.provideService(Clock.Clock, clock),
          ),
        (putBack) => Effect.sync(putBack),
      );
      refusal(exit, /it wasn't placed within 1500 ms, its deadline/);
      assert.isFalse(NodeFS.existsSync(ran), "the call ran");
    }),
  );
});

describe("host git in a routed project runs nothing the VM could have written", () => {
  it.effect(
    "no hook, no fsmonitor, no external diff, no ssh command, credential helper or gpg",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = yield* hostGit(w.routeFile);
        const hook = w.trap("pre-commit");
        NodeFS.copyFileSync(hook.script, NodePath.join(w.project, ".git", "hooks", "pre-commit"));
        NodeFS.chmodSync(NodePath.join(w.project, ".git", "hooks", "pre-commit"), 0o755);
        const fsmonitor = w.trap("fsmonitor");
        const diff = w.trap("diff-external");
        const ssh = w.trap("ssh-command");
        const credential = w.trap("credential-helper");
        const gpg = w.trap("gpg-program");
        git(w.project, "config", "core.fsmonitor", fsmonitor.script);
        git(w.project, "config", "diff.external", diff.script);
        git(w.project, "config", "core.sshCommand", ssh.script);
        git(w.project, "config", "credential.helper", `!${credential.script}`);
        git(w.project, "config", "gpg.program", gpg.script);
        NodeFS.writeFileSync(NodePath.join(w.project, "file.txt"), "changed\n");

        yield* routed.run(w.project, ["status", "--porcelain"]);
        const diffed = yield* routed.run(w.project, ["diff"]);
        assert.equal(diffed.exitCode, 0, diffed.stderr);
        assert.include(diffed.stdout, "+changed");
        // The host's own ssh command, which routed git uses in place of the repository's: a trap of the test's, so no ssh
        // runs, and its running shows git got as far as ssh.
        const hostSsh = w.trap("host-ssh-command");
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            NodeFS.writeFileSync(
              USER_CONFIG,
              `${IDENTITY}[core]\n\tsshCommand = ${hostSsh.script}\n`,
            ),
          ),
          // An inherited GIT_SSH_COMMAND outranks every config's (vp hands it to tests): none for this call.
          () =>
            routed.run(w.project, ["ls-remote", "ssh://host.invalid/x.git"], {
              env: { GIT_SSH_COMMAND: undefined, GIT_SSH: undefined },
            }),
          () => Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, IDENTITY)),
        );
        assert.isTrue(hostSsh.ran(), "the host's own ssh command, in the repository's place");
        yield* routed.run(w.project, ["credential", "fill"], {
          stdin: "protocol=https\nhost=host.invalid\n\n",
          env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" },
        });
        // Past the hook, which a trap here fails, so signing is reached.
        yield* routed.run(w.project, ["commit", "-S", "--no-verify", "-q", "-am", "signed?"]);
        // It must get past where hooks run: a commit refused before them would leave the hook unrun all the same.
        const plain = yield* routed.run(w.project, [
          "commit",
          "--no-gpg-sign",
          "-q",
          "-am",
          "plain",
        ]);
        assert.equal(plain.exitCode, 0, plain.stderr);

        assert.deepStrictEqual(
          {
            fsmonitor: fsmonitor.ran(),
            "diff.external": diff.ran(),
            "core.sshCommand": ssh.ran(),
            "credential.helper": credential.ran(),
            "gpg.program": gpg.ran(),
            "pre-commit hook": hook.ran(),
          },
          {
            fsmonitor: false,
            "diff.external": false,
            "core.sshCommand": false,
            "credential.helper": false,
            "gpg.program": false,
            "pre-commit hook": false,
          },
        );
      }),
  );

  it.effect("no merge driver, filter or textconv a worktree's attributes name", () =>
    Effect.gen(function* () {
      const w = world();
      const routed = yield* hostGit(w.routeFile);
      const merge = w.trap("merge-driver");
      const clean = w.trap("clean-filter");
      const textconv = w.trap("textconv");
      git(w.project, "checkout", "-q", "-b", "side");
      NodeFS.writeFileSync(NodePath.join(w.project, "file.txt"), "side\n");
      git(w.project, "commit", "-q", "-am", "side");
      git(w.project, "checkout", "-q", "main");
      NodeFS.writeFileSync(NodePath.join(w.project, "file.txt"), "main\n");
      git(w.project, "commit", "-q", "-am", "main");
      NodeFS.writeFileSync(
        NodePath.join(w.project, ".gitattributes"),
        "* merge=evil filter=evil diff=evil\n",
      );
      git(w.project, "config", "merge.evil.driver", merge.script);
      git(w.project, "config", "filter.evil.clean", clean.script);
      git(w.project, "config", "diff.evil.textconv", textconv.script);

      NodeFS.writeFileSync(NodePath.join(w.project, "file.txt"), "main, changed\n");
      yield* routed.run(w.project, ["status", "--porcelain"]);
      // It must get as far as a diff's textconv: a diff that died first would leave it unrun all the same.
      const diffed = yield* routed.run(w.project, ["diff"]);
      assert.equal(diffed.exitCode, 0, diffed.stderr);
      assert.include(diffed.stdout, "+main, changed");
      git(w.project, "checkout", "-q", "--", "file.txt");
      yield* routed.run(w.project, ["merge", "-q", "--no-edit", "side"]);

      assert.deepStrictEqual(
        { "merge driver": merge.ran(), "clean filter": clean.ran(), textconv: textconv.ran() },
        { "merge driver": false, "clean filter": false, textconv: false },
      );
    }),
  );
});

describe("T3's own git (GitVcsDriver) in a routed project runs no hook", () => {
  const HOOKS = [
    "pre-commit",
    "commit-msg",
    "post-commit",
    "post-checkout",
    "reference-transaction",
  ];
  /** Every hook armed in `project`, a hook its config names, and an fsmonitor: which of them ran. */
  const armed = (w: ReturnType<typeof world>, project: string, label: string) => {
    const hooks = HOOKS.map((name) => {
      const hook = w.trap(`${label}-${name}`, 0);
      const at = NodePath.join(project, ".git", "hooks", name);
      NodeFS.copyFileSync(hook.script, at);
      NodeFS.chmodSync(at, 0o755);
      return [name, hook] as const;
    });
    const configured = w.trap(`${label}-configured`, 0);
    git(project, "config", "hook.trap.command", configured.script);
    git(project, "config", "--add", "hook.trap.event", "pre-commit");
    git(project, "config", "--add", "hook.trap.event", "post-checkout");
    git(project, "config", "user.name", "t");
    git(project, "config", "user.email", "t@t");
    git(project, "config", "commit.gpgsign", "false");
    const fsmonitor = w.trap(`${label}-fsmonitor`);
    git(project, "config", "core.fsmonitor", fsmonitor.script);
    // A hooks folder a call names on git's command line, as the driver does for push hooks someone approved.
    const hooksPath = NodePath.join(w.root, `${label}-hooks`);
    const named = w.trap(`${label}-named-hooks-path`, 0);
    NodeFS.mkdirSync(hooksPath);
    NodeFS.copyFileSync(named.script, NodePath.join(hooksPath, "pre-commit"));
    NodeFS.chmodSync(NodePath.join(hooksPath, "pre-commit"), 0o755);
    return {
      hooksPath,
      ran: () => ({
        ...Object.fromEntries(hooks.map(([name, hook]) => [name, hook.ran()])),
        "configured hook": configured.ran(),
        fsmonitor: fsmonitor.ran(),
        "hooks path on the command line": named.ran(),
      }),
    };
  };
  /** What the UI does there: a status, a commit, a thread's worktree, and a commit naming its own hooks. */
  const fromTheUi =
    (project: string, thread: string, hooksPath: string) =>
    (driver: GitVcsDriver.GitVcsDriver["Service"]) =>
      Effect.gen(function* () {
        NodeFS.writeFileSync(NodePath.join(project, "file.txt"), "changed\n");
        const execute = (args: ReadonlyArray<string>) =>
          driver.execute({ operation: "HostGit.test", cwd: project, args });
        yield* execute(["status", "--porcelain"]);
        yield* execute(["add", "file.txt"]);
        yield* driver.commit(project, "from the UI", "");
        yield* execute(["worktree", "add", "-q", "-b", "thread", thread]);
        const own = [
          "-c",
          `core.hooksPath=${hooksPath}`,
          "commit",
          "--allow-empty",
          "-q",
          "-m",
          "own",
        ];
        yield* execute(own);
      });

  it.effect("a commit from the UI, a thread's worktree and a status run none of them", () =>
    Effect.gen(function* () {
      const w = world();
      const routed = armed(w, w.project, "routed");
      const unrouted = armed(w, w.other, "unrouted");
      const thread = NodePath.join(w.projects, ".worktrees", "web", "thread");
      yield* withDriver(w.routeFile, fromTheUi(w.project, thread, routed.hooksPath));
      const otherThread = NodePath.join(w.root, "other-thread");
      yield* withDriver(w.routeFile, fromTheUi(w.other, otherThread, unrouted.hooksPath));

      assert.deepStrictEqual(routed.ran(), {
        ...Object.fromEntries(HOOKS.map((name) => [name, false])),
        "configured hook": false,
        fsmonitor: false,
        "hooks path on the command line": false,
      });
      assert.equal(git(w.project, "log", "-2", "--format=%s"), "own\nfrom the UI");
      assert.equal(NodeFS.readFileSync(NodePath.join(thread, "file.txt"), "utf8"), "changed\n");
      // The same calls in a project no route names run every one, as before.
      assert.deepStrictEqual(unrouted.ran(), {
        ...Object.fromEntries(HOOKS.map((name) => [name, true])),
        "configured hook": CONFIGURED_HOOKS,
        fsmonitor: true,
        "hooks path on the command line": true,
      });
    }),
  );

  it.effect("a worktree its checks refuse is refused to the driver too", () =>
    Effect.gen(function* () {
      const w = world();
      const worktree = NodePath.join(w.projects, ".worktrees", "web", "one");
      git(w.project, "worktree", "add", "-q", "-b", "one", worktree);
      NodeFS.writeFileSync(
        NodePath.join(w.project, ".git", "worktrees", "one", "commondir"),
        `${NodePath.join(w.root, "elsewhere.git")}\n`,
      );
      refusal(
        yield* Effect.exit(
          withDriver(w.routeFile, (driver) =>
            driver.execute({ operation: "HostGit.test", cwd: worktree, args: ["status"] }),
          ),
        ),
        /commondir names/,
      );
    }),
  );
});

describe("host git in a routed project keeps the host's own credentials and ssh", () => {
  it.effect("its credential helper and ssh command are the user's, never the repository's", () =>
    Effect.gen(function* () {
      const w = world();
      const helper = w.trap("user-helper", 0);
      const ssh = w.trap("user-ssh");
      const theirHelper = w.trap("repository-helper", 0);
      const theirSsh = w.trap("repository-ssh");
      NodeFS.writeFileSync(
        USER_CONFIG,
        `${IDENTITY}[credential]\n\thelper = !${helper.script}\n[core]\n\tsshCommand = ${ssh.script}\n`,
      );
      git(w.project, "config", "credential.helper", `!${theirHelper.script}`);
      git(w.project, "config", "core.sshCommand", theirSsh.script);
      try {
        const routed = yield* hostGit(w.routeFile);
        yield* routed.run(w.project, ["credential", "fill"], {
          stdin: "protocol=https\nhost=host.invalid\n\n",
          env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
        });
        yield* routed.run(w.project, ["ls-remote", "ssh://host.invalid/x.git"], {
          env: { GIT_SSH_COMMAND: undefined, GIT_SSH: undefined },
        });
      } finally {
        NodeFS.writeFileSync(USER_CONFIG, IDENTITY);
      }
      assert.deepStrictEqual(
        {
          "the user's helper": helper.ran(),
          "the user's ssh": ssh.ran(),
          "the repository's helper": theirHelper.ran(),
          "the repository's ssh": theirSsh.ran(),
        },
        {
          "the user's helper": true,
          "the user's ssh": true,
          "the repository's helper": false,
          "the repository's ssh": false,
        },
      );
    }),
  );
});

describe("host git in a routed project finds its repository by what it checked", () => {
  it.effect("a worktree whose commondir or .git file names another repository is refused", () =>
    Effect.gen(function* () {
      const w = world();
      const routed = yield* hostGit(w.routeFile);
      const worktree = NodePath.join(w.projects, ".worktrees", "web", "one");
      git(w.project, "worktree", "add", "-q", "-b", "one", worktree);
      // Another repository, a copy of the project's own with a config of the VM's: what a redirect would bring in.
      const elsewhere = NodePath.join(w.root, "elsewhere.git");
      NodeFS.cpSync(NodePath.join(w.project, ".git"), elsewhere, { recursive: true });
      const fsmonitor = w.trap("fsmonitor");
      git(w.root, "--git-dir", elsewhere, "config", "core.fsmonitor", fsmonitor.script);

      const admin = NodePath.join(w.project, ".git", "worktrees", "one");
      NodeFS.writeFileSync(NodePath.join(admin, "commondir"), `${elsewhere}\n`);
      refusal(
        yield* Effect.exit(routed.run(worktree, ["status", "--porcelain"])),
        /commondir names .*elsewhere\.git, not .*web\/\.git/,
      );
      NodeFS.writeFileSync(NodePath.join(admin, "commondir"), "../..\n");
      assert.equal(
        (yield* routed.run(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim(),
        "one",
      );

      NodeFS.writeFileSync(
        NodePath.join(worktree, ".git"),
        `gitdir: ${NodePath.join(elsewhere, "worktrees", "one")}\n`,
      );
      refusal(
        yield* Effect.exit(routed.run(worktree, ["status", "--porcelain"])),
        /\.git names .*elsewhere\.git\/worktrees\/one, not one of .*web's worktrees/,
      );
      assert.isFalse(fsmonitor.ran(), "the other repository's fsmonitor");
    }),
  );

  it.effect(
    "a worktree's .git file and admin files the VM made FIFOs are refused, never read: no read blocks the server",
    () =>
      Effect.gen(function* () {
        for (const which of ["commondir", ".git file"] as const) {
          const w = world();
          const routed = yield* hostGit(w.routeFile);
          const worktree = NodePath.join(w.projects, ".worktrees", "web", "one");
          git(w.project, "worktree", "add", "-q", "-b", "one", worktree);
          const fifo =
            which === "commondir"
              ? NodePath.join(w.project, ".git", "worktrees", "one", "commondir")
              : NodePath.join(worktree, ".git");
          NodeFS.unlinkSync(fifo);
          NodeChildProcess.execFileSync("mkfifo", [fifo]);
          refusal(
            yield* Effect.exit(routed.run(worktree, ["status", "--porcelain"])),
            which === "commondir" ? /commondir names nothing/ : /\.git names nothing/,
          );
        }
      }),
  );

  it.effect(
    "no worktree is made from a .git the VM rearranged: its worktrees folder a link or a file, or a commondir",
    () =>
      Effect.gen(function* () {
        // As the review's repros: the project's folder made to pass for a git directory (a HEAD, and objects and refs
        // leading into .git), then .git/worktrees linked into it, or .git's commondir pointed at it; or .git/worktrees a
        // file. git worktree add would then keep the new worktree's admin folder in the project.
        for (const [how, why] of [
          ["link", /\.git\/worktrees is a symlink/],
          ["file", /\.git\/worktrees isn't a folder/],
          ["commondir", /\.git\/commondir is there/],
        ] as const) {
          const w = world();
          const routed = yield* hostGit(w.routeFile);
          NodeFS.writeFileSync(NodePath.join(w.project, "HEAD"), "ref: refs/heads/main\n");
          NodeFS.symlinkSync(".git/objects", NodePath.join(w.project, "objects"));
          NodeFS.symlinkSync(".git/refs", NodePath.join(w.project, "refs"));
          const admins = NodePath.join(w.project, ".git", "worktrees");
          NodeFS.mkdirSync(NodePath.join(w.project, "x"));
          if (how === "link") NodeFS.symlinkSync("../x", admins);
          if (how === "file") NodeFS.writeFileSync(admins, "");
          if (how === "commondir")
            NodeFS.writeFileSync(NodePath.join(w.project, ".git", "commondir"), "..\n");
          // A thread's worktree, as the server makes one from the project.
          const feature = NodePath.join(w.root, "home", "worktrees", "web", "feature");
          NodeFS.mkdirSync(NodePath.dirname(feature), { recursive: true });
          refusal(
            yield* Effect.exit(
              routed.run(w.project, ["worktree", "add", "-q", "-b", "feature", feature]),
            ),
            why,
          );
          assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(w.project, "x")), []);
          assert.isFalse(
            NodeFS.existsSync(NodePath.join(w.project, "worktrees")),
            `${how}: admin folder made`,
          );
          assert.isFalse(NodeFS.existsSync(feature), `${how}: the worktree was made`);
        }
      }),
  );

  it.effect(
    "no link in or under the project's .git takes host git elsewhere: a worktree's .git file is read as text",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = yield* hostGit(w.routeFile);
        // A thread's worktree under the server's home, outside the project's folders.
        const feature = NodePath.join(w.root, "home", "worktrees", "web", "feature");
        NodeFS.mkdirSync(NodePath.dirname(feature), { recursive: true });
        git(w.project, "worktree", "add", "-q", "-b", "feature", feature);
        // The VM swaps the worktree's admin folder for a link into a repository of its own, with an fsmonitor.
        const elsewhere = NodePath.join(w.root, "elsewhere.git");
        NodeFS.cpSync(NodePath.join(w.project, ".git"), elsewhere, { recursive: true });
        const fsmonitor = w.trap("fsmonitor");
        git(w.root, "--git-dir", elsewhere, "config", "core.fsmonitor", fsmonitor.script);
        const admin = NodePath.join(w.project, ".git", "worktrees", "feature");
        NodeFS.renameSync(admin, `${admin}.real`);
        NodeFS.symlinkSync(NodePath.join(elsewhere, "worktrees", "feature"), admin);
        refusal(
          yield* Effect.exit(routed.run(feature, ["status", "--porcelain"])),
          /worktrees\/feature is a symlink/,
        );
        assert.isFalse(fsmonitor.ran(), "the other repository's fsmonitor");
        NodeFS.unlinkSync(admin);
        NodeFS.renameSync(`${admin}.real`, admin);
        // A commondir naming the project's .git only through a link is refused too: it's read as text.
        NodeFS.symlinkSync(NodePath.join(w.project, ".git"), NodePath.join(w.root, "alias"));
        NodeFS.writeFileSync(
          NodePath.join(admin, "commondir"),
          `${NodePath.join(w.root, "alias")}\n`,
        );
        refusal(
          yield* Effect.exit(routed.run(feature, ["status", "--porcelain"])),
          /commondir names .*alias, not .*web\/\.git/,
        );
        NodeFS.writeFileSync(NodePath.join(admin, "commondir"), "../..\n");
        assert.equal((yield* routed.run(feature, ["status", "--porcelain"])).exitCode, 0);
      }),
  );

  it.effect(
    "a main repository's commondir, which it never has, is refused: git takes refs from it",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = yield* hostGit(w.routeFile);
        // The VM's own repository under .git, with an origin that runs what it names, and the main repository's commondir
        // pointed there.
        const head = git(w.project, "rev-parse", "HEAD");
        const evil = NodePath.join(w.project, ".git", "evil");
        NodeFS.cpSync(NodePath.join(w.project, ".git"), NodePath.join(w.root, "evil"), {
          recursive: true,
        });
        NodeFS.renameSync(NodePath.join(w.root, "evil"), evil);
        const pwned = NodePath.join(w.root, "PWNED");
        NodeFS.writeFileSync(
          NodePath.join(evil, "config"),
          `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = ext::sh -c touch% ${pwned}\n[protocol "ext"]\n\tallow = always\n`,
        );
        NodeFS.writeFileSync(NodePath.join(w.project, ".git", "commondir"), "evil\n");
        refusal(
          yield* Effect.exit(
            routed.run(w.project, ["push", "-q", "origin", `${head}:refs/heads/feat`]),
          ),
          /\.git\/commondir is there: a project's own repository has none, and git would take its refs from where it names/,
        );
        refusal(
          yield* Effect.exit(routed.run(w.project, ["rev-parse", "main"])),
          /\.git\/commondir is there/,
        );
        assert.isFalse(NodeFS.existsSync(pwned), "the VM's origin ran");
      }),
  );

  it.effect(
    "a repository whose objects/info names alternates is refused: git would read another's objects as its own",
    () =>
      Effect.gen(function* () {
        for (const name of ["alternates", "http-alternates"] as const) {
          const w = world();
          const routed = yield* hostGit(w.routeFile);
          // Another project's commit, which the VM can't reach, read through this one as its own: a push of a ref
          // naming it would send it.
          const theirs = git(w.other, "rev-parse", "HEAD");
          NodeFS.writeFileSync(
            NodePath.join(w.project, ".git", "objects", "info", name),
            `${NodePath.join(w.other, ".git", "objects")}\n`,
          );
          refusal(
            yield* Effect.exit(routed.run(w.project, ["cat-file", "-e", theirs])),
            new RegExp(`objects/info/${name} is there`),
          );
        }
      }),
  );

  it.effect(
    "a link or a FIFO anywhere in the repository's .git is refused: host git would write, read or wait through it",
    () =>
      Effect.gen(function* () {
        const identity = [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "-c",
          "commit.gpgsign=false",
        ];
        for (const [what, why] of [
          ["FETCH_HEAD", /\.git\/FETCH_HEAD is a symlink, which host git would follow/],
          ["logs/HEAD", /\.git\/logs\/HEAD is a symlink/],
          ["refs/heads", /\.git\/refs\/heads is a symlink/],
          ["a FIFO", /\.git\/description is neither a file nor a folder/],
        ] as const) {
          const w = world();
          const routed = yield* hostGit(w.routeFile);
          const git_ = NodePath.join(w.project, ".git");
          // A file of the host's, outside the project, which a link the VM made in .git names.
          const victim = NodePath.join(w.root, "victim");
          NodeFS.writeFileSync(victim, "the host's\n");
          if (what === "FETCH_HEAD") NodeFS.symlinkSync(victim, NodePath.join(git_, "FETCH_HEAD"));
          if (what === "logs/HEAD") {
            NodeFS.rmSync(NodePath.join(git_, "logs", "HEAD"));
            NodeFS.symlinkSync(victim, NodePath.join(git_, "logs", "HEAD"));
          }
          if (what === "refs/heads") {
            NodeFS.rmSync(NodePath.join(git_, "refs", "heads"), { recursive: true });
            NodeFS.symlinkSync(
              NodePath.join(w.other, ".git", "refs", "heads"),
              NodePath.join(git_, "refs", "heads"),
            );
          }
          if (what === "a FIFO") {
            NodeFS.rmSync(NodePath.join(git_, "description"));
            NodeChildProcess.execFileSync("mkfifo", [NodePath.join(git_, "description")]);
          }
          for (const args of [
            ["fetch", "-q", w.other, "main"],
            [...identity, "commit", "-q", "--allow-empty", "-m", "the host's"],
            ["rev-parse", "main"],
          ]) {
            refusal(yield* Effect.exit(routed.run(w.project, args)), why);
          }
          assert.equal(NodeFS.readFileSync(victim, "utf8"), "the host's\n", what);
        }
      }),
  );

  it.effect(
    "attributes come from the empty tree of the repository's own hash, as git reads its config",
    () =>
      Effect.gen(function* () {
        const w = world();
        // The project made again as a SHA-256 repository, whose config says so with a comment after the value.
        NodeFS.rmSync(NodePath.join(w.project, ".git"), { recursive: true });
        git(w.project, "init", "-q", "--object-format=sha256", "-b", "main");
        git(w.project, "add", "file.txt");
        git(w.project, "commit", "-q", "-m", "base");
        const config = NodePath.join(w.project, ".git", "config");
        NodeFS.writeFileSync(
          config,
          NodeFS.readFileSync(config, "utf8").replace(
            /objectformat = sha256/,
            "objectformat = sha256 # the storage hash",
          ),
        );
        NodeFS.writeFileSync(NodePath.join(w.project, "file.txt"), "changed\n");
        const routed = yield* hostGit(w.routeFile);
        // As T3's diff panel asks: the hardened diff.external is empty, which git takes as a program called "".
        for (const args of [
          ["status", "--porcelain"],
          ["diff", "--no-ext-diff"],
        ]) {
          const ran = yield* routed.run(w.project, args);
          assert.equal(ran.exitCode, 0, `${args[0]}: ${ran.stderr}`);
        }
      }),
  );

  it.effect("a worktree's own config is refused unless the route allows it", () =>
    Effect.gen(function* () {
      const w = world();
      const worktree = NodePath.join(w.projects, ".worktrees", "web", "one");
      git(w.project, "worktree", "add", "-q", "-b", "one", worktree);
      git(w.project, "config", "extensions.worktreeConfig", "true");
      const fsmonitor = w.trap("fsmonitor");
      NodeFS.writeFileSync(
        NodePath.join(w.project, ".git", "worktrees", "one", "config.worktree"),
        `[core]\n\tfsmonitor = ${fsmonitor.script}\n`,
      );
      const routed = yield* hostGit(w.routeFile);
      refusal(
        yield* Effect.exit(routed.run(worktree, ["status", "--porcelain"])),
        /config\.worktree is a worktree's own config, which its VM could write/,
      );
      assert.isFalse(fsmonitor.ran());

      const allowed = world({ worktreeConfig: true });
      const theirs = NodePath.join(allowed.projects, ".worktrees", "web", "one");
      git(allowed.project, "worktree", "add", "-q", "-b", "one", theirs);
      // Without the extension git ignores config.worktree, and no fsmonitor in it could run, hardened or not.
      git(allowed.project, "config", "extensions.worktreeConfig", "true");
      NodeFS.writeFileSync(
        NodePath.join(allowed.project, ".git", "worktrees", "one", "config.worktree"),
        `[core]\n\tfsmonitor = ${fsmonitor.script}\n`,
      );
      const kept = yield* hostGit(allowed.routeFile);
      assert.equal((yield* kept.run(theirs, ["status", "--porcelain"])).exitCode, 0);
      assert.isFalse(fsmonitor.ran(), "allowed, it still runs no fsmonitor");
    }),
  );

  it.effect("a submodule's own git is refused unless the route names it", () =>
    Effect.gen(function* () {
      const w = world();
      const module = NodePath.join(w.project, ".git", "modules", "libs", "core");
      NodeFS.mkdirSync(NodePath.join(module, "hooks"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(module, "config"), "[core]\n\tbare = false\n");
      const hook = w.trap("post-checkout");
      NodeFS.copyFileSync(hook.script, NodePath.join(module, "hooks", "post-checkout"));
      const routed = yield* hostGit(w.routeFile);
      refusal(
        yield* Effect.exit(routed.run(w.project, ["status", "--porcelain"])),
        /modules\/libs\/core is a submodule's own git, which its VM could write/,
      );

      const allowed = world({ submodules: ["libs/core"] });
      const theirs = NodePath.join(allowed.project, ".git", "modules", "libs", "core");
      NodeFS.mkdirSync(NodePath.join(theirs, "hooks"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(theirs, "config"), "[core]\n\tbare = false\n");
      const kept = yield* hostGit(allowed.routeFile);
      assert.equal((yield* kept.run(allowed.project, ["status", "--porcelain"])).exitCode, 0);
    }),
  );

  it.effect("a repository of its own inside the project's folders is refused", () =>
    Effect.gen(function* () {
      const w = world();
      const nested = NodePath.join(w.project, "vendor", "lib");
      NodeFS.mkdirSync(nested, { recursive: true });
      git(nested, "init", "-q", "-b", "main");
      const routed = yield* hostGit(w.routeFile);
      refusal(
        yield* Effect.exit(routed.run(nested, ["status", "--porcelain"])),
        /vendor\/lib is a repository of its own in .*web's folders/,
      );
      refusal(
        yield* Effect.exit(routed.run(w.project, ["-C", "vendor/lib", "status", "--porcelain"])),
        /vendor\/lib is a repository of its own/,
      );
    }),
  );
});

describe("host git in a routed project reads no repository above its own probes", () => {
  // A repository whose config git can't read, above the folder TMPDIR names: each probe's own empty folder is made under
  // TMPDIR, and git looks no further up than it. The world is made first, outside it, where the tests' identity holds.
  let w: ReturnType<typeof world>;
  const above = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "host-git-above-")),
  );
  const tmpdir = process.env.TMPDIR;
  beforeAll(() => {
    w = world();
    git(above, "init", "-q");
    NodeFS.writeFileSync(NodePath.join(above, ".git", "config"), "[core\n");
    NodeFS.mkdirSync(NodePath.join(above, "tmp"));
    process.env.TMPDIR = NodePath.join(above, "tmp");
  });
  afterAll(() => {
    if (tmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmpdir;
  });

  it.effect(
    "one above TMPDIR whose config git can't read: the host's own config and the repository's hash are read all the same",
    () =>
      Effect.gen(function* () {
        const routed = yield* hostGit(w.routeFile);
        const status = yield* Effect.acquireUseRelease(
          // A user config of its own, so the host's own config is read again rather than taken as read.
          Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, `${IDENTITY}# ${w.root}\n`)),
          () => routed.run(w.project, ["status", "--porcelain"]),
          () => Effect.sync(() => NodeFS.writeFileSync(USER_CONFIG, IDENTITY)),
        );
        assert.equal(status.exitCode, 0, status.stderr);
      }),
  );
});

describe("host git elsewhere is as it was", () => {
  it.effect("an unrouted project keeps its hooks; no route file, nothing changes", () =>
    Effect.gen(function* () {
      const w = world();
      const hook = w.trap("pre-commit");
      const hookPath = NodePath.join(w.other, ".git", "hooks", "pre-commit");
      NodeFS.writeFileSync(hookPath, `#!/bin/sh\n${JSON.stringify(hook.script)}\nexit 0\n`, {
        mode: 0o755,
      });
      const routed = yield* hostGit(w.routeFile);
      NodeFS.writeFileSync(NodePath.join(w.other, "file.txt"), "changed\n");
      const committed = yield* routed.run(w.other, ["commit", "-q", "-am", "theirs"]);
      assert.equal(committed.exitCode, 0, committed.stderr);
      assert.isTrue(hook.ran(), "the other project's hook ran");

      const plain = yield* hostGit(null);
      const head = (yield* plain.run(w.project, ["rev-parse", "HEAD"])).stdout.trim();
      assert.equal(head, git(w.project, "rev-parse", "HEAD"));
    }),
  );

  it.effect("a route file that can't be taken refuses every git call", () =>
    Effect.gen(function* () {
      const w = world();
      const routed = yield* hostGit(NodePath.join(w.root, "missing.json"));
      refusal(
        yield* Effect.exit(routed.run(w.other, ["status", "--porcelain"])),
        /INVAPP_VM_ROUTE names .*missing\.json, which isn't there/,
      );
    }),
  );

  it.effect("VcsProcess's own layer routes by INVAPP_VM_ROUTE", () =>
    Effect.gen(function* () {
      const w = world();
      const vcs = yield* Effect.service(VcsProcess.VcsProcess).pipe(
        Effect.provide(
          vcsLayer.pipe(
            Layer.provide(
              Layer.succeed(HostProcess.Environment, {
                ...process.env,
                // Root's route file in production: a folder that isn't there, not one of the test's own.
                INVAPP_VM_ROUTE: "/nonexistent/invz/vm-route.json",
              }),
            ),
          ),
        ),
      );
      refusal(
        yield* Effect.exit(
          vcs.run({ operation: "HostGit.test", command: "git", args: ["status"], cwd: w.other }),
        ),
        /which isn't there/,
      );
    }),
  );
});

const REPO = NodePath.resolve(import.meta.dirname, "../../../..");
const source = (file: string) => NodeFS.readFileSync(NodePath.join(REPO, file), "utf8");

/** The server's source, its own and its packages', without tests, test kits or generated code. */
const serverSource = () =>
  [
    "apps/server/src",
    ...NodeFS.readdirSync(NodePath.join(REPO, "packages")).map((name) => `packages/${name}/src`),
  ]
    .filter((folder) => NodeFS.existsSync(NodePath.join(REPO, folder)))
    .flatMap((folder) =>
      NodeFS.readdirSync(NodePath.join(REPO, folder), { recursive: true, encoding: "utf8" })
        .filter(
          (file) =>
            /\.(?:[cm]?[jt]s|tsx)$/.test(file) &&
            !/\.(?:test|test-d|fixture|testkit)\.|\.d\.ts$|(?:^|\/)(?:_generated|testUtils|testkit)\//.test(
              file,
            ),
        )
        .map((file) => `${folder}/${file}`),
    );

/** Where the object literal holding `at` opens. */
const openingBrace = (text: string, at: number) => {
  let depth = 0;
  for (let index = at - 1; index >= 0; index--) {
    if (text[index] === "}") depth++;
    if (text[index] !== "{") continue;
    if (depth === 0) return index;
    depth--;
  }
  return -1;
};

/** What `name` was last bound to before `at`: a `const`'s value, or a parameter's type. */
const bindingOf = (text: string, at: number, name: string) => {
  const binding = new RegExp(
    `(?:const|let)\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name})\\s*=\\s*([^;]+);|\\b${name}\\s*:\\s*([A-Za-z][\\w.]*(?:\\["\\w+"\\])?)\\s*[,)]`,
    "g",
  );
  const last = [...text.slice(0, at).matchAll(binding)].at(-1);
  return (last?.[1] ?? last?.[2])?.replaceAll(/\s+/g, " ").trim();
};

// What runs a call through fork/hostGit.ts: VcsProcess (its layer routes each call), SourceControlHost's process (which
// is VcsProcess's), or HostGit.routing itself.
const ROUTED = [
  /^yield\* VcsProcess\.VcsProcess$/,
  /^VcsProcess\.VcsProcess\["Service"\]$/,
  /^yield\* SourceControlHost\.SourceControlHost$/,
  /^sourceControlHost\.process$/,
  /^yield\* HostGit\.routing\(/,
];

// git as a string, by its name or a path to it, in any quotes; and a shell line that starts it.
const GIT = String.raw`(?<quote>["'\x60])(?:[^"'\x60\n]*[/\\])?git(?:\.exe)?\k<quote>`;
const GIT_LINE = String.raw`["'\x60](?:[^"'\x60\n]*[/\\])?git\s`;
const all = (text: string, pattern: string) => text.matchAll(new RegExp(pattern, "g"));

/** Each git `text`, the source of `file`, names for a spawn that isn't run through a routed binding: `file how`, and its line. */
const gitSitesIn = (file: string, text: string) => {
  const site = (at: number, how: string) => ({
    site: `${file} ${how}`,
    line: text.slice(0, at).split("\n").length,
  });
  const named = [...all(text, String.raw`\b(?:command|executable):\s*${GIT}`)].flatMap((match) => {
    const before = text.slice(0, openingBrace(text, match.index));
    // An error's account of a call runs nothing.
    if (/\bnew\s+[\w.]+\(\s*$/.test(before)) return [];
    const run = /(\w+)\s*\.\s*run\(\s*$/.exec(before)?.[1];
    const called = run ?? /(\w+)\(\s*$/.exec(before)?.[1];
    const bound = called === undefined ? undefined : bindingOf(text, match.index, called);
    if (bound !== undefined && ROUTED.some((form) => form.test(bound))) return [];
    return [site(match.index, called === undefined ? "value" : run ? `${run}.run(` : `${called}(`)];
  });
  const given = [...all(text, String.raw`([\w.]+)\(\s*(?<literal>${GIT})\s*[,)]`)].map((match) =>
    site(match.index, `${match[1]}(${match.groups!.literal}`),
  );
  // A constant naming git is a spawn's wherever it goes, which this can't follow.
  const constants = [...all(text, String.raw`\b(?:const|let|var)\s+(\w+)\s*=\s*${GIT}`)].map(
    (match) => site(match.index, `const ${match[1]}`),
  );
  const lines = [
    ...[...all(text, String.raw`([\w.$]+)\(\s*${GIT_LINE}`)]
      .filter((match) => !/\bnew\s+$/.test(text.slice(0, match.index)))
      .map((match) => site(match.index, `${match[1]}("git …"`)),
    ...[...all(text, String.raw`["'\x60]-\w*c["'\x60]\s*,\s*${GIT_LINE}`)].map((match) =>
      site(match.index, `-c "git …"`),
    ),
    ...[...all(text, String.raw`([\w.$]+)\x60(?:[^\x60\n]*[/\\])?git\s`)].map((match) =>
      site(match.index, `${match[1]}\`git …\``),
    ),
  ];
  return [...named, ...given, ...constants, ...lines];
};

/** Each git the server's source names for a spawn that isn't run through a routed binding. */
const gitOutsideTheLayers = () => serverSource().flatMap((file) => gitSitesIn(file, source(file)));

// A probe per way a spawn can name git, each a source file of its own: the guard sees every one.
const PROBES: ReadonlyArray<readonly [form: string, text: string]> = [
  ["in single quotes", `spawn('git', ["status"]);`],
  ["as a template literal", 'spawn(`git`, ["status"]);'],
  ["by a constant", `const GIT = "git";\nspawn(GIT, ["status"]);`],
  ["by its path", `NodeChildProcess.execFile("/usr/bin/git", ["status"]);`],
  ["as a command in single quotes", `run({ command: 'git', args: ["status"] });`],
  ["in a shell line", `NodeChildProcess.execSync("git status");`],
  ["in a shell line a template builds", "NodeChildProcess.exec(`git ${command}`);"],
  ["in a line for sh -c", `spawn("sh", ["-c", "git status"]);`],
  ["in a tagged template", "ChildProcess.make`git status`;"],
];

// The rest, each with why it needn't be routed. A git spawn upstream adds fails here until it's routed, or listed.
const NOT_ROUTED: ReadonlyArray<readonly [site: string, why: string]> = [
  ['apps/server/src/checkpointing/CheckpointStore.ts vcsRegistry.get("git"', "a driver's name"],
  [
    'apps/server/src/fork/hostGit.ts NodeChildProcess.execFile("git"',
    "the layer's own probes: git's version, and the host's own config and a repository's hash from an empty folder, with no repository above it read",
  ],
  ["apps/server/src/fork/hostGit.ts placementOf(", "the driver's call, which it places"],
  [
    "apps/server/src/fork/hostRepository.ts const GIT",
    "the host's own repository for a routed project (fork/adr/0006), never the VM's: hooks off, no config but its own, its input fast-import's bytes; its ignore listing under a memory ceiling, which sh sets before it execs git",
  ],
  [
    "apps/server/src/sourceControl/SourceControlDiscovery.ts value",
    "the version probe, run through VcsProcess (below)",
  ],
  [
    'apps/server/src/vcs/GitVcsDriverCore.ts resolveSpawnCommand("git"',
    "the driver's own spawn, of what HostGit.placeDriverCall placed (below)",
  ],
  ["apps/server/src/vcs/GitVcsDriverCore.ts value", "gitCommandContext: how an error names a call"],
  [
    'apps/server/src/vcs/VcsProvisioningService.ts Effect.succeed("git"',
    "the kind of repository to make",
  ],
  [
    'packages/provider-acp/src/server/clientTerminals.ts resolveExecutable("git"',
    "finds Git for Windows' bash for an agent's terminals; runs no git",
  ],
  [
    'packages/provider-cursor/src/server/workspaceMcpServers.ts ChildProcess.make("git"',
    "Cursor's, in its turns: a routed project admits no Cursor session (vmScope.ts)",
  ],
  [
    'packages/provider-cursor/src/server/workspaceMcpServers.ts spawnAndCollect("git"',
    "that spawn's name, for its errors",
  ],
  [
    'packages/provider-testing/src/replayWorkspace.ts ChildProcess.make("git"',
    "the replay test kit's fixture repository",
  ],
  [
    'packages/shared/src/shell.ts resolveExecutable("git"',
    "finds git's path on macOS; runs no git",
  ],
  [
    "packages/shared/src/shell.ts const MACOS_GIT_SHIM",
    "the xcrun shim's path, which git's resolved path is compared with; runs no git",
  ],
  ["packages/source-control-testing/src/TestSourceControlHost.ts run(", "a test double"],
];

describe("every git the server spawns goes through fork/hostGit.ts", () => {
  it("the check sees git however a spawn names it, and a routed run's in any quotes as routed", () => {
    const unseen = PROBES.filter(([, text]) => gitSitesIn("probe.ts", text).length !== 1);
    assert.deepStrictEqual(
      unseen.map(([form]) => `git ${form}`),
      [],
    );
    const routed =
      "const vcs = yield* VcsProcess.VcsProcess;\nvcs.run({ command: 'git', args: [] });";
    assert.deepStrictEqual(gitSitesIn("probe.ts", routed), []);
  });

  it("each runs through VcsProcess, SourceControlHost's process or HostGit.routing, or is listed with why", () => {
    const found = gitOutsideTheLayers();
    assert.deepStrictEqual(
      found.map(({ site }) => site).toSorted(),
      NOT_ROUTED.map(([site]) => site).toSorted(),
      found.map(({ site, line }) => `${site} (line ${line})`).join("\n"),
    );
  });

  it("the layers route: VcsProcess's, SourceControlHost's process, the driver's spawn and discovery's probe", () => {
    assert.include(
      source("apps/server/src/vcs/VcsProcess.ts"),
      "return VcsProcess.of({ run: yield* HostGit.routing(run, gitConfigEnv) });",
    );
    const host = source("apps/server/src/sourceControl/ServerSourceControlHost.ts");
    assert.include(host, "const process = yield* VcsProcess.VcsProcess;");
    assert.include(host, "process: { run: process.run },");
    assert.match(
      source("apps/server/src/vcs/GitVcsDriverCore.ts"),
      /const placed = yield\* HostGit\.placeDriverCall\([\s\S]{0,200}?resolveSpawnCommand\("git", \[\], \{ env: placed\.env \}\)[\s\S]{0,900}?\.\.\.placed\.args[\s\S]{0,120}?: \[executable, placed\.args\][\s\S]{0,160}?ChildProcess\.make\(spawnCommand, spawnCommandArgs, \{\s*cwd: commandInput\.cwd,\s*env: placed\.env,/,
    );
    assert.match(
      source("apps/server/src/sourceControl/SourceControlDiscovery.ts"),
      /const process = yield\* VcsProcess\.VcsProcess;[\s\S]*?return process\s*\.run\(\{\s*operation: "source-control\.discovery\.probe",\s*command: executable,/,
    );
  });
});

const WORKFLOWS_LAYER = "fork/workflows/lib/host-git.mjs";

/** The workflows' source, without tests or type declarations. */
const workflowsSource = () =>
  NodeFS.readdirSync(NodePath.join(REPO, "fork/workflows"), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.[cm]?[jt]s$/.test(file) && !/\.test\.|\.d\.[cm]?ts$/.test(file))
    .map((file) => `fork/workflows/${file}`);

/** Each git the workflows' source runs outside host-git.mjs: `file how`, and its line. */
const workflowsGitOutsideTheLayer = () =>
  workflowsSource()
    .filter((file) => file !== WORKFLOWS_LAYER)
    .flatMap((file) => {
      const text = source(file);
      // git as a call's program (`spawn("git", …)`), or a shell line it starts (`exec("git push")`, `sh -c "git …"`).
      return [
        ...text.matchAll(/([\w.]+\()\s*(["'`])git\2\s*[,)]/g),
        ...text.matchAll(/([\w.]*\bexec(?:Sync)?\()\s*["'`]git\s/g),
        ...text.matchAll(/(["'`]-c["'`],\s*["'`]git)\s/g),
      ].map((match) => ({
        site: `${file} ${match[1]}`,
        line: text.slice(0, match.index).split("\n").length,
      }));
    });

describe("every git the workflows run goes through their host-git.mjs", () => {
  it("none runs elsewhere in fork/workflows", () => {
    const found = workflowsGitOutsideTheLayer();
    assert.deepStrictEqual(
      found.map(({ site }) => site),
      [],
      found.map(({ site, line }) => `${site} (line ${line})`).join("\n"),
    );
  });

  it("host-git.mjs runs each with the environment hostGitEnv gives it there; its probes need no project", () => {
    const layer = source(WORKFLOWS_LAYER);
    assert.match(
      layer,
      /export const execGit = \(cwd, args, env, done, deadlineMs = GIT_DEADLINE_MS\) => \{\s*const child = NodeChildProcess\.spawn\("git", \[\.\.\.HOST_GIT, \.\.\.args\], \{\s*cwd,\s*env: hostGitEnv\(cwd, env\),\s*detached: true,\s*\}\);/,
    );
    assert.match(
      layer,
      /export const spawnGit = \(cwd, args, env, options\) =>\s*NodeChildProcess\.spawn\(\s*"git",\s*\[\.\.\.HOST_GIT, \.\.\.args\],\s*\{\s*\.\.\.options,\s*cwd,\s*env: hostGitEnv\(cwd, env\),?\s*\},?\s*\);/,
    );
    // Those two; git's version; and gitNowhere's, for the host's own config and the repository's hash, from an empty
    // folder with no repository above it read.
    assert.strictEqual([...layer.matchAll(/NodeChildProcess\.\w+\(\s*"git"/g)].length, 4);
  });

  it("the route file is root's for every caller but the tests: none of the workflows' source names its stand-in", () => {
    assert.deepStrictEqual(
      workflowsSource().filter((file) => source(file).includes("routeOwnerForTests")),
      [WORKFLOWS_LAYER],
    );
  });
});

// A routed capture reads the folder through /proc/self/fd, on Linux alone (vmWorkTree.ts).
const LINUX = HostProcess.Platform.defaultValue() === "linux";

const checkpointsLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-host-checkpoints-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** T3's checkpoints (the driver's) in a zone whose unit names `routeFile`, its home beside it. */
const withCheckpoints = <A, E>(
  routeFile: string,
  body: (checkpoints: VcsDriver.VcsCheckpointOps) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(GitVcsDriver.makeVcsDriverShape(), (driver) => body(driver.checkpoints)).pipe(
    Effect.provide(checkpointsLayer),
    Effect.provideService(HostProcess.Environment, {
      ...process.env,
      HOME: NodePath.join(NodePath.dirname(routeFile), "home"),
      INVAPP_VM_ROUTE: routeFile,
    }),
    Effect.provideService(RouteOwner, ME),
    Effect.provideService(RouteTop, NodePath.dirname(routeFile)),
  );

/** A git in `root`/bin that logs each call (gitCalls), runs `when`, a case of its arguments, then the real git. */
const standInGit = (root: string, when = "never) :") => {
  const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  const bin = NodePath.join(root, "bin");
  NodeFS.mkdirSync(bin);
  const log = NodePath.join(root, "git-calls.log");
  NodeFS.writeFileSync(
    NodePath.join(bin, "git"),
    [
      "#!/bin/sh",
      `{ printf 'cwd %s\\n' "$(pwd -P)"; for arg in "$@"; do printf 'arg %s\\n' "$arg"; done; env | grep '^GIT_' | sed 's/^/env /'; printf 'end\\n'; } >> '${log}'`,
      `case " $* " in ${when};; esac`,
      `exec '${real}' "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
};

/** Each call a standInGit in `root` logged: the folder it ran in, its arguments and its GIT_ variables. */
const gitCalls = (root: string) => {
  const calls: Array<{ cwd: string; args: Array<string>; env: Array<string> }> = [];
  let call = { cwd: "", args: new Array<string>(), env: new Array<string>() };
  for (const line of NodeFS.readFileSync(NodePath.join(root, "git-calls.log"), "utf8").split(
    "\n",
  )) {
    if (line === "end") {
      calls.push(call);
      call = { cwd: "", args: [], env: [] };
    } else if (line.startsWith("cwd ")) call.cwd = line.slice(4);
    else if (line.startsWith("arg ")) call.args.push(line.slice(4));
    else if (line.startsWith("env ")) call.env.push(line.slice(4));
  }
  return calls;
};

/**
 * The calls that name a path in `vmGit`, the VM's .git, by their folder, arguments or GIT_ variables: all but
 * objectFormatOf's read of its config, from an empty folder, which a routed capture reads its object format by.
 */
const namingVmGit = (calls: ReturnType<typeof gitCalls>, vmGit: string) => {
  const there = new RegExp(`${vmGit.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[/:;\\s])`);
  const format = [
    "config",
    "--file",
    NodePath.join(vmGit, "config"),
    "--get",
    "extensions.objectformat",
  ];
  return calls.filter(
    (call) =>
      !(call.args.join("\0") === format.join("\0") && /invz-git-probe-/.test(call.cwd)) &&
      [call.cwd, ...call.args, ...call.env].some((field) => there.test(field)),
  );
};

/** Whether a process has the FIFO `fifo` open to read, or waits to: a writer that doesn't wait lets it go. */
const heldOpen = (fifo: string) => {
  try {
    NodeFS.closeSync(
      NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
    );
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENXIO" || code === "ENOENT") return false;
    throw error;
  }
};

describe.runIf(LINUX)("a routed project's checkpoints", () => {
  it.effect(
    "no git they run names a path in the VM's .git, by its folder, arguments or environment, however it ends",
    () =>
      Effect.gen(function* () {
        const ref = (n: number) =>
          CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/t/${n}`);
        // The VM's HEAD fetched into the host's repository, so a capture reads its tree into the listing's index.
        const fetched = () => {
          const w = world();
          const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
          git(w.root, "init", "-q", "--bare", host);
          git(w.root, "--git-dir", host, "fetch", "-q", w.project, "+HEAD:refs/invz/vm/HEAD");
          return { w, host };
        };
        const logged = <A, E>(
          w: ReturnType<typeof world>,
          when: string | undefined,
          body: (checkpoints: VcsDriver.VcsCheckpointOps) => Effect.Effect<A, E>,
        ) =>
          Effect.acquireUseRelease(
            Effect.sync(() => pathFirst(standInGit(w.root, when))),
            () => withCheckpoints(w.routeFile, (checkpoints) => Effect.exit(body(checkpoints))),
            (putBack) => Effect.sync(putBack),
          );
        const done = fetched();
        const ran = yield* logged(done.w, undefined, (checkpoints) =>
          Effect.gen(function* () {
            yield* checkpoints.captureCheckpoint({ cwd: done.w.project, checkpointRef: ref(1) });
            NodeFS.writeFileSync(NodePath.join(done.w.project, "file.txt"), "changed\n");
            const range = yield* checkpoints.captureCheckpoint({
              cwd: done.w.project,
              checkpointRef: ref(2),
              previousCheckpointRef: ref(1),
            });
            const diff = yield* checkpoints.diffCheckpoints({
              cwd: done.w.project,
              fromCheckpointRef: ref(1),
              toCheckpointRef: ref(2),
              ignoreWhitespace: false,
              format: "numstat",
            });
            const copied = yield* checkpoints.copyCheckpointRef({
              cwd: done.w.project,
              fromCheckpointRef: ref(2),
              toCheckpointRef: ref(3),
            });
            const there = yield* checkpoints.hasCheckpointRef({
              cwd: done.w.project,
              checkpointRef: ref(3),
            });
            yield* checkpoints.deleteCheckpointRefs({
              cwd: done.w.project,
              checkpointRefs: [ref(1), ref(2), ref(3)],
            });
            const gone = !(yield* checkpoints.hasCheckpointRef({
              cwd: done.w.project,
              checkpointRef: ref(3),
            }));
            return { unchanged: range?.unchanged, diff, copied, there, gone };
          }),
        );
        assert.deepStrictEqual(
          ran._tag === "Success" ? { ...ran.value, diff: ran.value.diff.split("\0") } : ran,
          { unchanged: false, diff: ["1\t1\tfile.txt", ""], copied: true, there: true, gone: true },
        );
        // Refused: the fetched HEAD's tree is gone, so read-tree fails.
        const unread = fetched();
        const tree = git(
          unread.w.root,
          "--git-dir",
          unread.host,
          "rev-parse",
          "refs/invz/vm/HEAD^{tree}",
        );
        NodeFS.rmSync(NodePath.join(unread.host, "objects", tree.slice(0, 2), tree.slice(2)));
        const refused = yield* logged(unread.w, undefined, (checkpoints) =>
          checkpoints.captureCheckpoint({ cwd: unread.w.project, checkpointRef: ref(1) }),
        );
        refusal(refused, /the VM's HEAD, as last fetched, can't be read/);
        // Failed: fast-import ends before it imports anything.
        const broken = fetched();
        const failed = yield* logged(broken.w, `*" fast-import "*) exit 1`, (checkpoints) =>
          checkpoints.captureCheckpoint({ cwd: broken.w.project, checkpointRef: ref(1) }),
        );
        assert.equal(failed._tag, "Failure", "a capture whose import failed was taken");
        for (const [w, command] of [
          [done.w, "read-tree"],
          [unread.w, "read-tree"],
          [broken.w, "fast-import"],
        ] as const) {
          const calls = gitCalls(w.root);
          assert.isTrue(
            calls.some((call) => call.args.includes(command)),
            `no git ${command} ran`,
          );
          assert.deepStrictEqual(namingVmGit(calls, NodePath.join(w.project, ".git")), []);
        }
      }),
  );

  it.effect(
    "leave out what the folder's .gitignore files ignore, keep what's tracked, follow no link",
    () =>
      Effect.gen(function* () {
        const w = world();
        const at = (path: string) => NodePath.join(w.project, path);
        NodeFS.writeFileSync(at(".gitignore"), "*.log\n!keep.log\nnode_modules/\n");
        NodeFS.writeFileSync(at("tracked.log"), "tracked\n");
        git(w.project, "add", "--force", ".gitignore", "tracked.log");
        git(w.project, "commit", "-q", "-m", "ignores");
        // The VM's HEAD as a fetch leaves it in the host's own repository (hostRepository.ts, fetchFromVm).
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        git(w.root, "init", "-q", "--bare", host);
        git(w.root, "--git-dir", host, "fetch", "-q", w.project, "+HEAD:refs/invz/vm/HEAD");
        for (const path of [
          "node_modules/a/b.js",
          "x.log",
          "keep.log",
          "src/a.ts",
          "lib/code.js",
        ]) {
          NodeFS.mkdirSync(NodePath.dirname(at(path)), { recursive: true });
          NodeFS.writeFileSync(at(path), `${path}\n`);
        }
        // A .gitignore that's a link: followed, the patterns it names outside the project would leave lib/code.js out.
        NodeFS.writeFileSync(NodePath.join(w.root, "patterns"), "*.js\n");
        NodeFS.symlinkSync(NodePath.join(w.root, "patterns"), at("lib/.gitignore"));
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        yield* withCheckpoints(w.routeFile, (checkpoints) =>
          checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
        );
        assert.deepStrictEqual(
          git(w.root, "--git-dir", host, "ls-tree", "-r", "--name-only", ref).split("\n"),
          [
            ".gitignore",
            "file.txt",
            "keep.log",
            "lib/.gitignore",
            "lib/code.js",
            "src/a.ts",
            "tracked.log",
          ],
        );
      }),
  );

  it.effect(
    "keep what's tracked, or untracked and not ignored: an ignored file beside kept ones in a folder stays out",
    () =>
      Effect.gen(function* () {
        const w = world();
        // No HEAD fetched, as before 2c's first fetch: every folder is untracked.
        const at = (path: string) => NodePath.join(w.project, path);
        NodeFS.writeFileSync(at(".gitignore"), "*.log\n.env\n");
        for (const [path, text] of [
          ["build/out.log", "out\n"],
          ["build/src.c", "src\n"],
          ["config/.env", "SECRET=1\n"],
          ["config/app.yaml", "app\n"],
          ["deps/node_modules/x/i.log", "i\n"],
          ["deps/keep.c", "keep\n"],
        ] as const) {
          NodeFS.mkdirSync(NodePath.dirname(at(path)), { recursive: true });
          NodeFS.writeFileSync(at(path), text);
        }
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        yield* withCheckpoints(w.routeFile, (checkpoints) =>
          checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
        );
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        assert.deepStrictEqual(
          git(w.root, "--git-dir", host, "ls-tree", "-r", "--name-only", ref).split("\n"),
          [".gitignore", "build/src.c", "config/app.yaml", "deps/keep.c", "file.txt"],
        );
      }),
  );

  it.effect(
    "refuse a capture where a kept name isn't UTF-8, saying how many, which it would lose; an ignored one stays out",
    () =>
      Effect.gen(function* () {
        const w = world();
        // A name as its bytes: latin1's é, 0xe9, is no UTF-8.
        const named = (path: string) => Buffer.from(NodePath.join(w.project, path), "latin1");
        NodeFS.writeFileSync(NodePath.join(w.project, ".gitignore"), "*.log\n");
        NodeFS.writeFileSync(named("ignored\xe9.log"), "ignored\n");
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        const first = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        yield* withCheckpoints(w.routeFile, (checkpoints) =>
          checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: first }),
        );
        assert.deepStrictEqual(
          git(w.root, "--git-dir", host, "ls-tree", "-r", "--name-only", first).split("\n"),
          [".gitignore", "file.txt"],
        );
        NodeFS.writeFileSync(named("latin\xe9.txt"), "kept\n");
        NodeFS.mkdirSync(named("caf\xe9"));
        NodeFS.writeFileSync(named("caf\xe9/a.txt"), "kept\n");
        const second = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/2");
        refusal(
          yield* withCheckpoints(w.routeFile, (checkpoints) =>
            Effect.exit(checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: second })),
          ),
          /holds names that aren't UTF-8 \(2\)/,
        );
        assert.equal(git(w.root, "--git-dir", host, "for-each-ref", second), "");
      }),
  );

  it.effect(
    "read only what the walk finds: a kept path that's a link is a link, never what it names",
    () =>
      Effect.gen(function* () {
        const w = world();
        const at = (path: string) => NodePath.join(w.project, path);
        NodeFS.mkdirSync(at("dir"));
        NodeFS.writeFileSync(at("dir/secret.txt"), "tracked\n");
        NodeFS.writeFileSync(at("top.txt"), "tracked\n");
        git(w.project, "add", "dir/secret.txt", "top.txt");
        git(w.project, "commit", "-q", "-m", "tracked");
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        git(w.root, "init", "-q", "--bare", host);
        git(w.root, "--git-dir", host, "fetch", "-q", w.project, "+HEAD:refs/invz/vm/HEAD");
        // The host's own, outside the project: the VM puts links to it where tracked paths were.
        const outside = NodePath.join(w.root, "outside");
        NodeFS.mkdirSync(outside);
        NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "the host's own\n");
        NodeFS.rmSync(at("dir"), { recursive: true });
        NodeFS.symlinkSync(outside, at("dir"));
        NodeFS.rmSync(at("top.txt"));
        NodeFS.symlinkSync(NodePath.join(outside, "secret.txt"), at("top.txt"));
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        yield* withCheckpoints(w.routeFile, (checkpoints) =>
          checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
        );
        assert.deepStrictEqual(
          git(w.root, "--git-dir", host, "ls-tree", "-r", ref)
            .split("\n")
            .map((line) => line.replace(/ [0-9a-f]{40,64}\t/, "\t")),
          ["120000 blob\tdir", "100644 blob\tfile.txt", "120000 blob\ttop.txt"],
        );
        const secret = NodeChildProcess.execFileSync("git", ["hash-object", "--stdin"], {
          input: "the host's own\n",
          encoding: "utf8",
        }).trim();
        const read = (() => {
          try {
            git(w.root, "--git-dir", host, "cat-file", "-e", secret);
            return true;
          } catch {
            return false;
          }
        })();
        assert.isFalse(read, "the host's own file was read into the capture");
      }),
  );

  it.effect(
    "refuse a capture whose list of kept paths is past its bound, never take part of it",
    () =>
      Effect.gen(function* () {
        const w = world();
        for (let n = 0; n < 8; n++) {
          NodeFS.writeFileSync(NodePath.join(w.project, `kept-${n}.txt`), "kept\n");
        }
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        const exit = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.exit(checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref })),
        ).pipe(Effect.provideService(HostCheckpoints.ListingBytes, 64));
        refusal(exit, /git keeps more paths in .* than 64 bytes may list/);
      }),
  );

  it.effect(
    "a listing that never ends, on a FIFO where git reads a .gitignore or a nested repository's HEAD, times out the capture and stops its git",
    () =>
      Effect.gen(function* () {
        // The two FIFOs real git blocks on, and a stand-in that blocks itself once it has said so, whose end is seen.
        for (const planted of ["sub/.gitignore", "nested/.git/HEAD", null] as const) {
          const w = world();
          const fifo = planted === null ? null : NodePath.join(w.project, planted);
          // A nested repository to git by its objects and refs, which it looks for once it has read its HEAD.
          for (const folder of ["sub", "nested/.git/objects", "nested/.git/refs"]) {
            NodeFS.mkdirSync(NodePath.join(w.project, folder), { recursive: true });
          }
          if (fifo !== null) NodeChildProcess.execFileSync("mkfifo", [fifo]);
          const started = NodePath.join(w.root, "listing-started");
          NodeChildProcess.execFileSync("mkfifo", [started]);
          const pidFile = NodePath.join(w.root, "listing.pid");
          const bin = standInGit(
            w.root,
            fifo === null
              ? `*" ls-files "*) echo $$ > '${pidFile}'; echo started > '${started}'; exec sleep 600`
              : `*" ls-files "*) echo started > '${started}'`,
          );
          const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
          const said = yield* Effect.acquireUseRelease(
            Effect.sync(() => pathFirst(bin)),
            () =>
              withCheckpoints(w.routeFile, (checkpoints) =>
                Effect.gen(function* () {
                  const capture = yield* Effect.forkChild(
                    Effect.exit(
                      checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
                    ),
                    { startImmediately: true },
                  );
                  const first = yield* Effect.raceFirst(
                    Effect.as(
                      Effect.promise(() => NodeFS.promises.readFile(started, "utf8")),
                      "listing" as const,
                    ),
                    Effect.map(Fiber.await(capture), (exit) => JSON.stringify(exit)),
                  );
                  assert.equal(
                    first,
                    "listing",
                    "the capture ended before git listed what it ignores",
                  );
                  yield* TestClock.adjust(Duration.millis(30_000));
                  return {
                    exit: yield* Fiber.join(capture),
                    waiting: fifo !== null && heldOpen(fifo),
                  };
                }),
              ),
            (putBack) =>
              Effect.sync(() => {
                putBack();
                if (fifo !== null) heldOpen(fifo);
                heldOpen(started);
              }),
          );
          const text = JSON.stringify(said.exit);
          assert.equal(said.exit._tag, "Failure", `${planted}: not stopped`);
          assert.match(text, /"_tag":"VcsProcessTimeoutError"/);
          assert.match(text, /"operation":"HostCheckpoints\.captureCheckpoint"/);
          assert.match(text, /"command":"git ls-files"/);
          assert.match(text, /"timeoutMs":30000/);
          if (fifo !== null) assert.isFalse(said.waiting, `a git still waits on ${planted}`);
          else {
            const pid = Number(NodeFS.readFileSync(pidFile, "utf8"));
            assert.throws(
              () => process.kill(pid, 0),
              /ESRCH/,
              `the listing's git, ${pid}, still runs`,
            );
          }
        }
      }),
  );

  it.effect(
    "git before 2.36 refuses the capture: before 2.32 it follows a link where a .gitignore is, before 2.36 it can't sync",
    () =>
      Effect.gen(function* () {
        for (const version of ["2.31.8", "2.35.9"]) {
          const w = world();
          const bin = standInGit(w.root, `*" --version "*) echo 'git version ${version}'; exit 0`);
          const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
          const exit = yield* Effect.acquireUseRelease(
            Effect.sync(() => pathFirst(bin)),
            () =>
              withCheckpoints(w.routeFile, (checkpoints) =>
                Effect.exit(checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref })),
              ),
            (putBack) => Effect.sync(putBack),
          );
          refusal(
            exit,
            new RegExp(
              `git version ${version.replaceAll(".", "\\.")}, can't capture .*: it needs git 2\\.36 or later`,
            ),
          );
        }
      }),
  );

  it.effect(
    "a git that never answers in making the host's repository or importing the capture times it out, stopped",
    () =>
      Effect.gen(function* () {
        for (const command of ["init", "fast-import"]) {
          const w = world();
          const started = NodePath.join(w.root, "git-started");
          NodeChildProcess.execFileSync("mkfifo", [started]);
          const pidFile = NodePath.join(w.root, "git.pid");
          const bin = standInGit(
            w.root,
            `*" ${command} "*) echo $$ > '${pidFile}'; echo started > '${started}'; exec sleep 600`,
          );
          const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
          const exit = yield* Effect.acquireUseRelease(
            Effect.sync(() => pathFirst(bin)),
            () =>
              withCheckpoints(w.routeFile, (checkpoints) =>
                Effect.gen(function* () {
                  const capture = yield* Effect.forkChild(
                    Effect.exit(
                      checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
                    ),
                    { startImmediately: true },
                  );
                  const first = yield* Effect.raceFirst(
                    Effect.as(
                      Effect.promise(() => NodeFS.promises.readFile(started, "utf8")),
                      "started" as const,
                    ),
                    Effect.map(Fiber.await(capture), (exit) => JSON.stringify(exit)),
                  );
                  assert.equal(first, "started", `the capture ended before git ${command} started`);
                  yield* TestClock.adjust(Duration.millis(30_000));
                  return yield* Fiber.join(capture);
                }),
              ),
            (putBack) =>
              Effect.sync(() => {
                putBack();
                heldOpen(started);
              }),
          );
          const text = JSON.stringify(exit);
          assert.equal(exit._tag, "Failure", `git ${command} wasn't stopped`);
          assert.match(text, /"_tag":"VcsProcessTimeoutError"/);
          assert.match(text, new RegExp(`"command":"git ${command}"`));
          const pid = Number(NodeFS.readFileSync(pidFile, "utf8"));
          assert.throws(() => process.kill(pid, 0), /ESRCH/, `git ${command}, ${pid}, still runs`);
          assert.deepStrictEqual(
            namingVmGit(gitCalls(w.root), NodePath.join(w.project, ".git")),
            [],
          );
        }
      }),
  );

  it.effect(
    "capture a worktree git made for the project, never a repository of its own in its worktrees folder",
    () =>
      Effect.gen(function* () {
        const w = world();
        const worktrees = NodePath.join(w.projects, ".worktrees", "web");
        const made = NodePath.join(worktrees, "t1");
        git(w.project, "worktree", "add", "-q", "-b", "t1", made);
        // A repository of its own where the project's worktrees go: its files aren't the route's index's to judge.
        const solo = NodePath.join(worktrees, "solo");
        NodeFS.mkdirSync(solo);
        git(solo, "init", "-q", "-b", "main");
        NodeFS.writeFileSync(NodePath.join(solo, "own.txt"), "own\n");
        git(solo, "add", "own.txt");
        git(solo, "commit", "-q", "-m", "own");
        const said = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.forEach([made, solo], (cwd, n) =>
            Effect.exit(
              checkpoints.captureCheckpoint({
                cwd,
                checkpointRef: CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/t/${n}`),
              }),
            ),
          ),
        );
        assert.equal(said[0]!._tag, "Success", JSON.stringify(said[0]));
        unsupported(
          said[1]!,
          /solo is a folder in .*'s folders, not the root of the project or of one of its worktrees/,
        );
      }),
  );

  it.effect(
    "set up the host's repository one capture at a time, and write nothing to it once it's made",
    () =>
      Effect.gen(function* () {
        const w = world();
        const worktree = (name: string) => {
          const path = NodePath.join(w.projects, ".worktrees", "web", name);
          git(w.project, "worktree", "add", "-q", "-b", name, path);
          return path;
        };
        const one = worktree("t1");
        const two = worktree("t2");
        const at = (name: string) => NodePath.join(w.root, name);
        for (const fifo of ["holding", "second", "release"]) {
          NodeChildProcess.execFileSync("mkfifo", [at(fifo)]);
        }
        const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim();
        // The first capture's first config write holds config.lock, as git does, until released. The next setup call
        // is the second capture's, run before it says so; objectFormatOf's read of the route's config isn't setup.
        const bin = standInGit(
          w.root,
          [
            `*" config --file "*) : ;;`,
            `*" init "*|*" config "*)`,
            `case " $* " in *" config core.hooksPath "*) if [ ! -e '${at("held")}' ]; then : > "$GIT_DIR/config.lock"; : > '${at("held")}'; echo held > '${at("holding")}'; cat '${at("release")}' > /dev/null; rm -f "$GIT_DIR/config.lock"; exec '${real}' "$@"; fi;; esac`,
            `if [ -e '${at("held")}' ] && [ ! -e '${at("seen")}' ]; then : > '${at("seen")}'; '${real}' "$@"; code=$?; echo seen > '${at("second")}'; exit $code; fi`,
          ].join("\n"),
        );
        const ref = (n: number) =>
          CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/t/${n}`);
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        const [first, second, made] = yield* Effect.acquireUseRelease(
          Effect.sync(() => pathFirst(bin)),
          () =>
            withCheckpoints(w.routeFile, (checkpoints) =>
              Effect.gen(function* () {
                const capture = (cwd: string, n: number) =>
                  Effect.forkChild(
                    Effect.exit(checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(n) })),
                    { startImmediately: true },
                  );
                const signal = (fifo: string) =>
                  Effect.promise(() => NodeFS.promises.readFile(at(fifo), "utf8"));
                const a = yield* capture(one, 1);
                const held = yield* Effect.raceFirst(
                  Effect.as(signal("holding"), "held" as const),
                  Effect.map(Fiber.await(a), (exit) => JSON.stringify(exit)),
                );
                assert.equal(held, "held", "the first capture ended before its setup wrote config");
                const b = yield* capture(two, 2);
                // Its setup call ran, against the lock the first one holds, before it said so; it may end first.
                yield* Effect.raceFirst(signal("second"), Fiber.await(b));
                assert.isTrue(
                  NodeFS.existsSync(at("seen")),
                  "the second capture ended before it set anything up",
                );
                NodeFS.writeFileSync(at("release"), "go\n");
                const both = [yield* Fiber.join(a), yield* Fiber.join(b)];
                // Made: a lock another holds is no matter to a capture that writes no config.
                NodeFS.writeFileSync(NodePath.join(host, "config.lock"), "");
                const again = yield* Effect.exit(
                  checkpoints.captureCheckpoint({ cwd: one, checkpointRef: ref(3) }),
                );
                NodeFS.rmSync(NodePath.join(host, "config.lock"), { force: true });
                return [...both, again];
              }),
            ),
          (putBack) =>
            Effect.sync(() => {
              putBack();
              for (const fifo of ["holding", "second", "release"]) heldOpen(at(fifo));
            }),
        );
        for (const exit of [first, second, made])
          assert.equal(exit!._tag, "Success", JSON.stringify(exit));
      }),
  );

  it.effect(
    "a capture whose tree isn't read in time leaves its ref as it was: no failed import is published",
    () =>
      Effect.gen(function* () {
        const w = world();
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        yield* withCheckpoints(w.routeFile, (checkpoints) =>
          checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
        );
        const before = git(w.root, "--git-dir", host, "rev-parse", ref);
        NodeFS.writeFileSync(NodePath.join(w.project, "file.txt"), "changed\n");
        const started = NodePath.join(w.root, "lookup-started");
        NodeChildProcess.execFileSync("mkfifo", [started]);
        // The lookup of the imported commit's tree never answers.
        const bin = standInGit(
          w.root,
          `*" rev-parse --verify --end-of-options "*) echo started > '${started}'; exec sleep 600`,
        );
        const exit = yield* Effect.acquireUseRelease(
          Effect.sync(() => pathFirst(bin)),
          () =>
            withCheckpoints(w.routeFile, (checkpoints) =>
              Effect.gen(function* () {
                const capture = yield* Effect.forkChild(
                  Effect.exit(
                    checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
                  ),
                  { startImmediately: true },
                );
                const first = yield* Effect.raceFirst(
                  Effect.as(
                    Effect.promise(() => NodeFS.promises.readFile(started, "utf8")),
                    "started" as const,
                  ),
                  Effect.map(Fiber.await(capture), (exit) => JSON.stringify(exit)),
                );
                assert.equal(first, "started", "the capture ended before its tree was looked up");
                yield* TestClock.adjust(Duration.millis(30_000));
                return yield* Fiber.join(capture);
              }),
            ),
          (putBack) =>
            Effect.sync(() => {
              putBack();
              heldOpen(started);
            }),
        );
        assert.match(JSON.stringify(exit), /"_tag":"VcsProcessTimeoutError"/);
        assert.equal(
          git(w.root, "--git-dir", host, "rev-parse", ref),
          before,
          "the failed import was published",
        );
      }),
  );

  it.effect("leave out a repository nested in the project, which is its own checkpoint's", () =>
    Effect.gen(function* () {
      const w = world();
      const vendor = NodePath.join(w.project, "vendor");
      NodeFS.mkdirSync(vendor);
      git(vendor, "init", "-q", "-b", "main");
      NodeFS.writeFileSync(NodePath.join(vendor, "lib.js"), "lib\n");
      git(vendor, "add", "lib.js");
      git(vendor, "commit", "-q", "-m", "lib");
      NodeFS.writeFileSync(NodePath.join(vendor, "uncommitted.txt"), "mine\n");
      const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
      const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
      yield* withCheckpoints(w.routeFile, (checkpoints) =>
        checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
      );
      assert.deepStrictEqual(
        git(w.root, "--git-dir", host, "ls-tree", "-r", "--name-only", ref).split("\n"),
        ["file.txt"],
      );
    }),
  );

  // Root reads a file its mode closes.
  it.effect.skipIf(ME === 0)(
    "refuse a capture where git couldn't read a rule for what's ignored, rather than take what it ignores",
    () =>
      Effect.gen(function* () {
        const w = world();
        NodeFS.mkdirSync(NodePath.join(w.project, "sub"));
        NodeFS.writeFileSync(NodePath.join(w.project, "sub/x.log"), "x\n");
        const rules = NodePath.join(w.project, "sub/.gitignore");
        NodeFS.writeFileSync(rules, "*.log\n", { mode: 0o000 });
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        const exit = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.exit(checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref })),
        );
        NodeFS.chmodSync(rules, 0o644);
        refusal(exit, /git couldn't read 1 of the rules for what's ignored in .*Permission denied/);
      }),
  );

  it.effect(
    "refuse a capture whose listing of what it keeps needs more memory than its ceiling, never complete it",
    () =>
      Effect.gen(function* () {
        const w = world();
        // Rules of short lines cost git far more than their bytes, and each tracked folder's are held below it.
        let folder = w.project;
        for (const name of ["d0", "d1", "d2"]) {
          folder = NodePath.join(folder, name);
          NodeFS.mkdirSync(folder);
          NodeFS.writeFileSync(NodePath.join(folder, ".gitignore"), "x\n".repeat(1024 * 1024));
          NodeFS.writeFileSync(NodePath.join(folder, "file.txt"), "kept\n");
        }
        git(w.project, "add", ".");
        git(w.project, "commit", "-q", "-m", "rules");
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        git(w.root, "init", "-q", "--bare", host);
        git(w.root, "--git-dir", host, "fetch", "-q", w.project, "+HEAD:refs/invz/vm/HEAD");
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        const exit = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.exit(checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref })),
        ).pipe(Effect.provideService(HostCheckpoints.ListingMemory, 64 * 1024 * 1024));
        refusal(exit, /the paths a capture of .* keeps weren't listed: fatal: Out of memory/);
        assert.equal(git(w.root, "--git-dir", host, "for-each-ref", "refs/t3"), "");
      }),
  );

  it.effect(
    "list what's kept, and read the index it's listed by, with git's data memory at its ceiling, first for an OOM kill",
    () =>
      Effect.gen(function* () {
        const w = world();
        // The VM's HEAD fetched, so read-tree fills the listing's index from it.
        const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        git(w.root, "init", "-q", "--bare", host);
        git(w.root, "--git-dir", host, "fetch", "-q", w.project, "+HEAD:refs/invz/vm/HEAD");
        const limits = NodePath.join(w.root, "limits");
        const bin = standInGit(
          w.root,
          `*" read-tree "*|*" ls-files "*) for word in "$@"; do case "$word" in read-tree|ls-files) printf '%s %s %s\\n' "$word" "$(cat /proc/self/oom_score_adj)" "$(ulimit -d)" >> '${limits}';; esac; done`,
        );
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        yield* Effect.acquireUseRelease(
          Effect.sync(() => pathFirst(bin)),
          () =>
            withCheckpoints(w.routeFile, (checkpoints) =>
              checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref }),
            ).pipe(Effect.provideService(HostCheckpoints.ListingMemory, 512 * 1024 * 1024)),
          (putBack) => Effect.sync(putBack),
        );
        assert.deepStrictEqual(NodeFS.readFileSync(limits, "utf8").trim().split("\n"), [
          `read-tree 1000 ${512 * 1024}`,
          `ls-files 1000 ${512 * 1024}`,
        ]);
      }),
  );

  it.effect.skipIf(ME === 0)(
    "refuse a capture where git said what this check can't read: a warning a newline in a name split",
    () =>
      Effect.gen(function* () {
        const w = world();
        const folder = NodePath.join(w.project, "a\nb");
        NodeFS.mkdirSync(folder);
        NodeFS.writeFileSync(NodePath.join(folder, "x.log"), "x\n");
        const rules = NodePath.join(folder, ".gitignore");
        NodeFS.writeFileSync(rules, "*.log\n", { mode: 0o000 });
        const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        const exit = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.exit(checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref })),
        );
        NodeFS.chmodSync(rules, 0o644);
        refusal(
          exit,
          /git said what this check can't read while it listed what a capture of .* keeps/,
        );
      }),
  );

  it.effect("write their objects, their packs' indexes and refs to disk before git ends", () =>
    Effect.gen(function* () {
      const w = world();
      const logged = NodePath.join(w.root, "git-args.log");
      const bin = standInGit(
        w.root,
        `*" fast-import "*|*" update-ref "*) printf '%s\\n' "$*" >> '${logged}'`,
      );
      const ref = (n: number) => CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/t/${n}`);
      yield* Effect.acquireUseRelease(
        Effect.sync(() => pathFirst(bin)),
        () =>
          withCheckpoints(w.routeFile, (checkpoints) =>
            Effect.gen(function* () {
              yield* checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: ref(1) });
              yield* checkpoints.copyCheckpointRef({
                cwd: w.project,
                fromCheckpointRef: ref(1),
                toCheckpointRef: ref(2),
              });
            }),
          ),
        (putBack) => Effect.sync(putBack),
      );
      const lines = NodeFS.readFileSync(logged, "utf8").split("\n");
      for (const command of ["fast-import", "update-ref"]) {
        const line = lines.find((one) => one.includes(` ${command} `));
        assert.match(
          line ?? `no ${command}`,
          /-c core\.fsync=objects,pack-metadata,reference -c core\.fsyncMethod=fsync /,
        );
      }
    }),
  );
});

describe("a routed project's checkpoint read-backs never take a git that didn't answer for an answer", () => {
  it.effect("one killed, or none to start: an error, never a missing ref or a deleted one", () =>
    Effect.gen(function* () {
      const w = world();
      const gitDir = NodePath.join(w.root, "host.git");
      git(w.root, "clone", "-q", "--bare", w.project, gitDir);
      const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
      git(w.root, "--git-dir", gitDir, "update-ref", ref, "HEAD");
      const host = HostCheckpoints.readBacks(gitDir);
      const cwd = w.project;
      const each = Effect.gen(function* () {
        return {
          has: yield* Effect.exit(host.hasCheckpointRef({ cwd, checkpointRef: ref })),
          copied: yield* Effect.exit(
            host.copyCheckpointRef({
              cwd,
              fromCheckpointRef: ref,
              toCheckpointRef: CheckpointRef.make(`${ref}-copy`),
            }),
          ),
          deleted: yield* Effect.exit(host.deleteCheckpointRefs({ cwd, checkpointRefs: [ref] })),
        };
      });
      const tags = (said: Record<string, { readonly _tag: string }>) =>
        Object.fromEntries(
          Object.entries(said).map(([name, exit]) => [
            name,
            exit._tag === "Success"
              ? "answered"
              : (/"_tag":"(Vcs[A-Za-z]+Error)"/.exec(JSON.stringify(exit))?.[1] ?? "failed"),
          ]),
        );
      // git, but killed as it looks a ref up or deletes one.
      const killing = standInGit(
        w.root,
        `*" rev-parse --verify --quiet "*|*" update-ref -d "*) kill -9 $$`,
      );
      const killed = yield* Effect.acquireUseRelease(
        Effect.sync(() => pathFirst(killing)),
        () => each,
        (putBack) => Effect.sync(putBack),
      );
      const none = NodePath.join(w.root, "no-git");
      NodeFS.mkdirSync(none);
      const missing = yield* Effect.acquireUseRelease(
        Effect.sync(() => pathOnly(none)),
        () => each,
        (putBack) => Effect.sync(putBack),
      );
      assert.deepStrictEqual(
        { killed: tags(killed), missing: tags(missing) },
        {
          killed: {
            has: "VcsProcessMissingExitCodeError",
            copied: "VcsProcessMissingExitCodeError",
            deleted: "VcsProcessMissingExitCodeError",
          },
          missing: {
            has: "VcsProcessSpawnError",
            copied: "VcsProcessSpawnError",
            deleted: "VcsProcessSpawnError",
          },
        },
      );
      assert.equal(
        git(w.root, "--git-dir", gitDir, "rev-parse", ref),
        git(w.project, "rev-parse", "HEAD"),
      );
    }),
  );

  it.effect("one that never ends: a timeout at VcsProcess's deadline, its git stopped", () =>
    Effect.gen(function* () {
      const w = world();
      const gitDir = NodePath.join(w.root, "host.git");
      git(w.root, "clone", "-q", "--bare", w.project, gitDir);
      const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
      git(w.root, "--git-dir", gitDir, "update-ref", ref, "HEAD");
      const started = NodePath.join(w.root, "diff-started");
      NodeChildProcess.execFileSync("mkfifo", [started]);
      const pidFile = NodePath.join(w.root, "diff.pid");
      // git, but its diff says it has started, then never answers: only its cancellation ends it.
      const bin = standInGit(
        w.root,
        `*" diff "*) echo $$ > '${pidFile}'; echo started > '${started}'; exec sleep 600`,
      );
      const exit = yield* Effect.acquireUseRelease(
        Effect.sync(() => pathFirst(bin)),
        () =>
          Effect.gen(function* () {
            const diff = yield* Effect.forkChild(
              Effect.exit(
                HostCheckpoints.readBacks(gitDir).diffCheckpoints({
                  cwd: w.project,
                  fromCheckpointRef: ref,
                  toCheckpointRef: ref,
                  ignoreWhitespace: false,
                }),
              ),
              { startImmediately: true },
            );
            const first = yield* Effect.raceFirst(
              Effect.as(
                Effect.promise(() => NodeFS.promises.readFile(started, "utf8")),
                "started" as const,
              ),
              Effect.map(Fiber.await(diff), (exit) => JSON.stringify(exit)),
            );
            assert.equal(first, "started", "the diff ended before its git started");
            yield* TestClock.adjust(Duration.millis(30_000));
            return yield* Fiber.join(diff);
          }),
        (putBack) =>
          Effect.sync(() => {
            putBack();
            heldOpen(started);
          }),
      );
      const text = JSON.stringify(exit);
      assert.equal(exit._tag, "Failure", "the diff wasn't stopped");
      assert.match(text, /"_tag":"VcsProcessTimeoutError"/);
      assert.match(text, /"command":"git diff"/);
      assert.match(text, /"timeoutMs":30000/);
      const pid = Number(NodeFS.readFileSync(pidFile, "utf8"));
      assert.throws(() => process.kill(pid, 0), /ESRCH/, `the diff's git, ${pid}, still runs`);
    }),
  );
});

describe("a routed project's checkpoint is its worktree's whole", () => {
  it.effect(
    "a capture placed in a folder inside the project, or in a repository nested there, is unsupported",
    () =>
      Effect.gen(function* () {
        for (const nested of [false, true]) {
          const w = world();
          const sub = NodePath.join(w.project, nested ? "vendor" : "sub");
          NodeFS.mkdirSync(sub);
          NodeFS.writeFileSync(NodePath.join(sub, "file.txt"), "sub\n");
          // A repository of its own inside the project, as a nested checkout is: its .git isn't the route's.
          if (nested) git(sub, "init", "-q", "-b", "main");
          const exit = yield* withCheckpoints(w.routeFile, (checkpoints) =>
            Effect.exit(
              checkpoints.captureCheckpoint({
                cwd: sub,
                checkpointRef: CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1"),
              }),
            ),
          );
          unsupported(
            exit,
            /(sub|vendor) is a folder in .*'s folders, not the root of the project or of one of its worktrees/,
          );
        }
      }),
  );

  it.effect(
    "the checkpoint service skips such a scope's baseline and records its checkpoint missing, warning of nothing",
    () =>
      Effect.gen(function* () {
        for (const nested of [false, true]) {
          const w = world();
          const name = nested ? "vendor" : "sub";
          const sub = NodePath.join(w.project, name);
          NodeFS.mkdirSync(sub);
          NodeFS.writeFileSync(NodePath.join(sub, "file.txt"), "sub\n");
          if (nested) git(sub, "init", "-q", "-b", "main");
          const scope: OrchestrationV2CheckpointScope = {
            id: CheckpointScopeId.make(`checkpoint-scope:routed-${name}`),
            threadId: ThreadId.make("thread:routed"),
            runId: null,
            nodeId: NodeId.make("node:routed"),
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: sub,
            createdAt: DateTime.makeUnsafe(0),
          };
          const warnings: Array<unknown> = [];
          const said = yield* withCheckpoints(w.routeFile, (checkpoints) =>
            Effect.gen(function* () {
              const service = yield* CheckpointService.CheckpointServiceV2;
              const baseline = yield* Effect.exit(
                service.captureBaseline({ scope, ordinalWithinScope: 0 }),
              );
              const checkpoint = yield* service.capture({
                scope,
                runId: null,
                nodeId: scope.nodeId,
                ordinalWithinScope: 1,
                appRunOrdinal: null,
                capturedAt: scope.createdAt,
              });
              return { baseline: baseline._tag, turn: checkpoint.status, warnings };
            }).pipe(Effect.provide(checkpointServiceOver(checkpoints, warnings))),
          );
          assert.deepStrictEqual(
            said,
            { baseline: "Success", turn: "missing", warnings: [] },
            name,
          );
        }
      }),
  );
});

describe("a routed project's checkpoints read nothing in place", () => {
  it.effect(
    "no clean HEAD nor unchanged copy, every path the turn's, no capture of HEAD alone, no restore",
    () =>
      Effect.gen(function* () {
        const w = world();
        const head = git(w.project, "rev-parse", "HEAD");
        const ref = (n: number) =>
          CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/t/${n}`);
        const said = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.gen(function* () {
            return {
              cleanHead: yield* checkpoints.resolveCleanHead(w.project),
              copied: yield* checkpoints.copyCheckpointRefIfUnchanged({
                cwd: w.project,
                fromCheckpointRef: ref(1),
                toCheckpointRef: ref(2),
              }),
              authored: yield* checkpoints.listAuthoredPaths({
                cwd: w.project,
                fromCheckpointRef: ref(1),
                toCheckpointRef: ref(2),
              }),
              fromHead: yield* Effect.exit(
                checkpoints.captureHeadCheckpoint({ cwd: w.project, checkpointRef: ref(3), head }),
              ),
              restored: yield* Effect.exit(
                checkpoints.restoreCheckpoint({
                  cwd: w.project,
                  checkpointRef: ref(1),
                  fallbackToHead: true,
                }),
              ),
            };
          }),
        );
        assert.deepStrictEqual([said.cleanHead, said.copied, said.authored], [null, false, null]);
        refusal(said.fromHead, /captured from its files, never from its HEAD alone/);
        refusal(said.restored, /restored in the VM, which isn't possible yet/);
      }),
  );
});

describe.runIf(LINUX)("a routed project's rewind is refused before it captures anything", () => {
  it.effect(
    "no snapshot of the folder before the rewind is kept, nor is it said partly restored",
    () =>
      Effect.gen(function* () {
        const w = world();
        const turn = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
        const scope = {
          id: CheckpointScopeId.make("checkpoint-scope:routed-rewind"),
          cwd: w.project,
        };
        const warnings: Array<unknown> = [];
        const rewound = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.gen(function* () {
            yield* checkpoints.captureCheckpoint({ cwd: w.project, checkpointRef: turn });
            const service = checkpointServiceOver(checkpoints, warnings);
            return yield* Effect.exit(
              Effect.flatMap(Effect.service(CheckpointService.CheckpointServiceV2), (service) =>
                service.restore({
                  targets: [
                    { scope, checkpoint: { ordinalWithinScope: 1, ref: turn, status: "ready" } },
                  ],
                  scopes: [scope],
                }),
              ).pipe(Effect.provide(service)),
            );
          }),
        );
        refusal(rewound, /restored in the VM, which isn't possible yet/);
        const gitDir = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
        assert.deepStrictEqual(
          {
            warnings,
            refs: git(w.root, "--git-dir", gitDir, "for-each-ref", "--format=%(refname)"),
          },
          { warnings: [], refs: turn },
        );
      }),
  );
});

describe("a routed baseline's 5 s, the checkpoint service's", () => {
  it.effect(
    "starts once it has its host repository's capture turn, taken after its folder's lock: a sibling worktree's capture spends none of it, and its wait has a bound of its own",
    () =>
      Effect.gen(function* () {
        const w = world();
        const worktree = (name: string) => {
          const folder = NodePath.join(w.projects, ".worktrees", "web", name);
          git(w.project, "worktree", "add", "-q", "-b", name, folder);
          return folder;
        };
        const [one, two, three, four, five] = [
          worktree("one"),
          worktree("two"),
          worktree("three"),
          worktree("four"),
          worktree("five"),
        ];
        // A task folder holding a checkout of the routed repository, `four`: itself no repository.
        const task = NodePath.join(w.root, "task");
        NodeFS.mkdirSync(task);
        const home = NodePath.join(w.root, "home");
        const gitDir = hostRepositoryPath(home, w.project);
        const made = new Set<string>();
        const holds = new Map<string, Duration.Input>();
        let holding = yield* Deferred.make<void>();
        // Asked once its batch's own steps are done (folders, real I/O), before any capture turn: the clock waits for it.
        let fourAsked = yield* Deferred.make<void>();
        // When its capture began, in the turn; captures that never end; how many each folder's began; what was warned.
        let fourCapturing = yield* Deferred.make<number>();
        const forever = new Set<string>();
        const calls = new Map<string, number>();
        const warnings: Array<unknown> = [];
        const service = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              NodeServices.layer,
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({
                forThread: ({ worktreePath }) =>
                  Effect.succeed({
                    folders:
                      worktreePath === task
                        ? [{ name: "four", path: four, isGitRepository: true }]
                        : [],
                    extraRoots: [],
                  }),
                submodules: () => Effect.succeed([]),
              }),
              Layer.mock(CheckpointStore.CheckpointStore)({
                isGitRepository: (cwd) => Effect.succeed(cwd !== task),
                resolveCleanHead: (cwd) =>
                  (cwd === four ? Deferred.succeed(fourAsked, undefined) : Effect.void).pipe(
                    Effect.as(null),
                  ),
                hasCheckpointRef: ({ cwd, checkpointRef }) =>
                  Effect.sync(() => made.has(`${cwd} ${checkpointRef}`)),
                // A routed capture's walk and import, in the turn captureWorkTree takes for them: `one`'s holds it long.
                captureCheckpoint: ({ cwd, checkpointRef }) =>
                  Effect.sync(() => calls.set(cwd, (calls.get(cwd) ?? 0) + 1)).pipe(
                    Effect.andThen(
                      inCaptureTurn(gitDir)(
                        Effect.gen(function* () {
                          if (cwd === one) yield* Deferred.succeed(holding, undefined);
                          if (cwd === four)
                            yield* Deferred.succeed(fourCapturing, yield* Clock.currentTimeMillis);
                          if (forever.has(cwd)) return yield* Effect.never;
                          yield* Effect.sleep(holds.get(cwd) ?? Duration.seconds(1));
                          made.add(`${cwd} ${checkpointRef}`);
                          return null;
                        }),
                      ),
                    ),
                  ),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(
            Logger.layer(
              [
                Logger.make(({ logLevel, message }) => {
                  if (logLevel === "Warn")
                    warnings.push(Array.isArray(message) ? message[0] : message);
                }),
              ],
              { mergeWithExisting: false },
            ),
          ),
        );
        const scopeOf = (cwd: string): OrchestrationV2CheckpointScope => ({
          id: CheckpointScopeId.make(`checkpoint-scope:${NodePath.basename(cwd)}`),
          threadId: ThreadId.make(`thread:${NodePath.basename(cwd)}`),
          runId: null,
          nodeId: NodeId.make(`node:${NodePath.basename(cwd)}`),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd,
          createdAt: DateTime.makeUnsafe(0),
        });
        /** The capture after `cwd`'s thread's turn `ordinal`. */
        const turnOf = (cwd: string, ordinal: number) => ({
          scope: scopeOf(cwd),
          runId: null,
          nodeId: scopeOf(cwd).nodeId,
          ordinalWithinScope: ordinal,
          appRunOrdinal: null,
          capturedAt: scopeOf(cwd).createdAt,
        });
        const queued = yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          /** `one`'s capture after turn `ordinal`, holding the capture turn for `long`, once it holds it. */
          const holder = Effect.fnUntraced(function* (ordinal: number, long: Duration.Input) {
            holds.set(one, long);
            holding = yield* Deferred.make<void>();
            const sibling = yield* checkpoints.capture(turnOf(one, ordinal)).pipe(Effect.forkChild);
            yield* Deferred.await(holding);
            return sibling;
          });
          /** `cwd`'s baseline behind `one`'s capture after turn `ordinal`, which holds the capture turn for `long`. */
          const behind = Effect.fnUntraced(function* (
            ordinal: number,
            long: Duration.Input,
            cwd: string,
          ) {
            const sibling = yield* holder(ordinal, long);
            const from = yield* Clock.currentTimeMillis;
            const baseline = yield* checkpoints
              .captureBaseline({ scope: scopeOf(cwd), ordinalWithinScope: 0 })
              .pipe(Effect.result, Effect.zip(Clock.currentTimeMillis), Effect.forkChild);
            // Past the sibling's capture and a baseline after it: one whose wait had no bound ends too, never hangs.
            yield* TestClock.adjust(Duration.seconds(90));
            const [result, to] = yield* Fiber.join(baseline);
            return {
              result,
              took: to - from,
              sibling: (yield* Fiber.join(sibling)).status,
              made: [...made].some((key) => key.startsWith(`${cwd} `)),
            };
          });
          const waited = yield* behind(1, Duration.seconds(10), two);
          const gaveUp = yield* behind(2, Duration.seconds(60), three);
          // A new thread's first turn in `two` while `two`'s capture after a turn waits too. Each takes `two`'s folder lock,
          // then the capture turn, so neither holds what the other waits for: the turn taken first would deadlock them.
          const sibling = yield* holder(3, Duration.seconds(10));
          const fresh = {
            ...scopeOf(two),
            id: CheckpointScopeId.make("checkpoint-scope:two-fresh"),
          };
          const baseline = yield* checkpoints
            .captureBaseline({ scope: fresh, ordinalWithinScope: 0 })
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
          const capture = yield* checkpoints
            .capture(turnOf(two, 1))
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust(Duration.seconds(90));
          const first = baseline.pollUnsafe();
          const ordered = {
            sibling: sibling.pollUnsafe()?._tag ?? "waiting",
            baseline:
              first === undefined
                ? "waiting"
                : first._tag === "Success"
                  ? first.value._tag
                  : "died",
            capture: capture.pollUnsafe()?._tag ?? "waiting",
          };
          // Two more baselines in `three` give up on a turn a long capture holds; once it's let go, the next is taken: a
          // wait past 30 s says nothing of how fast `three`'s own captures are, so it's no timeout of its own.
          const long = yield* holder(4, Duration.seconds(100));
          for (const _ of [1, 2]) {
            const waiting = yield* checkpoints
              .captureBaseline({ scope: scopeOf(three), ordinalWithinScope: 0 })
              .pipe(Effect.result, Effect.forkChild);
            yield* TestClock.adjust(Duration.seconds(30));
            yield* Fiber.join(waiting);
          }
          yield* TestClock.adjust(Duration.seconds(40));
          yield* Fiber.join(long);
          const next = yield* checkpoints
            .captureBaseline({ scope: scopeOf(three), ordinalWithinScope: 0 })
            .pipe(Effect.result, Effect.forkChild);
          yield* TestClock.adjust(Duration.seconds(5));
          const taken = {
            result: (yield* Fiber.join(next))._tag,
            made: [...made].some((key) => key.startsWith(`${three} `)),
          };
          // A task folder's routed repository, baselined beside its thread's folder while a sibling's capture holds the
          // turn: it gets its own 5 s once it has the turn, as a thread's folder does, so the batch's 5 s doesn't take it.
          const behindIt = yield* holder(5, Duration.seconds(10));
          const repository = yield* checkpoints
            .captureBaseline({
              scope: scopeOf(task),
              ordinalWithinScope: 0,
              thread: { projectId: ProjectId.make("project:web"), worktreePath: task },
            })
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(fourAsked);
          yield* TestClock.adjust(Duration.seconds(90));
          const repositoryBaseline = {
            result: (yield* Fiber.join(repository))._tag,
            sibling: (yield* Fiber.join(behindIt)).status,
            made: [...made].some((key) => key.startsWith(`${four} `)),
          };
          // Its capture never ends: its own 5 s, from the turn, ends it and the turn passes on. The batch logs the
          // failure and carries on, so the thread's turn starts with no baseline of it, rather than failing.
          forever.add(four);
          fourAsked = yield* Deferred.make<void>();
          fourCapturing = yield* Deferred.make<number>();
          warnings.length = 0;
          const ahead = yield* holder(6, Duration.seconds(10));
          const from = yield* Clock.currentTimeMillis;
          const stuck = yield* checkpoints
            .captureBaseline({
              scope: scopeOf(task),
              ordinalWithinScope: 1,
              thread: { projectId: ProjectId.make("project:web"), worktreePath: task },
            })
            .pipe(Effect.result, Effect.zip(Clock.currentTimeMillis), Effect.forkChild);
          yield* Deferred.await(fourAsked);
          yield* TestClock.adjust(Duration.seconds(10));
          const turnAt = yield* Deferred.await(fourCapturing);
          // The next capture of the host repository, queued behind it.
          const following = yield* inCaptureTurn(gitDir)(Clock.currentTimeMillis).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust(Duration.seconds(80));
          const [stuckWith, stuckTo] = yield* Fiber.join(stuck);
          const endless = {
            result: stuckWith._tag,
            turn: turnAt - from,
            ended: stuckTo - from,
            next: (yield* Fiber.join(following)) - from,
            ahead: (yield* Fiber.join(ahead)).status,
            made: [...made].some((key) => key.startsWith(`${four} `) && key.endsWith("/ordinal/1")),
            warnings: warnings.splice(0),
          };
          // Two baselines in `five` whose capture runs past its 5 s in the turn: each is the folder's own timeout, which
          // the service counts, so the third is skipped and never captures.
          holds.set(five, Duration.seconds(10));
          const outcomes: Array<string> = [];
          for (const _ of [1, 2, 3]) {
            const baseline = yield* checkpoints
              .captureBaseline({ scope: scopeOf(five), ordinalWithinScope: 0 })
              .pipe(Effect.result, Effect.forkChild);
            yield* TestClock.adjust(Duration.seconds(5));
            const outcome = yield* Fiber.join(baseline);
            const cause = outcome._tag === "Failure" ? outcome.failure.cause : undefined;
            outcomes.push(
              outcome._tag === "Success"
                ? "Success"
                : Predicate.hasProperty(cause, "_tag")
                  ? String(cause._tag)
                  : "failed",
            );
          }
          const skipped = {
            outcomes,
            captures: calls.get(five) ?? 0,
            warnings: warnings.splice(0),
          };
          return { waited, gaveUp, ordered, taken, repositoryBaseline, endless, skipped };
        }).pipe(
          Effect.provide(service),
          Effect.provideService(HostProcess.Environment, {
            ...process.env,
            HOME: home,
            INVAPP_VM_ROUTE: w.routeFile,
          }),
          Effect.provideService(RouteOwner, ME),
          Effect.provideService(RouteTop, NodePath.dirname(w.routeFile)),
        );
        // Its 5 s started at 10 s, as the sibling's capture let the turn go: made at 11 s, past 5 s from its start.
        assert.deepStrictEqual(
          { ...queued.waited, result: queued.waited.result._tag },
          { result: "Success", took: 11_000, sibling: "ready", made: true },
        );
        assert.deepStrictEqual(queued.ordered, {
          sibling: "Success",
          baseline: "Success",
          capture: "Success",
        });
        // A capture turn it never gets, it waits for at most 30 s, then is refused: said, and never a timeout of its own.
        const gaveUp = queued.gaveUp.result;
        assert.deepStrictEqual(
          { ...queued.gaveUp, result: gaveUp._tag },
          { result: "Failure", took: 30_000, sibling: "ready", made: false },
        );
        assert.deepStrictEqual(queued.taken, { result: "Success", made: true });
        assert.deepStrictEqual(queued.repositoryBaseline, {
          result: "Success",
          sibling: "ready",
          made: true,
        });
        // The turn at 10 s, as the capture ahead let it go; ended at 15 s, well inside the batch's 35 s.
        assert.deepStrictEqual(queued.endless, {
          result: "Success",
          turn: 10_000,
          ended: 15_000,
          next: 15_000,
          ahead: "ready",
          made: false,
          warnings: ["orchestration V2 repository baseline capture failed"],
        });
        assert.deepStrictEqual(queued.skipped, {
          outcomes: ["TimeoutError", "TimeoutError", "Success"],
          captures: 2,
          warnings: [
            "orchestration V2 checkpoint baseline skipped after repeated capture timeouts",
          ],
        });
        const why = gaveUp._tag === "Failure" ? gaveUp.failure.cause : undefined;
        assert.isFalse(
          Cause.isTimeoutError(why),
          "a timeout, which the service counts as the folder's own",
        );
        assert.match(JSON.stringify(why), /"exitCode":78.*capture turn wasn't free within 30 s/);
      }),
  );
});

describe("a thread's batch of repository baselines, none of them routed", () => {
  it.effect("runs out of time at upstream's 5 s, exactly, as before", () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "host-git-batch-")),
      );
      const task = NodePath.join(root, "task");
      const repo = NodePath.join(task, "repo");
      NodeFS.mkdirSync(repo, { recursive: true });
      // Asked once the batch's folders are read (real I/O): only then does the test move the clock.
      const asked = yield* Deferred.make<void>();
      const warnings: Array<unknown> = [];
      const service = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () =>
                Effect.succeed({
                  folders: [{ name: "repo", path: repo, isGitRepository: true }],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: (cwd) => Effect.succeed(cwd !== task),
              resolveCleanHead: () => Deferred.succeed(asked, undefined).pipe(Effect.as(null)),
              hasCheckpointRef: () => Effect.succeed(false),
              // A capture that never ends: the batch's budget alone ends it.
              captureCheckpoint: () => Effect.never,
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
        Layer.provideMerge(
          Logger.layer(
            [
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Warn")
                  warnings.push(Array.isArray(message) ? message[0] : message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:unrouted-task"),
        threadId: ThreadId.make("thread:unrouted-task"),
        runId: null,
        nodeId: NodeId.make("node:unrouted-task"),
        parentScopeId: null,
        providerThreadId: null,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: task,
        createdAt: DateTime.makeUnsafe(0),
      };
      const ended = yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const from = yield* Clock.currentTimeMillis;
        const baseline = yield* checkpoints
          .captureBaseline({
            scope,
            ordinalWithinScope: 0,
            thread: { projectId: ProjectId.make("project:unrouted"), worktreePath: task },
          })
          .pipe(Effect.andThen(Clock.currentTimeMillis), Effect.forkChild);
        yield* Deferred.await(asked);
        yield* TestClock.adjust(Duration.millis(4_999));
        const at4999 = baseline.pollUnsafe() === undefined ? "running" : "ended";
        yield* TestClock.adjust(Duration.millis(1));
        const at5000 = baseline.pollUnsafe();
        return {
          at4999,
          at5000: at5000 === undefined ? "running" : "ended",
          took: at5000?._tag === "Success" ? at5000.value - from : null,
        };
      }).pipe(
        Effect.provide(service),
        // No route file: no folder of this zone is routed.
        Effect.provideService(HostProcess.Environment, { ...process.env, INVAPP_VM_ROUTE: "" }),
      );
      assert.deepStrictEqual(ended, { at4999: "running", at5000: "ended", took: 5_000 });
      assert.include(
        warnings,
        "orchestration V2 repository baselines ran out of time; the rest start without one",
      );
    }),
  );
});

describe("a routed baseline through the real driver", () => {
  // Live: the 5 s is the checkpoint service's own timeout, which a TestClock would never run out.
  it.live(
    "holds its capture turn, which the routed capture takes as its own: it reaches the walk, never waits out its 5 s",
    () =>
      Effect.gen(function* () {
        const w = world();
        const scope: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("checkpoint-scope:routed-baseline"),
          threadId: ThreadId.make("thread:routed-baseline"),
          runId: null,
          nodeId: NodeId.make("node:routed-baseline"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: w.project,
          createdAt: DateTime.makeUnsafe(0),
        };
        const warnings: Array<unknown> = [];
        const result = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.flatMap(Effect.service(CheckpointService.CheckpointServiceV2), (service) =>
            Effect.result(service.captureBaseline({ scope, ordinalWithinScope: 0 })),
          ).pipe(Effect.provide(checkpointServiceOver(checkpoints, warnings))),
        );
        const cause = result._tag === "Failure" ? result.failure.cause : undefined;
        assert.isFalse(Cause.isTimeoutError(cause), "it waited out its 5 s on the turn it held");
        // On Linux the capture is made; elsewhere the walk, in the turn, refuses at once.
        if (LINUX) assert.equal(result._tag, "Success", JSON.stringify(cause));
        else assert.match(JSON.stringify(cause), /read on Linux alone/);
      }),
  );
});

describe("a link the VM makes in a routed project's folders never makes a call there unrouted", () => {
  it.effect(
    "a checkpoint capture or restore, and a git call, through one at a worktree's place or a folder's, are refused",
    () =>
      Effect.gen(function* () {
        for (const at of [".worktrees/web/t1", "web/vendor"]) {
          const w = world();
          // A host repository elsewhere, with a file the driver's own restore would overwrite.
          const elsewhere = NodePath.join(w.root, "elsewhere");
          NodeFS.mkdirSync(elsewhere);
          git(elsewhere, "init", "-q", "-b", "main");
          NodeFS.writeFileSync(NodePath.join(elsewhere, "host.txt"), "host's own\n");
          git(elsewhere, "add", "host.txt");
          git(elsewhere, "commit", "-q", "-m", "host");
          const link = NodePath.join(w.projects, at);
          NodeFS.symlinkSync(elsewhere, link);
          const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
          const said = yield* withCheckpoints(w.routeFile, (checkpoints) =>
            Effect.gen(function* () {
              return {
                captured: yield* Effect.exit(
                  checkpoints.captureCheckpoint({ cwd: link, checkpointRef: ref }),
                ),
                restored: yield* Effect.exit(
                  checkpoints.restoreCheckpoint({
                    cwd: link,
                    checkpointRef: ref,
                    fallbackToHead: true,
                  }),
                ),
              };
            }),
          );
          const routed = yield* hostGit(w.routeFile);
          const ran = yield* Effect.exit(routed.run(link, ["status", "--porcelain"]));
          for (const exit of [said.captured, said.restored, ran]) {
            refusal(exit, /has a link in it, which its VM could have made/);
          }
          assert.equal(
            NodeFS.readFileSync(NodePath.join(elsewhere, "host.txt"), "utf8"),
            "host's own\n",
          );
          assert.equal(
            git(elsewhere, "for-each-ref", "refs/t3"),
            "",
            "a checkpoint was written there",
          );
        }
      }),
  );
});

describe("a path that isn't the kernel's never makes a call in a routed zone unrouted", () => {
  /** A repository of the host's, with a file of its own, and folders a/b for a link the VM makes to lead to. */
  const elsewhereIn = (root: string) => {
    const elsewhere = NodePath.join(root, "elsewhere");
    NodeFS.mkdirSync(NodePath.join(elsewhere, "a", "b"), { recursive: true });
    git(elsewhere, "init", "-q", "-b", "main");
    NodeFS.writeFileSync(NodePath.join(elsewhere, "host.txt"), "host's own\n");
    git(elsewhere, "add", "host.txt");
    git(elsewhere, "commit", "-q", "-m", "host");
    return elsewhere;
  };

  it.effect("a `..` after a link the VM made is refused, wherever its text resolves to", () =>
    Effect.gen(function* () {
      const w = world();
      // The kernel goes up from where the VM's link leads, two folders below the host's repository; the text from the link.
      const elsewhere = elsewhereIn(w.root);
      NodeFS.symlinkSync(NodePath.join(elsewhere, "a", "b"), NodePath.join(w.project, "vendor"));
      const climbing = `${w.project}/vendor/../..`;
      const ref = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1");
      const said = yield* withCheckpoints(w.routeFile, (checkpoints) =>
        Effect.gen(function* () {
          return {
            captured: yield* Effect.exit(
              checkpoints.captureCheckpoint({ cwd: climbing, checkpointRef: ref }),
            ),
            restored: yield* Effect.exit(
              checkpoints.restoreCheckpoint({
                cwd: climbing,
                checkpointRef: ref,
                fallbackToHead: true,
              }),
            ),
          };
        }),
      );
      const routed = yield* hostGit(w.routeFile);
      const ran = yield* Effect.exit(routed.run(climbing, ["status", "--porcelain"]));
      const moved = yield* Effect.exit(
        routed.run(w.projects, ["-C", "web/vendor/../..", "status", "--porcelain"]),
      );
      for (const exit of [said.captured, said.restored, ran, moved]) {
        refusal(exit, /has a \.\. in it/);
      }
      assert.equal(
        NodeFS.readFileSync(NodePath.join(elsewhere, "host.txt"), "utf8"),
        "host's own\n",
      );
      assert.equal(git(elsewhere, "for-each-ref", "refs/t3"), "", "a checkpoint was written there");
    }),
  );

  it.effect.skipIf(!CASE_FOLDS)(
    "a routed project named in another case is the project, and a link the VM made in it is refused",
    () =>
      Effect.gen(function* () {
        const w = world();
        const fsmonitor = w.trap("fsmonitor");
        git(w.project, "config", "core.fsmonitor", fsmonitor.script);
        const elsewhere = elsewhereIn(w.root);
        NodeFS.symlinkSync(NodePath.join(elsewhere, "a", "b"), NodePath.join(w.project, "vendor"));
        const routed = yield* hostGit(w.routeFile);
        const status = yield* routed.run(NodePath.join(w.projects, "WEB"), [
          "status",
          "--porcelain",
        ]);
        assert.equal(status.exitCode, 0, status.stderr);
        assert.isFalse(fsmonitor.ran(), "run as no route's call: the VM's fsmonitor ran");
        refusal(
          yield* Effect.exit(
            routed.run(NodePath.join(w.projects, "WEB", "vendor"), ["status", "--porcelain"]),
          ),
          /has a link in it, which its VM could have made/,
        );
      }),
  );

  it.effect("a link of the host's own whose text goes through one the VM made is refused", () =>
    Effect.gen(function* () {
      const w = world();
      const elsewhere = elsewhereIn(w.root);
      NodeFS.symlinkSync(NodePath.join(elsewhere, "a", "b"), NodePath.join(w.project, "vendor"));
      // The zone's own shortcuts into the project: one naming the VM's link, one going up from where it leads.
      const shortcut = NodePath.join(w.root, "shortcut");
      NodeFS.symlinkSync(NodePath.join(w.project, "vendor"), shortcut);
      const up = NodePath.join(w.root, "up");
      NodeFS.symlinkSync("projects/web/vendor/../..", up);
      const routed = yield* hostGit(w.routeFile);
      for (const cwd of [shortcut, up]) {
        refusal(
          yield* Effect.exit(routed.run(cwd, ["status", "--porcelain"])),
          /has a link in it, which its VM could have made/,
        );
      }
    }),
  );
});

describe("a routed capture never takes a fetch it can't read for none", () => {
  it.effect("the VM's HEAD, fetched, its tree gone: the capture is refused", () =>
    Effect.gen(function* () {
      const w = world();
      const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
      git(w.root, "init", "-q", "--bare", host);
      const hostGit = (...args: ReadonlyArray<string>) => git(w.root, "--git-dir", host, ...args);
      // A fetched HEAD whose commit names a tree the host's repository no longer has.
      const blob = NodeChildProcess.execFileSync(
        "git",
        ["--git-dir", host, "hash-object", "-w", "--stdin"],
        {
          input: "tracked\n",
          encoding: "utf8",
        },
      ).trim();
      const tree = NodeChildProcess.execFileSync("git", ["--git-dir", host, "mktree"], {
        input: `100644 blob ${blob}\ttracked.log\n`,
        encoding: "utf8",
      }).trim();
      hostGit("update-ref", "refs/invz/vm/HEAD", hostGit("commit-tree", tree, "-m", "vm"));
      NodeFS.rmSync(NodePath.join(host, "objects", tree.slice(0, 2), tree.slice(2)));
      const exit = yield* withCheckpoints(w.routeFile, (checkpoints) =>
        Effect.exit(
          checkpoints.captureCheckpoint({
            cwd: w.project,
            checkpointRef: CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1"),
          }),
        ),
      );
      refusal(exit, /the VM's HEAD, as last fetched, can't be read/);
    }),
  );

  it.effect(
    "a listing that said more than its stderr keeps is refused: what it couldn't read is past it",
    () =>
      Effect.gen(function* () {
        const w = world();
        NodeFS.writeFileSync(NodePath.join(w.root, "patterns"), "*.log\n");
        // A .gitignore that's a link in each of 1,100 folders: git declines each, a warning each, past 64 KiB in all.
        for (let n = 0; n < 1_100; n++) {
          const folder = NodePath.join(w.project, `d${String(n).padStart(4, "0")}`);
          NodeFS.mkdirSync(folder);
          NodeFS.symlinkSync(
            NodePath.join(w.root, "patterns"),
            NodePath.join(folder, ".gitignore"),
          );
        }
        const exit = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.exit(
            checkpoints.captureCheckpoint({
              cwd: w.project,
              checkpointRef: CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/t/1"),
            }),
          ),
        );
        refusal(
          exit,
          /git said more on stderr than is kept while it listed what a capture of .* keeps/,
        );
      }),
  );
});

describe("a routed checkpoint's copy needs git 2.36, which syncs what it writes", () => {
  it.effect("git 2.35 refuses the copy, and the ref it would make isn't made", () =>
    Effect.gen(function* () {
      const w = world();
      const host = hostRepositoryPath(NodePath.join(w.root, "home"), w.project);
      git(w.root, "init", "-q", "--bare", host);
      const hostGit = (...args: ReadonlyArray<string>) => git(w.root, "--git-dir", host, ...args);
      const ref = (n: number) => CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/t/${n}`);
      hostGit("update-ref", ref(1), hostGit("commit-tree", hostGit("mktree"), "-m", "checkpoint"));
      const bin = standInGit(w.root, `*" --version "*) echo 'git version 2.35.9'; exit 0`);
      const exit = yield* Effect.acquireUseRelease(
        Effect.sync(() => pathFirst(bin)),
        () =>
          withCheckpoints(w.routeFile, (checkpoints) =>
            Effect.exit(
              checkpoints.copyCheckpointRef({
                cwd: w.project,
                fromCheckpointRef: ref(1),
                toCheckpointRef: ref(2),
              }),
            ),
          ),
        (putBack) => Effect.sync(putBack),
      );
      refusal(exit, /git version 2\.35\.9, can't write a routed checkpoint so it outlives a crash/);
      assert.equal(hostGit("for-each-ref", "--format=%(refname)", "refs/t3"), ref(1));
    }),
  );
});

describe("a routed project's checkpoint read-backs are the driver's own", () => {
  it.effect(
    "each gives what the driver's gives, for the same checkpoints of a project no route names",
    () =>
      Effect.gen(function* () {
        const w = world();
        const cwd = w.other;
        const at = (path: string) => NodePath.join(cwd, path);
        const ref = (name: string) =>
          CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/t/${name}`);
        type ReadBacks = ReturnType<typeof HostCheckpoints.readBacks>;
        /** Each read-back of `ops` on the two checkpoints: a copy of them made as `mine`, then deleted. */
        const readBack = (
          ops: ReadBacks,
          mine: string,
          range: VcsDriver.VcsCheckpointRange | null,
        ) =>
          Effect.gen(function* () {
            const outcome = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
              Effect.map(Effect.result(effect), (result) =>
                result._tag === "Success" ? result.success : `failed: ${result.failure._tag}`,
              );
            const diff = (input: Partial<VcsDriver.VcsDiffCheckpointsInput>) =>
              outcome(
                ops.diffCheckpoints({
                  cwd,
                  fromCheckpointRef: ref("1"),
                  toCheckpointRef: ref("2"),
                  ignoreWhitespace: false,
                  ...input,
                }),
              );
            const copy = (from: string) =>
              outcome(
                ops.copyCheckpointRef({
                  cwd,
                  fromCheckpointRef: ref(from),
                  toCheckpointRef: ref(mine),
                }),
              );
            return {
              numstat: yield* diff({ format: "numstat" }),
              patch: yield* diff({ format: "patch" }),
              spaces: yield* diff({ ignoreWhitespace: true }),
              onePath: yield* diff({ filePaths: ["naïve.txt"] }),
              noPath: yield* diff({ filePaths: [] }),
              excluded: yield* diff({ excludePaths: ["sub"] }),
              ...(range === null
                ? {}
                : {
                    ranged: yield* diff({
                      range,
                      fromCheckpointRef: ref("9"),
                      toCheckpointRef: ref("9"),
                    }),
                  }),
              cut: yield* diff({ maxOutputBytes: 64 }),
              overflowed: yield* diff({ format: "numstat", maxOutputBytes: 8 }),
              unknown: yield* diff({ fromCheckpointRef: ref("9") }),
              has: yield* outcome(ops.hasCheckpointRef({ cwd, checkpointRef: ref("2") })),
              hasNot: yield* outcome(ops.hasCheckpointRef({ cwd, checkpointRef: ref("9") })),
              copied: yield* copy("2"),
              kept: yield* copy("1"),
              copiedIs2: git(cwd, "rev-parse", ref(mine)) === git(cwd, "rev-parse", ref("2")),
              fromNone: yield* copy("9"),
              deleted: yield* outcome(
                Effect.andThen(
                  ops.deleteCheckpointRefs({ cwd, checkpointRefs: [ref(mine)] }),
                  ops.hasCheckpointRef({ cwd, checkpointRef: ref(mine) }),
                ),
              ),
            };
          });
        const said = yield* withCheckpoints(w.routeFile, (checkpoints) =>
          Effect.gen(function* () {
            NodeFS.mkdirSync(at("sub"));
            NodeFS.writeFileSync(at("sub/inner.txt"), "inner\n");
            NodeFS.writeFileSync(at("spaced.txt"), "a b\n");
            NodeFS.writeFileSync(at("naïve.txt"), "one\n");
            yield* checkpoints.captureCheckpoint({ cwd, checkpointRef: ref("1") });
            NodeFS.writeFileSync(at("file.txt"), "changed\n");
            NodeFS.writeFileSync(at("sub/inner.txt"), "inner, changed\n");
            NodeFS.writeFileSync(at("spaced.txt"), "a  b\n");
            NodeFS.writeFileSync(at("naïve.txt"), "two\n");
            NodeFS.writeFileSync(at("new.txt"), "new\n");
            const range = yield* checkpoints.captureCheckpoint({
              cwd,
              checkpointRef: ref("2"),
              previousCheckpointRef: ref("1"),
            });
            return {
              driver: yield* readBack(checkpoints, "driver", range),
              host: yield* readBack(
                HostCheckpoints.readBacks(NodePath.join(cwd, ".git")),
                "host",
                range,
              ),
            };
          }),
        );
        assert.deepStrictEqual(said.host, said.driver);
        // Each case read something: a diff where one was asked, and the refs' answers.
        assert.match(String(said.driver.numstat), /naïve\.txt/);
        assert.match(String(said.driver.cut), /^diff --git /);
        assert.deepStrictEqual(
          [said.driver.overflowed, said.driver.unknown, said.driver.has, said.driver.hasNot],
          ["failed: VcsProcessOutputLimitError", "failed: VcsProcessExitError", true, false],
        );
        assert.deepStrictEqual(
          [
            said.driver.copied,
            said.driver.kept,
            said.driver.copiedIs2,
            said.driver.fromNone,
            said.driver.deleted,
          ],
          [true, true, true, false, false],
        );
      }),
  );
});

describe("a call's index and objects are read as git reads them, or refused", () => {
  it.effect(
    "a relative path, an alternate quoted with escapes, a NUL or wide characters, or unclosed, is read as git does",
    () =>
      Effect.gen(function* () {
        const w = world();
        const routed = yield* hostGit(w.routeFile);
        // A folder below another project's top: git takes a relative path from that top, not from here.
        const sub = NodePath.join(w.other, "sub");
        NodeFS.mkdirSync(sub);
        const vmObjects = NodePath.join(w.project, ".git", "objects");
        const octal = `"\\057${vmObjects.slice(1)}"`;
        // git's path ends at the NUL: the VM's project, whatever follows.
        const nul = `"${w.project}\\000/../other"`;
        // A character outside the BMP, read as its UTF-8 bytes, names the link to the VM's project.
        NodeFS.symlinkSync(w.project, NodePath.join(w.other, "\u{1F600}"));
        const wide = `"${NodePath.join(w.other, "\u{1F600}", ".git", "objects")}"`;
        const cases = [
          [
            "GIT_INDEX_FILE",
            "../web/.git/vm-index",
            ["read-tree", "--empty"],
            /names \.\.\/web\/\.git\/vm-index, a relative path/,
          ],
          ["GIT_OBJECT_DIRECTORY", "../web/.git/objects", ["write-tree"], /a relative path/],
          [
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "../web/.git/objects",
            ["write-tree"],
            /a relative path/,
          ],
          [
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            octal,
            ["write-tree"],
            /in .*projects\/web's folders, which its VM writes/,
          ],
          [
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            `"${vmObjects}`,
            ["write-tree"],
            /git reads what this check can't tell/,
          ],
          [
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            nul,
            ["write-tree"],
            /git reads what this check can't tell/,
          ],
          [
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            wide,
            ["write-tree"],
            /in .*projects\/web's folders, which its VM writes/,
          ],
        ] as const;
        for (const [name, value, args, why] of cases) {
          refusal(yield* Effect.exit(routed.run(sub, args, { env: { [name]: value } })), why);
        }
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(w.project, ".git", "vm-index")),
          "an index was written in the VM's .git",
        );
      }),
  );
});

describe("a call's index and objects are never in a routed project's folders", () => {
  it.effect("an index, objects or alternates named there refuse it, from any folder", () =>
    Effect.gen(function* () {
      const w = world();
      const routed = yield* hostGit(w.routeFile);
      const vmGit = NodePath.join(w.project, ".git");
      const vmCommit = git(w.project, "rev-parse", "HEAD");
      const cases = [
        ["GIT_INDEX_FILE", NodePath.join(vmGit, "vm-index"), ["read-tree", "--empty"]],
        ["GIT_OBJECT_DIRECTORY", NodePath.join(vmGit, "objects"), ["write-tree"]],
        [
          "GIT_ALTERNATE_OBJECT_DIRECTORIES",
          `"${NodePath.join(vmGit, "objects")}"`,
          ["cat-file", "-e", vmCommit],
        ],
      ] as const;
      for (const [name, value, args] of cases) {
        // From another project's folder, which no route names: only where git writes or reads is the VM's.
        refusal(
          yield* Effect.exit(routed.run(w.other, args, { env: { [name]: value } })),
          new RegExp(`${name} names .*, in .*/projects/web's folders, which its VM writes`),
        );
      }
      assert.isFalse(
        NodeFS.existsSync(NodePath.join(vmGit, "vm-index")),
        "an index was written there",
      );
    }),
  );
});
