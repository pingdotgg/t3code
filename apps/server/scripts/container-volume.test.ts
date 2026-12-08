import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeSqlite from "node:sqlite";

import { toSafeThreadAttachmentSegment } from "../src/attachmentStore.ts";
import { migrationManifest, runMigrations } from "../src/persistence/Migrations.ts";
import {
  type ContainerPathMapRule,
  ContainerMigrationSharedHomeError,
} from "./containerMigrationPaths.ts";
import {
  ContainerVolumeCaseCollisionError,
  ContainerVolumeDockerError,
  ContainerVolumeMissingError,
  ContainerVolumeReportExistsError,
  ContainerVolumeSnapshotFailedError,
  ContainerVolumeStagingNotEmptyError,
  ContainerVolumeVerifyFailedError,
  ContainerVolumeWorktreesBlockedError,
  type DockerRunner,
  containerVolumeCommand,
  copyContainerWorktrees,
  snapshotContainerVolume,
  verifyContainerVolume,
} from "./container-volume.ts";
import { type ListingEntry, hashFile, walkMacEntries } from "./containerVolumeListing.ts";
import { collectBytes } from "./containerMigrationShared.ts";

const LATEST = Math.max(...migrationManifest.map(([id]) => id));
const VOLUME = "dev-t3-test";
const VOLUME_MOUNT = "/mnt/t3-state";
const IMAGE = "busybox:1.37";
const STAGED_WORKTREE = `${VOLUME_MOUNT}/worktrees/repo/feat-a`;
const GITDIR_POINTER = "gitdir: /workspaces/repo/.git/worktrees/feat-a\n";

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

interface FakeDocker {
  readonly docker: DockerRunner;
  readonly calls: Array<ReadonlyArray<string>>;
  readonly runCount: () => number;
}

const makeFakeDocker = Effect.fn("makeFakeDocker")(function* (
  volumes: Map<string, string>,
  tamper?: (runIndex: number, stdout: string) => string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const calls: Array<ReadonlyArray<string>> = [];
  let runs = 0;
  const docker: DockerRunner = (args) => {
    calls.push(args);
    if (args[0] === "volume" && args[1] === "inspect") {
      const known = volumes.has(args[2] ?? "");
      return Effect.succeed({
        exitCode: known ? 0 : 1,
        stdout: "",
        stderr: known ? "" : "No such volume",
      });
    }
    return Effect.scoped(
      Effect.gen(function* () {
        assert.equal(args[0], "run");
        for (const flag of ["--rm", "--read-only"]) assert.include(args, flag);
        const joined = args.join(" ");
        assert.include(joined, "--pull never");
        assert.include(joined, "--network none");
        const mounts = args.flatMap((value, index) => (args[index - 1] === "-v" ? [value] : []));
        const volumeMount = mounts.find((mount) => mount.endsWith(":/v:ro"));
        assert.isDefined(volumeMount);
        const name = (volumeMount as string).slice(0, -":/v:ro".length);
        for (const mount of mounts) {
          if (mount.startsWith(`${name}:`)) assert.isTrue(mount.endsWith(":ro"), mount);
        }
        const outMount = mounts.find((mount) => mount.endsWith(":/out"));
        const fixtureDir = volumes.get(name) as string;
        const scriptIndex = args.indexOf("-c") + 1;
        assert.deepStrictEqual(
          args.slice(scriptIndex + 2),
          outMount === undefined ? ["/v"] : ["/v", "/out"],
        );
        const runIndex = runs;
        runs += 1;
        const handle = yield* spawner.spawn(
          ChildProcess.make("sh", [
            "-c",
            args[scriptIndex] as string,
            "sh",
            fixtureDir,
            ...(outMount === undefined ? [] : [outMount.slice(0, -":/out".length)]),
          ]),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        const text = stdout.toString();
        return {
          exitCode: Number(exitCode),
          stdout: tamper === undefined ? text : tamper(runIndex, text),
          stderr: stderr.toString(),
        };
      }),
    ).pipe(Effect.mapError((cause) => new ContainerVolumeDockerError({ detail: String(cause) })));
  };
  return { docker, calls, runCount: () => runs } satisfies FakeDocker;
});

const makeEnv = Effect.fn("makeEnv")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "container-volume-test-" });
  const sharedHome = path.join(tmp, "shared-home");
  const volumeDir = path.join(tmp, "volumes", VOLUME);
  const macRepo = path.join(tmp, "mac", "repo");
  const macOther = path.join(tmp, "mac", "other");
  const macWorktrees = path.join(tmp, "mac-worktrees");
  const rules: ReadonlyArray<ContainerPathMapRule> = [
    { from: "/workspaces/repo", to: macRepo },
    { from: "/workspaces/other", to: macOther },
    { from: `${VOLUME_MOUNT}/worktrees`, to: macWorktrees },
  ];
  yield* fs.makeDirectory(sharedHome, { recursive: true });
  yield* fs.makeDirectory(volumeDir, { recursive: true });
  const writeMap = Effect.fn("writeMap")(function* (
    name: string,
    mapRules: ReadonlyArray<ContainerPathMapRule>,
  ) {
    const file = path.join(tmp, name);
    yield* fs.writeFileString(file, JSON.stringify({ rules: mapRules }));
    return file;
  });
  return {
    tmp,
    sharedHome,
    volumeDir,
    macRepo,
    macOther,
    macWorktrees,
    rules,
    staging: path.join(tmp, "staging"),
    map: yield* writeMap("path-map.json", rules),
    writeMap,
    volumes: new Map([[VOLUME, volumeDir]]),
  };
});
type Env = Effect.Success<ReturnType<typeof makeEnv>>;

const snapshotOptions = (env: Env, fake: FakeDocker) => ({
  sharedHome: env.sharedHome,
  docker: fake.docker,
  retryDelay: 0,
});

const snapshot = (env: Env, fake: FakeDocker, overrides: { readonly attempts?: number } = {}) =>
  snapshotContainerVolume(
    {
      volume: VOLUME,
      to: env.staging,
      image: IMAGE,
      volumeMount: VOLUME_MOUNT,
      attempts: overrides.attempts ?? 3,
    },
    snapshotOptions(env, fake),
  );

const copyWorktrees = (env: Env, fake: FakeDocker, apply: boolean, map = env.map) =>
  copyContainerWorktrees({ staging: env.staging, map, apply }, snapshotOptions(env, fake));

const verify = (
  env: Env,
  fake: FakeDocker,
  input: {
    readonly db?: string;
    readonly macAttachments?: string;
    readonly report?: string;
    readonly map?: string | null;
    readonly acceptOrphans?: boolean;
  } = {},
) =>
  verifyContainerVolume(
    {
      staging: env.staging,
      map: input.map === null ? undefined : (input.map ?? env.map),
      ...(input.db === undefined ? {} : { db: input.db }),
      ...(input.macAttachments === undefined ? {} : { macAttachments: input.macAttachments }),
      ...(input.report === undefined ? {} : { report: input.report }),
      ...(input.acceptOrphans === undefined ? {} : { acceptOrphans: input.acceptOrphans }),
    },
    snapshotOptions(env, fake),
  );

const captureConsole = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const result = yield* effect.pipe(
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          lines.push(args.join(" "));
        },
      }),
    );
    const output = lines.join("\n");
    return { result, output, lastLine: output.split("\n").at(-1) ?? "" };
  });

interface FixtureThread {
  readonly id: string;
  readonly project: "repo" | "other";
  readonly payload?: Record<string, unknown>;
  readonly deleted?: boolean;
  readonly messages: number;
}

const SOURCE_THREADS: ReadonlyArray<FixtureThread> = [
  {
    id: "thread-live",
    project: "repo",
    payload: { worktreePath: STAGED_WORKTREE },
    messages: 2,
  },
  {
    id: "thread-fork",
    project: "repo",
    payload: { lineage: { rootThreadId: "thread-live", parentThreadId: "thread-live" } },
    messages: 1,
  },
  { id: "thread-archived", project: "repo", payload: { archivedAt: "2026-08-01" }, messages: 1 },
  {
    id: "thread-deleted",
    project: "repo",
    payload: { deletedAt: "2026-08-02" },
    deleted: true,
    messages: 1,
  },
];
const WAL_THREAD: FixtureThread = { id: "thread-wal", project: "other", messages: 1 };

const insertThread = (
  db: NodeSqlite.DatabaseSync,
  thread: {
    readonly id: string;
    readonly projectId: string;
    readonly payload?: Record<string, unknown> | undefined;
    readonly deleted?: boolean | undefined;
    readonly messages: number;
  },
) => {
  db.prepare(
    `INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
        updated_at, deleted_at, payload_json, provider_instance_id)
      VALUES (?, ?, ?, 'codex', 'full-access', 'default', '2026-08-01', '2026-08-01', ?, ?, NULL)`,
  ).run(
    thread.id,
    thread.projectId,
    thread.id,
    thread.deleted === true ? "2026-08-02" : null,
    JSON.stringify(thread.payload ?? {}),
  );
  for (let index = 1; index <= thread.messages; index += 1) {
    insertMessage(db, thread.id, `${thread.id}-m${index}`);
  }
};

const insertMessage = (db: NodeSqlite.DatabaseSync, threadId: string, messageId: string) => {
  db.prepare(
    `INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (?, ?, NULL, NULL, 'user', 0, '2026-08-01', '2026-08-01', '{}')`,
  ).run(messageId, threadId);
};

const insertProject = (db: NodeSqlite.DatabaseSync, id: string, root: string) => {
  db.prepare(
    `INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, '[]', '2026-08-01', '2026-08-01', NULL)`,
  ).run(id, id, root);
};

const withHandle = <A>(file: string, use: (db: NodeSqlite.DatabaseSync) => A): A => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    return use(db);
  } finally {
    db.close();
  }
};

const buildSourceDatabase = Effect.fn("buildSourceDatabase")(function* (volumeDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(volumeDir, "userdata", "statev2.sqlite");
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* withDatabase(file, runMigrations());
  withHandle(file, (db) => {
    insertProject(db, "project-repo", "/workspaces/repo");
    insertProject(db, "project-other", "/workspaces/other");
    for (const thread of SOURCE_THREADS) {
      insertThread(db, { ...thread, projectId: `project-${thread.project}` });
    }
  });
  // This handle stays open so the last thread lives only in the -wal, like a running server's.
  const live = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(file);
      db.exec("PRAGMA journal_mode=WAL");
      return db;
    }),
    (db) => Effect.sync(() => db.close()),
  );
  insertThread(live, { ...WAL_THREAD, projectId: `project-${WAL_THREAD.project}` });
  const wal = yield* fs.stat(`${file}-wal`);
  assert.isAbove(Number(wal.size), 0);
  return file;
});

const WORKTREE_FILES = {
  git: GITDIR_POINTER,
  script: "#!/bin/sh\necho hi\n",
  file: "content of sub/file\n",
};

const buildWorktree = Effect.fn("buildWorktree")(function* (
  volumeDir: string,
  repo = "repo",
  dir = "feat-a",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(volumeDir, "worktrees", repo, dir);
  yield* fs.makeDirectory(path.join(root, "sub"), { recursive: true });
  yield* fs.writeFileString(path.join(root, ".git"), WORKTREE_FILES.git);
  yield* fs.writeFileString(path.join(root, "run.sh"), WORKTREE_FILES.script);
  yield* fs.chmod(path.join(root, "run.sh"), 0o755);
  yield* fs.writeFileString(path.join(root, "empty"), "");
  yield* fs.writeFileString(path.join(root, "sub", "file"), WORKTREE_FILES.file);
  yield* fs.symlink("sub/file", path.join(root, "link"));
  return root;
});

const ATTACHMENT_NAME = `${toSafeThreadAttachmentSegment("thread-live")}-00000000-0000-4000-8000-000000000001.png`;
const ATTACHMENT_BYTES = "png-bytes";

const writeFiles = Effect.fn("writeFiles")(function* (
  root: string,
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, content);
  }
});

const buildMacAttachments = Effect.fn("buildMacAttachments")(function* (
  env: Env,
  content = ATTACHMENT_BYTES,
) {
  const path = yield* Path.Path;
  const dir = path.join(env.tmp, "mac-attachments");
  yield* writeFiles(dir, { [ATTACHMENT_NAME]: content });
  return dir;
});

const buildFullVolume = Effect.fn("buildFullVolume")(function* (volumeDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* buildSourceDatabase(volumeDir);
  yield* fs.makeDirectory(path.join(volumeDir, "userdata", "attachments"), { recursive: true });
  yield* fs.writeFileString(
    path.join(volumeDir, "userdata", "attachments", ATTACHMENT_NAME),
    ATTACHMENT_BYTES,
  );
  yield* fs.writeFileString(
    path.join(volumeDir, "userdata", "server-runtime.json"),
    JSON.stringify({ version: 1, pid: 1, serverVersion: "0.0.99" }),
  );
  yield* buildWorktree(volumeDir);
});

const fingerprint = Effect.fn("fingerprint")(function* (dir: string) {
  const path = yield* Path.Path;
  const entries = yield* walkMacEntries(dir, "");
  const described: Array<string> = [];
  for (const entry of entries) {
    const digest = entry.type === "File" ? yield* hashFile(path.join(dir, entry.path)) : "-";
    described.push(
      `${entry.path}|${entry.type}|${entry.perm}|${entry.sizeBytes}|${entry.mtimeSec}|${entry.linkTarget}|${digest}`,
    );
  }
  return described;
});

interface MacVariant {
  readonly omit?: string;
  readonly projectOf?: Readonly<Record<string, "repo" | "other" | "elsewhere">>;
  readonly unrewrittenWorktree?: boolean;
  readonly dropMessageOf?: string;
  readonly softDelete?: string;
}

// Like a finished import: the expected threads, rewritten, plus the notice the writer adds.
const buildMacDatabase = Effect.fn("buildMacDatabase")(function* (
  env: Env,
  variant: MacVariant = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "container-volume-mac-" });
  const file = path.join(dir, "statev2.sqlite");
  yield* withDatabase(file, runMigrations());
  withHandle(file, (db) => {
    insertProject(db, "mac-repo", env.macRepo);
    insertProject(db, "mac-other", env.macOther);
    insertProject(db, "mac-elsewhere", path.join(env.tmp, "elsewhere"));
    for (const thread of [...SOURCE_THREADS, WAL_THREAD]) {
      if (thread.deleted === true || thread.id === variant.omit) continue;
      const payload =
        thread.id === "thread-live"
          ? {
              worktreePath:
                variant.unrewrittenWorktree === true
                  ? STAGED_WORKTREE
                  : path.join(env.macWorktrees, "repo", "feat-a"),
            }
          : thread.payload;
      const project = variant.projectOf?.[thread.id] ?? thread.project;
      insertThread(db, {
        id: thread.id,
        projectId: `mac-${project}`,
        payload,
        deleted: variant.softDelete === thread.id,
        messages: thread.id === variant.dropMessageOf ? thread.messages - 1 : thread.messages,
      });
    }
    insertMessage(db, "thread-fork", "thread-fork-m-extra");
    db.prepare(
      `INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-notice', 'thread-live', 1, 'codex', 'completed', '2026-08-01', '{}')`,
    ).run();
    db.prepare(
      `INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('item-notice', 'thread-live', 'run-notice', 1, 'notice', 'completed', '2026-08-09', '{}')`,
    ).run();
  });
  return file;
});

const checkedFiles = (...files: ReadonlyArray<string>) =>
  Effect.forEach(files, (file) => hashFile(file));

// The commands build their own docker runner, so the stand-in `docker` has to be found on PATH.
const prependPath = (bin: string, volumesDir: string) => {
  const saved = { path: process.env.PATH, volumes: process.env.FAKE_VOLUMES };
  process.env.PATH = `${bin}:${saved.path ?? ""}`;
  process.env.FAKE_VOLUMES = volumesDir;
  return () => {
    process.env.PATH = saved.path;
    if (saved.volumes === undefined) delete process.env.FAKE_VOLUMES;
    else process.env.FAKE_VOLUMES = saved.volumes;
  };
};

const installDockerOnPath = Effect.fn("installDockerOnPath")(function* (env: Env) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = path.join(env.tmp, "bin");
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(
    path.join(bin, "docker"),
    [
      "#!/bin/sh",
      'if [ "$1" = volume ]; then [ -d "$FAKE_VOLUMES/$3" ]; exit $?; fi',
      "shift",
      "vol=; out=",
      "while [ $# -gt 0 ]; do",
      '  case "$1" in',
      '    -v) case "$2" in *:/v:ro) vol=${2%:/v:ro};; *:/out) out=${2%:/out};; esac; shift 2;;',
      "    --rm|--read-only) shift;;",
      "    --pull|--network) shift 2;;",
      "    *) break;;",
      "  esac",
      "done",
      'exec sh -c "$4" sh "$FAKE_VOLUMES/$vol" ${out:+"$out"}',
      "",
    ].join("\n"),
  );
  yield* fs.chmod(path.join(bin, "docker"), 0o755);
  yield* Effect.acquireRelease(
    Effect.sync(() => prependPath(bin, path.dirname(env.volumeDir))),
    (restore) => Effect.sync(restore),
  );
});

const run = (args: ReadonlyArray<string>) =>
  Command.runWith(containerVolumeCommand, { version: "0.0.0", renderErrors: false })(args);

const GONE_WORKTREE = "/workspaces/container-volume-test-gone/feat-gone";

// A record a container made in the bind-mounted repo: its worktree path only existed in there.
const buildMacRepoWithContainerRecord = Effect.fn("buildMacRepoWithContainerRecord")(function* (
  env: Env,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.makeDirectory(env.macRepo, { recursive: true });
  const git = (...args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "git",
            [
              "-c",
              "user.name=t",
              "-c",
              "user.email=t@example.com",
              "-c",
              "commit.gpgsign=false",
              ...args,
            ],
            { cwd: env.macRepo },
          ),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [collectBytes(handle.stdout), handle.exitCode],
          { concurrency: "unbounded" },
        );
        assert.equal(Number(exitCode), 0, `git ${args.join(" ")}`);
        return stdout.toString();
      }),
    );
  yield* git("init", "-q", "-b", "main");
  yield* git("commit", "-q", "--allow-empty", "-m", "init");
  const made = path.join(env.tmp, "feat-gone");
  yield* git("worktree", "add", "-q", "-b", "feat-gone", made);
  const records = path.join(env.macRepo, ".git", "worktrees");
  yield* fs.writeFileString(path.join(records, "feat-gone", "gitdir"), `${GONE_WORKTREE}/.git\n`);
  yield* fs.remove(made, { recursive: true });
  assert.include(yield* git("worktree", "list", "--porcelain"), `worktree ${GONE_WORKTREE}\nHEAD`);
  return { git, records };
});

const blockedLine = (env: Env) =>
  `unlocked prunable worktree record feat-gone in ${env.macRepo}; lock it per the switchover runbook before migrating`;

// The suite's temp disk keeps letter case apart. A disk that ignores it is played by a stat that
// falls back to a sibling whose name differs only in case, which is all the disk probe asks.
const onDiskIgnoringCase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stat: FileSystem.FileSystem["stat"] = (file) =>
      fs.stat(file).pipe(
        Effect.catch((error) =>
          fs.readDirectory(path.dirname(file)).pipe(
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.flatMap((names) => {
              const folded = path.basename(file).toLowerCase();
              const match = names.find((name) => name.toLowerCase() === folded);
              return match === undefined
                ? Effect.fail(error)
                : fs.stat(path.join(path.dirname(file), match));
            }),
          ),
        ),
      );
    return yield* effect.pipe(Effect.provideService(FileSystem.FileSystem, { ...fs, stat }));
  });

const CASE_TWINS = { "README.md": "upper\n", "readme.md": "lower\n" };

const TestLayer = Layer.merge(NodeServices.layer, NodeCrypto.layerDigest);

// A real sleep and real child processes run here, so these cannot sit under the test clock.
const liveTest = <A, E>(
  name: string,
  effect: () => Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof TestLayer>>,
) => it.live(name, () => effect().pipe(Effect.provide(TestLayer)));

{
  liveTest("snapshot stages everything and leaves the volume alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      const before = yield* fingerprint(env.volumeDir);

      const { result: manifest, lastLine } = yield* captureConsole(snapshot(env, fake));

      assert.equal(lastLine, `VOLUME ${VOLUME} SNAPSHOTTED db=yes worktrees=1 attachments=1`);
      const stagedDatabase = path.join(env.staging, "userdata", "statev2.sqlite");
      assert.isFalse(yield* fs.exists(`${stagedDatabase}-wal`));
      assert.isFalse(yield* fs.exists(`${stagedDatabase}-shm`));
      const staged = new NodeSqlite.DatabaseSync(stagedDatabase, { readOnly: true });
      try {
        assert.deepStrictEqual(
          staged
            .prepare("PRAGMA integrity_check")
            .all()
            .map((row) => Object.values(row)),
          [["ok"]],
        );
        const threads = staged
          .prepare("SELECT thread_id FROM orchestration_v2_projection_threads")
          .all()
          .map((row) => String(row.thread_id));
        assert.include(threads, "thread-wal");
      } finally {
        staged.close();
      }

      for (const raw of manifest.database?.raw ?? []) {
        assert.equal(raw.sha256, yield* hashFile(path.join(env.volumeDir, "userdata", raw.name)));
      }
      assert.deepStrictEqual(
        (manifest.database?.raw ?? []).map((raw) => raw.name).includes("statev2.sqlite-wal"),
        true,
      );

      const stagedWorktree = path.join(env.staging, "worktrees", "repo", "feat-a");
      assert.equal((yield* fs.stat(path.join(stagedWorktree, "run.sh"))).mode & 0o777, 0o755);
      assert.equal(yield* fs.readLink(path.join(stagedWorktree, "link")), "sub/file");
      assert.equal(yield* fs.readFileString(path.join(stagedWorktree, ".git")), GITDIR_POINTER);

      assert.equal(manifest.source.t3Version, "0.0.99");
      assert.equal(manifest.source.migrationLevel?.id, LATEST);
      assert.equal(manifest.attachments.length, 1);
      assert.equal(manifest.worktrees[0]?.containerPath, STAGED_WORKTREE);
      assert.isFalse(
        (yield* fs.readDirectory(env.staging)).some((name) => name.startsWith(".attempt-")),
      );
      assert.deepStrictEqual(yield* fingerprint(env.volumeDir), before);
    }),
  );

  liveTest("retries when the volume changes mid-copy and fails clean when it cannot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      const tampered = yield* makeFakeDocker(env.volumes, (runIndex, stdout) =>
        runIndex === 0 ? stdout.replace(/^(E\tA\t[^\t]*\t[^\t]*\t)(\d+)/m, "$1999999") : stdout,
      );
      const manifest = yield* snapshot(env, tampered);
      assert.equal(manifest.attempts, 2);
      assert.equal(tampered.runCount(), 2);

      const broken = yield* makeEnv();
      yield* fs.makeDirectory(path.join(broken.volumeDir, "userdata"), { recursive: true });
      yield* fs.writeFileString(
        path.join(broken.volumeDir, "userdata", "statev2.sqlite"),
        "not a database".repeat(400),
      );
      const fake = yield* makeFakeDocker(broken.volumes);
      const error = yield* Effect.flip(snapshot(broken, fake));
      assert.instanceOf(error, ContainerVolumeSnapshotFailedError);
      assert.equal((error as ContainerVolumeSnapshotFailedError).attempts, 3);
      assert.equal((error as ContainerVolumeSnapshotFailedError).reasons.length, 3);
      assert.equal(fake.runCount(), 3);
      const left = yield* fs.readDirectory(broken.staging);
      assert.isFalse(left.includes("manifest.json"));
      assert.isFalse(left.some((name) => name.startsWith(".attempt-")));
    }),
  );

  liveTest("snapshot stops at once on case twins when the staging disk ignores case", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = yield* makeEnv();
      const worktree = yield* buildWorktree(env.volumeDir);
      yield* writeFiles(worktree, CASE_TWINS);
      const fake = yield* makeFakeDocker(env.volumes);

      const error = yield* Effect.flip(onDiskIgnoringCase(snapshot(env, fake)));
      assert.instanceOf(error, ContainerVolumeCaseCollisionError);
      assert.deepStrictEqual((error as ContainerVolumeCaseCollisionError).pairs, [
        "worktrees/repo/feat-a/README.md <-> worktrees/repo/feat-a/readme.md",
      ]);
      assert.equal(fake.runCount(), 1);
      assert.deepStrictEqual(yield* fs.readDirectory(env.staging), []);

      const manifest = yield* snapshot(env, fake);
      assert.equal(manifest.attempts, 1);
    }),
  );

  liveTest("refuses before any docker run, and never runs against a missing volume", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      const fake = yield* makeFakeDocker(env.volumes);
      const options = snapshotOptions(env, fake);
      const input = (to: string, volume = VOLUME) => ({
        volume,
        to,
        image: IMAGE,
        volumeMount: VOLUME_MOUNT,
        attempts: 3,
      });

      const direct = yield* Effect.flip(
        snapshotContainerVolume(input(path.join(env.sharedHome, "staging")), options),
      );
      assert.instanceOf(direct, ContainerMigrationSharedHomeError);
      assert.equal((direct as ContainerMigrationSharedHomeError).role, "staging");

      const link = path.join(env.tmp, "link-to-home");
      yield* fs.symlink(env.sharedHome, link);
      const viaLink = yield* Effect.flip(
        snapshotContainerVolume(input(path.join(link, "staging")), options),
      );
      assert.instanceOf(viaLink, ContainerMigrationSharedHomeError);
      assert.equal((viaLink as ContainerMigrationSharedHomeError).role, "staging");

      const occupied = path.join(env.tmp, "occupied");
      yield* fs.makeDirectory(occupied);
      yield* fs.writeFileString(path.join(occupied, "keep.txt"), "x");
      assert.instanceOf(
        yield* Effect.flip(snapshotContainerVolume(input(occupied), options)),
        ContainerVolumeStagingNotEmptyError,
      );
      assert.equal(fake.calls.length, 0);

      const ghost = yield* Effect.flip(
        snapshotContainerVolume(
          input(path.join(env.tmp, "ghost-staging"), "dev-t3-ghost"),
          options,
        ),
      );
      assert.instanceOf(ghost, ContainerVolumeMissingError);
      assert.equal(fake.runCount(), 0);
      assert.isFalse(yield* fs.exists(path.join(env.tmp, "ghost-staging")));
    }),
  );

  liveTest("an empty volume needs no flags and verifies as nothing to migrate", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv();
      const fake = yield* makeFakeDocker(env.volumes);
      const snapped = yield* captureConsole(snapshot(env, fake));
      assert.equal(snapped.lastLine, `VOLUME ${VOLUME} NOTHING-TO-MIGRATE`);
      const verified = yield* captureConsole(verify(env, fake, { map: null }));
      assert.equal(verified.result.state, "NOTHING-TO-MIGRATE");
      assert.isTrue(
        verified.lastLine.startsWith(`VOLUME ${VOLUME} NOTHING-TO-MIGRATE threads=0/0`),
        verified.lastLine,
      );
    }),
  );

  liveTest("a volume holding only the V1 database is recorded and blocks verify", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* fs.makeDirectory(path.join(env.volumeDir, "userdata"), { recursive: true });
      yield* fs.writeFileString(path.join(env.volumeDir, "userdata", "state.sqlite"), "v1");
      const fake = yield* makeFakeDocker(env.volumes);
      const manifest = yield* snapshot(env, fake);
      assert.deepStrictEqual(manifest.otherDatabases, ["userdata/state.sqlite"]);
      assert.equal(manifest.state, "snapshotted");
      assert.equal((yield* verify(env, fake, { map: null })).state, "BLOCKED");
    }),
  );

  liveTest("a stray file under worktrees blocks verify", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* fs.makeDirectory(path.join(env.volumeDir, "worktrees", "repo"), { recursive: true });
      yield* fs.writeFileString(path.join(env.volumeDir, "worktrees", "repo", "notes.txt"), "x");
      const fake = yield* makeFakeDocker(env.volumes);
      const manifest = yield* snapshot(env, fake);
      assert.deepStrictEqual(manifest.strayWorktreeEntries, ["worktrees/repo/notes.txt"]);
      assert.equal((yield* verify(env, fake)).state, "BLOCKED");
    }),
  );

  liveTest("a worktree-only volume is checked without a database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      const root = path.join(env.volumeDir, "worktrees", "repo", "x");
      yield* fs.makeDirectory(root, { recursive: true });
      yield* fs.writeFileString(path.join(root, "a.txt"), "a");
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);

      assert.equal((yield* verify(env, fake)).state, "INCOMPLETE");
      yield* copyWorktrees(env, fake, true);
      const after = yield* captureConsole(verify(env, fake));
      assert.equal(after.result.state, "COMPLETE");
      assert.isTrue(after.lastLine.includes("worktrees=1/1"), after.lastLine);
    }),
  );

  liveTest("copy-worktrees never overwrites, merges or leaves the map's bounds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildWorktree(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      const stagedWorktree = path.join(env.staging, "worktrees", "repo", "feat-a");
      const target = path.join(env.macWorktrees, "repo", "feat-a");

      const dry = yield* copyWorktrees(env, fake, false);
      assert.equal(dry.copyCandidates, 1);
      assert.equal(dry.copied, 0);
      assert.isFalse(yield* fs.exists(env.macWorktrees));

      const applied = yield* copyWorktrees(env, fake, true);
      assert.equal(applied.copied, 1);
      // Only file mtimes are carried over; a directory's changes as its entries are written.
      const comparable = (entries: ReadonlyArray<ListingEntry>) =>
        entries.map((entry) => ({
          ...entry,
          mtimeSec: entry.type === "File" ? entry.mtimeSec : 0,
        }));
      assert.deepStrictEqual(
        comparable(yield* walkMacEntries(target, "")),
        comparable(yield* walkMacEntries(stagedWorktree, "")),
      );
      assert.equal((yield* fs.stat(path.join(target, "run.sh"))).mode & 0o777, 0o755);
      assert.equal(yield* fs.readLink(path.join(target, "link")), "sub/file");
      assert.equal(yield* fs.readFileString(path.join(target, ".git")), GITDIR_POINTER);

      const settled = yield* fingerprint(target);
      const again = yield* copyWorktrees(env, fake, true);
      assert.equal(again.alreadyCopied, 1);
      assert.equal(again.copied, 0);
      assert.deepStrictEqual(yield* fingerprint(target), settled);

      const occupiedTarget = path.join(env.tmp, "occupied-worktrees");
      const occupiedMap = yield* env.writeMap("occupied-map.json", [
        ...env.rules.slice(0, 2),
        { from: `${VOLUME_MOUNT}/worktrees`, to: occupiedTarget },
      ]);
      const occupiedDir = path.join(occupiedTarget, "repo", "feat-a");
      yield* fs.makeDirectory(occupiedDir, { recursive: true });
      yield* fs.writeFileString(path.join(occupiedDir, "unrelated.txt"), "mine");
      const conflict = yield* copyWorktrees(env, fake, true, occupiedMap);
      assert.equal(conflict.conflict, 1);
      assert.equal(conflict.copied, 0);
      assert.deepStrictEqual(yield* fs.readDirectory(occupiedDir), ["unrelated.txt"]);
      assert.equal(yield* fs.readFileString(path.join(occupiedDir, "unrelated.txt")), "mine");

      const unmappedMap = yield* env.writeMap("unmapped-map.json", env.rules.slice(0, 2));
      const unmapped = yield* copyWorktrees(env, fake, true, unmappedMap);
      assert.equal(unmapped.unmapped, 1);

      const insideHome = path.join(env.sharedHome, "wt");
      const homeMap = yield* env.writeMap("home-map.json", [
        ...env.rules.slice(0, 2),
        { from: `${VOLUME_MOUNT}/worktrees`, to: insideHome },
      ]);
      const refused = yield* Effect.flip(copyWorktrees(env, fake, true, homeMap));
      assert.instanceOf(refused, ContainerMigrationSharedHomeError);
      assert.equal((refused as ContainerMigrationSharedHomeError).role, "worktree-target");
      assert.isFalse(yield* fs.exists(insideHome));
    }),
  );

  liveTest("copy-worktrees blocks case twins when the target's disk ignores case", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      const worktree = yield* buildWorktree(env.volumeDir);
      yield* writeFiles(worktree, CASE_TWINS);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      const copyArgs = ["copy-worktrees", "--staging", env.staging, "--map", env.map];

      for (const apply of [false, true]) {
        const result = yield* onDiskIgnoringCase(copyWorktrees(env, fake, apply));
        assert.equal(result.blocked, 1, `apply=${apply}`);
        assert.equal(result.copyCandidates, 0);
        assert.equal(result.copied, 0);
      }
      for (const args of [copyArgs, [...copyArgs, "--apply"]]) {
        const {
          result: error,
          output,
          lastLine,
        } = yield* captureConsole(Effect.flip(onDiskIgnoringCase(run(args))));
        assert.instanceOf(error, ContainerVolumeWorktreesBlockedError, args.join(" "));
        assert.equal((error as ContainerVolumeWorktreesBlockedError).blocked, 1);
        assert.equal(
          lastLine,
          `VOLUME ${VOLUME} WORKTREES copy=0 copied=0 already-copied=0 conflict=0 unmapped=0 blocked=1`,
        );
        assert.include(output, "README.md <-> readme.md");
      }
      assert.isFalse(yield* fs.exists(env.macWorktrees));

      const copied = yield* copyWorktrees(env, fake, true);
      assert.equal(copied.copied, 1);
      const target = path.join(env.macWorktrees, "repo", "feat-a");
      assert.equal(
        yield* fs.readFileString(path.join(target, "readme.md")),
        CASE_TWINS["readme.md"],
      );
    }),
  );

  liveTest("copy-worktrees follows a relative .git pointer to the Mac repo's records", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      const worktree = yield* buildWorktree(env.volumeDir);
      yield* fs.writeFileString(
        path.join(worktree, ".git"),
        "gitdir: ../../../../../workspaces/repo/.git/worktrees/feat-a\n",
      );
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* buildMacRepoWithContainerRecord(env);

      const dry = yield* copyWorktrees(env, fake, false);
      assert.deepStrictEqual(dry.unlockedRecords, [blockedLine(env)]);
    }),
  );

  liveTest("copy-worktrees checks a repo the .git pointer already names by its Mac path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      const worktree = yield* buildWorktree(env.volumeDir);
      yield* fs.writeFileString(
        path.join(worktree, ".git"),
        `gitdir: ${env.macRepo}/.git/worktrees/feat-a\n`,
      );
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* buildMacRepoWithContainerRecord(env);

      const dry = yield* copyWorktrees(env, fake, false);
      assert.deepStrictEqual(dry.unlockedRecords, [blockedLine(env)]);
    }),
  );

  liveTest("verify checks every thread and passes when the Mac has more than the volume", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* copyWorktrees(env, fake, true);
      const stagedDatabase = path.join(env.staging, "userdata", "statev2.sqlite");

      const baseDb = yield* buildMacDatabase(env);
      const macAttachments = yield* buildMacAttachments(env);
      const inputsBefore = yield* checkedFiles(stagedDatabase, baseDb);
      const report = path.join(env.tmp, "report.json");
      const base = yield* captureConsole(verify(env, fake, { db: baseDb, macAttachments, report }));
      assert.equal(base.result.state, "COMPLETE");
      assert.equal(
        base.lastLine,
        `VOLUME ${VOLUME} COMPLETE threads=4/4 worktrees=1/1 attachments=1/1`,
      );
      assert.deepStrictEqual(base.result.orphans, []);
      assert.deepStrictEqual(base.result.threads.skipped, [{ reason: "root-deleted", count: 1 }]);
      assert.equal((yield* fs.stat(report)).mode & 0o777, 0o600);
      assert.equal(JSON.parse(yield* fs.readFileString(report)).state, "COMPLETE");
      assert.deepStrictEqual(yield* checkedFiles(stagedDatabase, baseDb), inputsBefore);

      const variants: ReadonlyArray<readonly [MacVariant, string, string]> = [
        [{ omit: "thread-archived" }, "thread-archived", "missing"],
        [{ projectOf: { "thread-wal": "elsewhere" } }, "thread-wal", "wrong-project"],
        [{ unrewrittenWorktree: true }, "thread-live", "wrong-worktree-path"],
        [{ dropMessageOf: "thread-live" }, "thread-live", "fewer-messages"],
        [{ softDelete: "thread-fork" }, "thread-fork", "deleted-on-mac"],
      ];
      for (const [variant, threadId, reason] of variants) {
        const db = yield* buildMacDatabase(env, variant);
        const before = yield* checkedFiles(stagedDatabase, db);
        const outcome = yield* verify(env, fake, { db, macAttachments });
        assert.equal(outcome.state, "INCOMPLETE", reason);
        assert.deepStrictEqual(
          outcome.threads.failed.map((failure) => [failure.threadId, failure.reason]),
          [[threadId, reason]],
        );
        assert.deepStrictEqual(yield* checkedFiles(stagedDatabase, db), before);
      }

      const walDb = yield* buildMacDatabase(env);
      yield* fs.writeFileString(`${walDb}-wal`, "pending");
      assert.equal((yield* verify(env, fake, { db: walDb, macAttachments })).state, "BLOCKED");
    }),
  );

  liveTest("verify fails on a lost file, a stale volume, a swapped database and bad inputs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* copyWorktrees(env, fake, true);
      const db = yield* buildMacDatabase(env);
      const macAttachments = yield* buildMacAttachments(env);
      const target = path.join(env.macWorktrees, "repo", "feat-a");
      const stagedDatabase = path.join(env.staging, "userdata", "statev2.sqlite");

      assert.equal((yield* verify(env, fake, { db, macAttachments })).state, "COMPLETE");

      yield* fs.writeFileString(
        path.join(target, ".git"),
        `gitdir: ${env.macRepo}/.git/worktrees/feat-a\n`,
      );
      assert.equal((yield* verify(env, fake, { db, macAttachments })).state, "COMPLETE");

      const edited = path.join(target, "sub", "file");
      yield* fs.writeFileString(edited, "more", { flag: "a" });
      const future = DateTime.toDateUtc(DateTime.add(yield* DateTime.now, { seconds: 10 }));
      yield* fs.utimes(edited, future, future);
      const modified = yield* verify(env, fake, { db, macAttachments });
      assert.equal(modified.state, "COMPLETE");
      assert.deepStrictEqual(modified.worktrees[0]?.modifiedAfterCopy.paths, ["sub/file"]);
      yield* fs.copyFile(
        path.join(env.staging, "worktrees", "repo", "feat-a", "sub", "file"),
        edited,
      );

      yield* fs.rename(edited, `${edited}.held`);
      const lost = yield* captureConsole(verify(env, fake, { db, macAttachments }));
      assert.equal(lost.result.state, "INCOMPLETE");
      assert.deepStrictEqual(lost.result.worktrees[0]?.missing.paths, ["sub/file"]);
      yield* fs.rename(`${edited}.held`, edited);

      const existingReport = path.join(env.tmp, "existing-report.json");
      yield* fs.writeFileString(existingReport, "keep");
      assert.instanceOf(
        yield* Effect.flip(verify(env, fake, { db, macAttachments, report: existingReport })),
        ContainerVolumeReportExistsError,
      );
      assert.equal(yield* fs.readFileString(existingReport), "keep");

      const homeDb = path.join(env.sharedHome, "mac.sqlite");
      yield* fs.copyFile(db, homeDb);
      const homeError = yield* Effect.flip(verify(env, fake, { db: homeDb, macAttachments }));
      assert.instanceOf(homeError, ContainerMigrationSharedHomeError);
      assert.equal((homeError as ContainerMigrationSharedHomeError).role, "db");

      const original = yield* fs.readFile(stagedDatabase);
      const swapped = new Uint8Array(original);
      swapped[swapped.length - 1] = (swapped[swapped.length - 1] ?? 0) ^ 0xff;
      yield* fs.writeFile(stagedDatabase, swapped);
      assert.equal((yield* verify(env, fake, { db, macAttachments })).state, "BLOCKED");
      yield* fs.writeFile(stagedDatabase, original);
      assert.equal((yield* verify(env, fake, { db, macAttachments })).state, "COMPLETE");

      env.volumes.delete(VOLUME);
      const gone = yield* verify(env, fake, { db, macAttachments });
      assert.equal(gone.state, "VOLUME-MISSING");
      assert.isNull(gone.orphans);
      env.volumes.set(VOLUME, env.volumeDir);

      const dockerDown: FakeDocker = {
        ...fake,
        docker: (args) =>
          args[0] === "volume"
            ? Effect.succeed({
                exitCode: 1,
                stdout: "",
                stderr: "Cannot connect to the Docker daemon. Is the docker daemon running?",
              })
            : fake.docker(args),
      };
      assert.instanceOf(
        yield* Effect.flip(verify(env, dockerDown, { db, macAttachments })),
        ContainerVolumeDockerError,
      );

      yield* fs.writeFileString(
        path.join(env.volumeDir, "worktrees", "repo", "feat-a", "late-file"),
        "added after the snapshot",
      );
      const changed = yield* verify(env, fake, { db, macAttachments });
      assert.equal(changed.state, "VOLUME-CHANGED");
      assert.deepStrictEqual(changed.volumeChanges?.added, ["worktrees/repo/feat-a/late-file"]);
    }),
  );

  liveTest("verify checks the attachments of expected threads against the Mac", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* copyWorktrees(env, fake, true);
      const db = yield* buildMacDatabase(env);

      const macAttachments = path.join(env.tmp, "mac-attachments");
      yield* fs.makeDirectory(macAttachments);
      const without = yield* verify(env, fake, { db, macAttachments });
      assert.equal(without.state, "INCOMPLETE");
      assert.deepStrictEqual(without.attachments.missing, [ATTACHMENT_NAME]);

      const macFile = path.join(macAttachments, ATTACHMENT_NAME);
      for (const content of ["png-byteX", `${ATTACHMENT_BYTES}!`]) {
        yield* fs.writeFileString(macFile, content);
        const differs = yield* verify(env, fake, { db, macAttachments });
        assert.equal(differs.state, "INCOMPLETE", content);
        assert.deepStrictEqual(differs.attachments.missing, [ATTACHMENT_NAME], content);
        assert.deepStrictEqual(differs.orphans, [`userdata/attachments/${ATTACHMENT_NAME}`]);
      }

      yield* fs.writeFileString(macFile, ATTACHMENT_BYTES);
      const withFile = yield* captureConsole(verify(env, fake, { db, macAttachments }));
      assert.equal(withFile.result.state, "COMPLETE");
      assert.isTrue(withFile.lastLine.endsWith("attachments=1/1"), withFile.lastLine);

      const unchecked = yield* captureConsole(verify(env, fake, { db }));
      assert.equal(unchecked.result.state, "BLOCKED");
      assert.isTrue(unchecked.lastLine.endsWith("attachments=unchecked"), unchecked.lastLine);
      assert.include(
        unchecked.result.problems.map((problem) => problem.code),
        "missing-mac-attachments",
      );
    }),
  );

  liveTest(
    "a volume holding only attachments is not safe to remove until they are on the Mac",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const env = yield* makeEnv();
        yield* writeFiles(env.volumeDir, {
          [`userdata/attachments/${ATTACHMENT_NAME}`]: ATTACHMENT_BYTES,
        });
        const fake = yield* makeFakeDocker(env.volumes);
        const snapped = yield* captureConsole(snapshot(env, fake));
        assert.equal(snapped.result.state, "snapshotted");
        assert.equal(
          snapped.lastLine,
          `VOLUME ${VOLUME} SNAPSHOTTED db=no worktrees=0 attachments=1`,
        );

        yield* installDockerOnPath(env);
        const verifyArgs = ["verify", "--staging", env.staging];
        const failedState = (args: ReadonlyArray<string>) =>
          captureConsole(Effect.flip(run(args))).pipe(
            Effect.map(({ result, lastLine }) => {
              assert.instanceOf(result, ContainerVolumeVerifyFailedError, args.join(" "));
              return { state: (result as ContainerVolumeVerifyFailedError).state, lastLine };
            }),
          );

        assert.deepStrictEqual(yield* failedState(verifyArgs), {
          state: "BLOCKED",
          lastLine: `VOLUME ${VOLUME} BLOCKED threads=0/0 worktrees=0/0 attachments=unchecked`,
        });

        const macAttachments = path.join(env.tmp, "mac-attachments");
        yield* fs.makeDirectory(macAttachments);
        const withMac = [...verifyArgs, "--mac-attachments", macAttachments];
        assert.deepStrictEqual(yield* failedState(withMac), {
          state: "HAS-ORPHANS",
          lastLine: `VOLUME ${VOLUME} HAS-ORPHANS threads=0/0 worktrees=0/0 attachments=0/1`,
        });

        yield* fs.writeFileString(path.join(macAttachments, ATTACHMENT_NAME), "png-byteX");
        assert.equal((yield* failedState(withMac)).state, "HAS-ORPHANS");

        yield* fs.writeFileString(path.join(macAttachments, ATTACHMENT_NAME), ATTACHMENT_BYTES);
        const copied = yield* captureConsole(run(withMac));
        assert.equal(
          copied.lastLine,
          `VOLUME ${VOLUME} COMPLETE threads=0/0 worktrees=0/0 attachments=1/1`,
        );
      }),
  );

  liveTest("verify fails on files it cannot account for until they are accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      yield* writeFiles(env.volumeDir, {
        "notes.txt": "x",
        "userdata/settings.json": "{}",
        "userdata/keybindings.json": "[]",
        "userdata/logs/server.log": "log",
        "userdata/secrets/key": "secret",
      });
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* copyWorktrees(env, fake, true);
      yield* installDockerOnPath(env);
      const db = yield* buildMacDatabase(env);
      const macAttachments = yield* buildMacAttachments(env);
      const verifyArgs = (report: string) => [
        "verify",
        "--staging",
        env.staging,
        "--db",
        db,
        "--map",
        env.map,
        "--mac-attachments",
        macAttachments,
        "--report",
        report,
      ];
      const orphans = [
        "notes.txt",
        "userdata/keybindings.json",
        "userdata/logs/server.log",
        "userdata/secrets/key",
        "userdata/settings.json",
      ];
      const grouped = (label: string) => [
        `  ${label} in (volume root): 1 (notes.txt)`,
        `  ${label} in userdata/: 4 (userdata/keybindings.json, userdata/logs/server.log, userdata/secrets/key, ...)`,
      ];
      const readReport = (file: string) =>
        fs.readFileString(file).pipe(Effect.map((text) => JSON.parse(text)));

      const failedReport = path.join(env.tmp, "orphans.json");
      const failed = yield* captureConsole(Effect.flip(run(verifyArgs(failedReport))));
      assert.instanceOf(failed.result, ContainerVolumeVerifyFailedError);
      assert.equal((failed.result as ContainerVolumeVerifyFailedError).state, "HAS-ORPHANS");
      for (const line of grouped("orphans")) assert.include(failed.output, line);
      assert.isTrue(failed.lastLine.startsWith(`VOLUME ${VOLUME} HAS-ORPHANS `), failed.lastLine);
      const failedJson = yield* readReport(failedReport);
      assert.equal(failedJson.state, "HAS-ORPHANS");
      assert.deepStrictEqual(failedJson.orphans, orphans);

      const acceptedReport = path.join(env.tmp, "accepted.json");
      const accepted = yield* captureConsole(
        run([...verifyArgs(acceptedReport), "--accept-orphans"]),
      );
      for (const line of grouped("accepted orphans")) assert.include(accepted.output, line);
      assert.isTrue(
        accepted.lastLine.startsWith(`VOLUME ${VOLUME} ACCEPTED-ORPHANS `),
        accepted.lastLine,
      );
      const acceptedJson = yield* readReport(acceptedReport);
      assert.equal(acceptedJson.state, "ACCEPTED-ORPHANS");
      assert.deepStrictEqual(acceptedJson.orphans, orphans);
    }),
  );

  liveTest("files T3 regenerates leave nothing to migrate, and any other file is an orphan", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv();
      yield* writeFiles(env.volumeDir, {
        "userdata/server-runtime.json": JSON.stringify({ version: 1, pid: 1 }),
        "caches/npm/index.json": "{}",
        "runtime/versions/0.0.99/t3": "binary",
        ".pnpm-store/v11/index/abc": "{}",
        "tools/chrome-headless-shell/linux/chrome": "binary",
        "ssh-launch/0c4c/state": "x",
        "userdata/provider-processes/123.json": "{}",
      });
      const fake = yield* makeFakeDocker(env.volumes);
      const snapped = yield* captureConsole(snapshot(env, fake));
      assert.equal(snapped.lastLine, `VOLUME ${VOLUME} NOTHING-TO-MIGRATE`);
      const clean = yield* verify(env, fake, { map: null });
      assert.equal(clean.state, "NOTHING-TO-MIGRATE");
      assert.deepStrictEqual(clean.orphans, []);

      yield* writeFiles(env.volumeDir, {
        "runtime/notes.txt": "x",
        "userdata/server-runtime.json.bak": "{}",
        ".pnpm-store-x/a": "x",
        "ssh-launcher.txt": "x",
        "tools/chrome-headless-shell.txt": "x",
      });
      const written = yield* verify(env, fake, { map: null });
      assert.equal(written.state, "HAS-ORPHANS");
      assert.deepStrictEqual(written.orphans, [
        ".pnpm-store-x/a",
        "runtime/notes.txt",
        "ssh-launcher.txt",
        "tools/chrome-headless-shell.txt",
        "userdata/server-runtime.json.bak",
      ]);

      const cutShort = yield* makeFakeDocker(env.volumes, (_, stdout) =>
        stdout
          .split("\n")
          .filter((line) => !line.startsWith("T\t"))
          .join("\n"),
      );
      const unlisted = yield* verify(env, cutShort, { map: null });
      assert.equal(unlisted.state, "BLOCKED");
      assert.equal(unlisted.orphans, null);
    }),
  );

  liveTest("the verify and copy-worktrees commands exit non-zero unless the volume is safe", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* copyWorktrees(env, fake, true);

      yield* installDockerOnPath(env);
      const db = yield* buildMacDatabase(env);
      const macAttachments = yield* buildMacAttachments(env);
      const verifyArgs = (macDb: string) => [
        "verify",
        "--staging",
        env.staging,
        "--db",
        macDb,
        "--map",
        env.map,
        "--mac-attachments",
        macAttachments,
      ];

      yield* run(verifyArgs(db));

      const missingThread = yield* buildMacDatabase(env, { omit: "thread-wal" });
      const incomplete = yield* Effect.flip(run(verifyArgs(missingThread)));
      assert.instanceOf(incomplete, ContainerVolumeVerifyFailedError);
      assert.equal((incomplete as ContainerVolumeVerifyFailedError).state, "INCOMPLETE");

      const lostFile = path.join(env.macWorktrees, "repo", "feat-a", "sub", "file");
      yield* fs.rename(lostFile, `${lostFile}.held`);
      const lost = yield* Effect.flip(run(verifyArgs(db)));
      assert.instanceOf(lost, ContainerVolumeVerifyFailedError);
      yield* fs.rename(`${lostFile}.held`, lostFile);

      yield* run(verifyArgs(db));

      yield* fs.writeFileString(
        path.join(env.volumeDir, "worktrees", "repo", "feat-a", "late"),
        "x",
      );
      const stale = yield* Effect.flip(run(verifyArgs(db)));
      assert.instanceOf(stale, ContainerVolumeVerifyFailedError);
      assert.equal((stale as ContainerVolumeVerifyFailedError).state, "VOLUME-CHANGED");

      const unmappedMap = yield* env.writeMap("unmapped-map.json", env.rules.slice(0, 2));
      const blocked = yield* Effect.flip(
        run(["copy-worktrees", "--staging", env.staging, "--map", unmappedMap]),
      );
      assert.instanceOf(blocked, ContainerVolumeWorktreesBlockedError);
    }),
  );

  liveTest("copy-worktrees copies nothing while the repo has an unlocked container record", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = yield* makeEnv();
      yield* buildWorktree(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      const { records } = yield* buildMacRepoWithContainerRecord(env);
      const recordsBefore = yield* fingerprint(records);
      const copyArgs = ["copy-worktrees", "--staging", env.staging, "--map", env.map];
      const summary = `VOLUME ${VOLUME} WORKTREES copy=1 copied=0 already-copied=0 conflict=0 unmapped=0 blocked=0`;

      for (const args of [copyArgs, [...copyArgs, "--apply"]]) {
        const { result: error, output, lastLine } = yield* captureConsole(Effect.flip(run(args)));
        assert.instanceOf(error, ContainerVolumeWorktreesBlockedError, args.join(" "));
        assert.deepStrictEqual((error as ContainerVolumeWorktreesBlockedError).unlockedRecords, [
          blockedLine(env),
        ]);
        assert.equal(lastLine, summary);
        assert.include(output, `BLOCKED: ${blockedLine(env)}`);
        assert.isFalse(yield* fs.exists(env.macWorktrees));
        assert.deepStrictEqual(yield* fingerprint(records), recordsBefore);
      }
    }),
  );

  liveTest("copy-worktrees copies once the container record is locked", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* makeEnv();
      yield* buildWorktree(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      const { git, records } = yield* buildMacRepoWithContainerRecord(env);
      yield* git("worktree", "lock", "--reason", "switchover", GONE_WORKTREE);
      const recordsBefore = yield* fingerprint(records);

      const { output, lastLine } = yield* captureConsole(
        run(["copy-worktrees", "--staging", env.staging, "--map", env.map, "--apply"]),
      );
      assert.equal(
        lastLine,
        `VOLUME ${VOLUME} WORKTREES copy=1 copied=1 already-copied=0 conflict=0 unmapped=0 blocked=0`,
      );
      assert.notInclude(output, "BLOCKED");
      assert.equal(
        yield* fs.readFileString(path.join(env.macWorktrees, "repo", "feat-a", ".git")),
        GITDIR_POINTER,
      );
      assert.deepStrictEqual(yield* fingerprint(records), recordsBefore);
    }),
  );

  liveTest("verify warns about an unlocked container record without changing its exit", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv();
      yield* buildFullVolume(env.volumeDir);
      const fake = yield* makeFakeDocker(env.volumes);
      yield* snapshot(env, fake);
      yield* copyWorktrees(env, fake, true);
      yield* buildMacRepoWithContainerRecord(env);
      yield* installDockerOnPath(env);
      const db = yield* buildMacDatabase(env);
      const macAttachments = yield* buildMacAttachments(env);
      const verifyArgs = (macDb: string) => [
        "verify",
        "--staging",
        env.staging,
        "--db",
        macDb,
        "--map",
        env.map,
        "--mac-attachments",
        macAttachments,
      ];
      const warning = `WARNING [unlocked-prunable-worktree-record] ${blockedLine(env)}`;

      const passed = yield* captureConsole(run(verifyArgs(db)));
      assert.include(passed.output, warning);
      assert.isTrue(passed.lastLine.startsWith(`VOLUME ${VOLUME} COMPLETE `), passed.lastLine);

      const missingThread = yield* buildMacDatabase(env, { omit: "thread-wal" });
      const failed = yield* captureConsole(Effect.flip(run(verifyArgs(missingThread))));
      assert.instanceOf(failed.result, ContainerVolumeVerifyFailedError);
      assert.equal((failed.result as ContainerVolumeVerifyFailedError).state, "INCOMPLETE");
      assert.include(failed.output, warning);
    }),
  );
}
