// oxlint-disable effecttsgo/node-builtin-import -- base records and build archives are small files on this host.
/**
 * The images a repository's copies boot from: its default branch with prepare commands already run,
 * so a copy only applies the worktree's own changes. This host builds the first one on demand from a
 * git bundle of its own fetch (a copy needs no git credential), keeps it close to origin, keeps two.
 *
 * @module worktreeForkBases
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { portableEnvironment } from "./forkExecProtocol.ts";
import {
  baseKey,
  COPY_PURPOSE,
  type ForkPlatform,
  type ForkRepository,
  type ForkSandboxes,
  platformImage,
  SandboxesBusy,
  type WorktreeForksHost,
} from "./worktreeForksConfig.ts";
import { type Checkout, sandboxEnvironment } from "./worktreeForkShip.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Modal deletes a base this long after it was taken, whatever becomes of this host; E2B ignores it. */
const IMAGE_TTL_MS = 14 * DAY;
/** A copy never boots from an image that might expire while it starts. */
const USABLE_MS = 13 * DAY;
/** Rebuilt at the same commit after this, so a repository whose origin is quiet keeps a base. */
const RENEW_AFTER_MS = 7 * DAY;
/** The sweep keeps current only the bases of repositories a copy used this recently. */
const ACTIVE_WINDOW_MS = 3 * DAY;
const KEEP = 2;
const PREPARE_TIMEOUT_MS = 20 * 60_000;
const SNAPSHOT_TIMEOUT_MS = 15 * 60_000;
const BUILD_LIFETIME_MS = 3 * HOUR;
const ARCHIVE = "/tmp/t3-base.tar";

const ForkBase = Schema.Struct({
  imageId: Schema.String,
  /** The default-branch commit the image's checkout sits at. */
  sha: Schema.String,
  builtAt: Schema.Number,
});
export type ForkBase = typeof ForkBase.Type;

const ForkBaseRecord = Schema.Struct({
  repository: Schema.String,
  /** The ForkRepository key `bases` were built with. */
  key: Schema.String,
  /** Newest first. */
  bases: Schema.Array(ForkBase),
  /** When origin was last compared with the newest base. */
  checkedAt: Schema.NullOr(Schema.Number),
  failure: Schema.NullOr(
    Schema.Struct({
      key: Schema.String,
      at: Schema.Number,
      message: Schema.String,
      /** Builds for `key` that failed in a row. */
      attempts: Schema.optional(Schema.Int),
    }),
  ),
  /** The repository's main checkout, which outlives the worktree a copy was asked from. */
  sourceRoot: Schema.optional(Schema.String),
  /** When a copy last asked for a base, as of the last write. */
  lastUsedAt: Schema.optional(Schema.Number),
});
export type ForkBaseRecord = typeof ForkBaseRecord.Type;
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(ForkBaseRecord));
const encodeRecord = Schema.encodeSync(Schema.fromJsonString(ForkBaseRecord));

const canonicalPath = (root: string) => {
  try {
    return NodeFS.realpathSync(root);
  } catch {
    return NodePath.resolve(root);
  }
};

// macOS puts tmpdir() under /var/folders, but scratchpads also use /tmp and its real path.
const tempRoots = new Set([
  NodePath.resolve(NodeOS.tmpdir()),
  canonicalPath(NodeOS.tmpdir()),
  ...(NodePath.sep === "/" ? ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"] : []),
]);

const underTempDir = (path: string) => {
  for (const temp of tempRoots) {
    const relative = NodePath.relative(temp, path);
    if (!NodePath.isAbsolute(relative) && relative.split(NodePath.sep, 1)[0] !== "..") return true;
  }
  return false;
};

const isTemporaryRoot = (root: string) =>
  underTempDir(NodePath.resolve(root)) || underTempDir(canonicalPath(root));

const liveRoot = (root: string | undefined) =>
  root !== undefined && NodeFS.existsSync(root) ? root : undefined;

export const sourceAfterBuild = (
  live: string | undefined,
  main: string,
  result: "built" | "failed",
) => {
  if (result === "failed") return live ?? (isTemporaryRoot(main) ? undefined : main);
  if (live !== undefined && !isTemporaryRoot(live) && isTemporaryRoot(main)) return live;
  return main;
};

const sourceCheckout = (repository: ForkRepository, root: string): Checkout => ({
  root,
  cwd: root,
  repository,
  head: "",
  branch: null,
});

/** The bases built with the current key that are still usable, newest first. */
const usableBases = (record: ForkBaseRecord | null, key: string, now: number) =>
  record?.key === key ? record.bases.filter((base) => now - base.builtAt < USABLE_MS) : [];

/** The image a copy boots from: the newest one built with the current key that is still usable. */
export const pickBase = (record: ForkBaseRecord | null, key: string, now: number) =>
  usableBases(record, key, now)[0] ?? null;

/** Whether to compare origin with the newest base again. */
export const refreshDue = (
  record: ForkBaseRecord | null,
  key: string,
  now: number,
  intervalMs: number,
) => record?.key === key && (record.checkedAt === null || now - record.checkedAt >= intervalMs);

/** Whether a refresh builds a new image: origin moved past the newest base, or it is aging out. */
export const rebuildDue = (newest: ForkBase, tip: string, now: number) =>
  newest.sha !== tip || now - newest.builtAt >= RENEW_AFTER_MS;

/**
 * Whether a failed build for `key` keeps another from starting yet: for `intervalMs`, twice as
 * long after each failure in a row, up to a day.
 */
export const backingOff = (
  record: ForkBaseRecord | null,
  key: string,
  now: number,
  intervalMs: number,
) => {
  const failure = record?.failure;
  return (
    failure?.key === key &&
    now - failure.at < Math.min(DAY, intervalMs * 2 ** ((failure.attempts ?? 1) - 1))
  );
};

/**
 * The record once `built` exists, and the images it no longer keeps: the bases its build failed on,
 * past the newest two, and every older key's.
 */
export const afterBuild = (
  record: ForkBaseRecord | null,
  repository: string,
  key: string,
  built: ForkBase,
  failedOn: ReadonlyArray<string>,
): { readonly record: ForkBaseRecord; readonly drop: ReadonlyArray<string> } => {
  const previous =
    record?.key === key ? record.bases.filter((base) => !failedOn.includes(base.imageId)) : [];
  const bases = [built, ...previous].slice(0, KEEP);
  const kept = new Set(bases.map((base) => base.imageId));
  return {
    record: { ...record, repository, key, bases, checkedAt: built.builtAt, failure: null },
    drop: (record?.bases ?? []).map((base) => base.imageId).filter((id) => !kept.has(id)),
  };
};

/**
 * The record without `imageId`, a base no copy can start from, and without the failure whose
 * backoff would hold up its replacement. Null when the record does not hold it.
 */
export const withoutBase = (record: ForkBaseRecord | null, key: string, imageId: string) =>
  record?.key === key && record.bases.some((base) => base.imageId === imageId)
    ? { ...record, bases: record.bases.filter((base) => base.imageId !== imageId), failure: null }
    : null;

export class BaseUnavailable extends Schema.TaggedError<BaseUnavailable>()("BaseUnavailable", {
  reason: Schema.Literals(["building", "failed"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason === "building"
      ? "This repository's first copy is being built; this run stays here."
      : "This repository's copy could not be built; the server log says why, and it is tried again later.";
  }
}

class BaseBuildFailed extends Schema.TaggedError<BaseBuildFailed>()("BaseBuildFailed", {
  step: Schema.Literals(["fetch", "pack", "create", "checkout", "prepare", "snapshot", "record"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Building the repository's base failed at its ${this.step} step.`;
  }
}

const isBusy = Schema.is(SandboxesBusy);

class BaseDeleteFailed extends Schema.TaggedError<BaseDeleteFailed>()("BaseDeleteFailed", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "An old worktree fork base could not be deleted.";
  }
}

/**
 * Puts the default branch at `$4` into the checkout at `$2`: $1 the uploaded archive (a bundle of
 * the commits the image lacks, when it lacks any, and the ship paths), $3 the branch, $5 owner/name.
 */
const BUILD_SCRIPT = `set -eu
archive=$1; work=$2; branch=$3; sha=$4; repository=$5; stage=$1.d
mkdir -p "$stage" && tar -xf "$archive" -C "$stage"
if [ ! -d "$work/.git" ]; then
  mkdir -p "$work" && git init -q "$work"
  git -C "$work" remote add origin "https://github.com/$repository.git"
fi
cd "$work"
if [ -f "$stage/base.bundle" ]; then
  git fetch -q "$stage/base.bundle" "+refs/remotes/origin/$branch:refs/remotes/origin/$branch"
fi
git checkout -qf --detach "$sha"
gzip -dc "$stage/ship.tgz" | tar -x
`;

/** Ship paths are the worktree's (secrets, generated files), so no image keeps them. */
const CLEAN_SCRIPT = `cd "$1" && shift && rm -rf -- "$@" && rm -rf -- "${ARCHIVE}" "${ARCHIVE}.d"`;

const buildArgv = (
  archive: string,
  repository: ForkRepository,
  branch: string,
  sha: string,
): ReadonlyArray<string> => [
  "sh",
  "-c",
  BUILD_SCRIPT,
  "t3-build",
  archive,
  repository.workDir,
  branch,
  sha,
  repository.repository,
];

export interface Bases {
  /**
   * The base a copy of `checkout` boots from now. Starts a due refresh in the background, which
   * nothing waits for. With no base yet, it starts the first build and fails `building`, or with
   * `waitForFirst` waits for that build.
   */
  readonly current: (
    checkout: Checkout,
    waitForFirst: boolean,
  ) => Effect.Effect<ForkBase, BaseUnavailable>;
  readonly hasBase: (checkout: Checkout) => Effect.Effect<boolean>;
  /** Drops a base no copy can start from, so copies use the one before it, and rebuilds at once. */
  readonly invalidate: (checkout: Checkout, imageId: string) => Effect.Effect<void>;
  /** Starts a due refresh for each repository a copy used in the last three days. */
  readonly refreshActive: Effect.Effect<void>;
  /** Waits for every build and refresh in flight now to end, however it ends. */
  readonly idle: Effect.Effect<void>;
  /** The images the records hold. Fails when a record cannot be read, so nothing is pruned on a guess. */
  readonly kept: Effect.Effect<ReadonlySet<string>, BaseDeleteFailed>;
}

/**
 * One platform's bases, whose records and deletes never touch another platform's. `live` holds the
 * sweep's job tags, a build's own among them while its sandbox exists. Builds run in this scope, so
 * a caller that stops waiting never cancels one, and prepare with this server's environment, never
 * that of the caller whose run happened to start the build.
 */
export const makeBases = Effect.fn("WorktreeForks.makeBases")(function* (
  host: WorktreeForksHost,
  platform: ForkPlatform,
  sandboxes: ForkSandboxes,
  hostTag: string,
  live: Set<string>,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const vcs = yield* GitVcsDriver.GitVcsDriver;
  const stateDir = (yield* ServerConfig).stateDir;
  const hostHome = yield* HostProcess.HomeDirectory;
  const serverEnvironment = portableEnvironment(yield* HostProcess.Environment);
  const scope = yield* Effect.scope;
  const builds = new Map<string, Deferred.Deferred<ForkBase, BaseUnavailable>>();
  /** When a copy last asked for each repository's base, by owner/name. */
  const usedAt = new Map<string, number>();
  const keyOf = (repository: ForkRepository) => baseKey(platform, repository);
  const recordPath = (repository: ForkRepository, kind: string | null = platform.kind) =>
    NodePath.join(
      stateDir,
      "worktree-forks",
      `${repository.repository.replace("/", "__")}${kind === null ? "" : `.${kind}`}.json`,
    );
  /**
   * This platform's record. Before each platform had its own, a host's one record had no suffix;
   * it is this platform's only when it holds this platform's key, so no platform reads another's.
   */
  const loadRecord = (repository: ForkRepository) => {
    const own = recordPath(repository);
    if (NodeFS.existsSync(own)) return decodeRecord(NodeFS.readFileSync(own, "utf8"));
    const unsuffixed = recordPath(repository, null);
    if (!NodeFS.existsSync(unsuffixed)) return null;
    const record = decodeRecord(NodeFS.readFileSync(unsuffixed, "utf8"));
    return record.key === keyOf(repository) ? record : null;
  };
  const readRecordNow = (repository: ForkRepository) => {
    try {
      return loadRecord(repository);
    } catch {
      return null;
    }
  };
  const readRecord = (repository: ForkRepository) => Effect.sync(() => readRecordNow(repository));
  /** Reads and writes in one synchronous step, so no other fiber's write lands between and is lost. */
  const updateRecord = <A extends { readonly record: ForkBaseRecord | null }>(
    repository: ForkRepository,
    change: (record: ForkBaseRecord | null) => A,
  ) =>
    Effect.try({
      try: () => {
        const next = change(readRecordNow(repository));
        if (next.record === null) return next;
        const path = recordPath(repository);
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(`${path}.tmp`, encodeRecord(next.record));
        NodeFS.renameSync(`${path}.tmp`, path);
        return next;
      },
      catch: (cause) => new BaseBuildFailed({ step: "record", cause }),
    });
  const withUsage = (record: ForkBaseRecord): ForkBaseRecord => {
    const lastUsedAt = usedAt.get(record.repository);
    return lastUsedAt === undefined ? record : { ...record, lastUsedAt };
  };

  // Steps of one build, which has its own span.
  const onHost = Effect.fnUntraced(function* (
    step: BaseBuildFailed["step"],
    cwd: string,
    command: string,
    args: ReadonlyArray<string>,
    stdin?: string,
  ) {
    const result = yield* runner
      .run({
        command,
        args,
        cwd,
        timeout: "10 minutes",
        env: { COPYFILE_DISABLE: "1" },
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.mapError((cause) => new BaseBuildFailed({ step, cause })));
    if (result.code !== 0)
      return yield* new BaseBuildFailed({
        step,
        cause: new Error(
          `${command} ${args[0]} exited ${result.code}: ${result.stderr.slice(-2000)}`,
        ),
      });
    return result.stdout;
  });
  const inSandbox = Effect.fnUntraced(function* (
    step: BaseBuildFailed["step"],
    sandboxId: string,
    argv: ReadonlyArray<string>,
    options: { readonly env?: Readonly<Record<string, string>>; readonly workdir?: string } = {},
  ) {
    const result = yield* Effect.tryPromise({
      try: () => sandboxes.exec(sandboxId, argv, { timeoutMs: PREPARE_TIMEOUT_MS, ...options }),
      catch: (cause) => new BaseBuildFailed({ step, cause }),
    });
    // A failing script often prints an error object whose fields alone run past 2,000
    // characters, so a shorter tail keeps the fields and loses the message.
    if (result.exitCode !== 0)
      return yield* new BaseBuildFailed({
        step,
        cause: new Error(
          `exited ${result.exitCode}: ${`${result.stdout}${result.stderr}`.slice(-8000)}`,
        ),
      });
  });

  const deleteImage = (imageId: string) =>
    Effect.tryPromise({
      try: () => sandboxes.deleteImage(imageId),
      catch: (cause) => new BaseDeleteFailed({ cause }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("an old worktree fork base could not be deleted", { cause }),
      ),
    );

  /**
   * The repository's main checkout, which outlives a linked worktree, and holds the gitignored
   * ship paths such as .env that usually live only there.
   */
  const mainCheckout = Effect.fnUntraced(function* (root: string) {
    const commonDir = yield* runner
      .run({
        command: "git",
        args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        cwd: root,
      })
      .pipe(Effect.option);
    return commonDir._tag === "Some" &&
      Number(commonDir.value.code) === 0 &&
      NodePath.basename(commonDir.value.stdout.trim()) === ".git"
      ? NodePath.dirname(commonDir.value.stdout.trim())
      : root;
  });

  const buildImage = Effect.fnUntraced(function* (
    checkout: Checkout,
    from: ForkBase | null,
    branch: string,
    tip: string,
    mainRoot: string,
  ) {
    const { repository, root } = checkout;
    const dir = NodePath.join(stateDir, "worktree-forks", "tmp", NodeCrypto.randomUUID());
    yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdirSync(dir, { recursive: true })),
      () => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const parts = ["ship.tgz"];
    if (from?.sha !== tip) {
      yield* onHost("pack", root, "git", [
        "bundle",
        "create",
        "-q",
        NodePath.join(dir, "base.bundle"),
        `refs/remotes/origin/${branch}`,
        ...(from === null ? [] : [`^${from.sha}`]),
      ]);
      parts.push("base.bundle");
    }
    const packFrom = (from: string, paths: ReadonlyArray<string>) =>
      paths.length === 0 ? [] : ["-C", from, ...paths];
    const present = (from: string, path: string) => NodeFS.existsSync(NodePath.join(from, path));
    const shipped = repository.ship.filter((path) => present(root, path));
    const fromMain =
      mainRoot === root
        ? []
        : repository.ship.filter((path) => !present(root, path) && present(mainRoot, path));
    const members = [...packFrom(root, shipped), ...packFrom(mainRoot, fromMain)];
    yield* onHost("pack", root, "tar", [
      "-czf",
      NodePath.join(dir, "ship.tgz"),
      // tar refuses to write an archive of nothing, and a repository may have nothing to ship.
      ...(members.length === 0 ? ["-T", "/dev/null"] : members),
    ]);
    yield* onHost("pack", dir, "tar", ["-cf", "state.tar", ...parts]);

    const job = `base-${platform.kind}-${repository.repository.replace("/", "__")}`;
    const sandboxId = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => {
          live.add(job);
          return sandboxes.createCopy({
            imageId: from?.imageId ?? platformImage(platform),
            size: host.sizes.get(host.defaultSize)!,
            forImage: true,
            lifetimeMs: BUILD_LIFETIME_MS,
            tags: { purpose: COPY_PURPOSE, host: hostTag, job },
          });
        },
        catch: (cause) => new BaseBuildFailed({ step: "create", cause }),
      }),
      (id) =>
        Effect.promise(() => sandboxes.terminate(id).catch(() => undefined)).pipe(
          Effect.ensuring(Effect.sync(() => live.delete(job))),
        ),
    ).pipe(Effect.onError(() => Effect.sync(() => live.delete(job))));
    yield* Effect.tryPromise({
      try: () => sandboxes.upload(sandboxId, NodePath.join(dir, "state.tar"), ARCHIVE),
      catch: (cause) => new BaseBuildFailed({ step: "checkout", cause }),
    });
    yield* inSandbox("checkout", sandboxId, buildArgv(ARCHIVE, repository, branch, tip));
    const prepareEnvironment = sandboxEnvironment(serverEnvironment, root, hostHome);
    for (const command of repository.prepare)
      yield* inSandbox("prepare", sandboxId, ["bash", "-lc", command], {
        env: prepareEnvironment,
        workdir: repository.workDir,
      });
    yield* inSandbox("snapshot", sandboxId, [
      "sh",
      "-c",
      CLEAN_SCRIPT,
      "t3-clean",
      repository.workDir,
      ...repository.ship,
    ]);
    return yield* Effect.tryPromise({
      try: () => sandboxes.saveDisk(sandboxId, IMAGE_TTL_MS, SNAPSHOT_TIMEOUT_MS),
      catch: (cause) => new BaseBuildFailed({ step: "snapshot", cause }),
    });
  });

  const build = Effect.fn("WorktreeForks.buildBase")(function* (
    checkout: Checkout,
    sourceRoot: string,
  ) {
    const { repository, root } = checkout;
    const key = keyOf(repository);
    const originHead = yield* runner
      .run({
        command: "git",
        args: ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        cwd: root,
      })
      .pipe(Effect.option);
    const branch =
      originHead._tag === "Some" && Number(originHead.value.code) === 0
        ? originHead.value.stdout.trim().replace(/^origin\//, "")
        : "main";
    const fetchedAt = yield* Clock.currentTimeMillis;
    yield* onHost("fetch", root, "git", ["fetch", "-q", "origin", branch]);
    const tip = (yield* onHost("fetch", root, "git", [
      "rev-parse",
      `refs/remotes/origin/${branch}`,
    ])).trim();
    const now = yield* Clock.currentTimeMillis;
    // Read after the fetch, so a base dropped while it ran is neither kept nor built on.
    const { unchanged, candidates } = yield* updateRecord(repository, (latest) => {
      const usable = usableBases(latest, key, now);
      const newest = usable[0];
      return latest !== null && newest !== undefined && !rebuildDue(newest, tip, now)
        ? {
            record: withUsage({ ...latest, checkedAt: fetchedAt, failure: null }),
            unchanged: newest,
            candidates: usable,
          }
        : { record: null, unchanged: null, candidates: usable };
    });
    if (unchanged !== null) return unchanged;

    /**
     * Each kept base in turn, then the platform image: a base can carry a broken checkout or a
     * stale toolchain. A platform out of room for one is out of room for the next.
     */
    const buildFrom = (
      index: number,
    ): Effect.Effect<
      { readonly imageId: string; readonly failedOn: ReadonlyArray<string> },
      BaseBuildFailed
    > => {
      const from = candidates[index] ?? null;
      return buildImage(checkout, from, branch, tip, sourceRoot).pipe(
        Effect.scoped,
        Effect.map((imageId) => ({
          imageId,
          failedOn: candidates.slice(0, index).map((base) => base.imageId),
        })),
        Effect.catchIf(
          (error) => from !== null && !(error.step === "create" && isBusy(error.cause)),
          (error) =>
            Effect.logInfo("worktree fork base build failed on an older base; trying the next", {
              repository: repository.repository,
              platform: platform.kind,
              imageId: from?.imageId,
              step: error.step,
              cause: error.cause,
            }).pipe(Effect.andThen(buildFrom(index + 1))),
        ),
      );
    };
    const { imageId, failedOn } = yield* buildFrom(0);
    const built = { imageId, sha: tip, builtAt: yield* Clock.currentTimeMillis };
    const { drop } = yield* updateRecord(repository, (latest) => {
      const next = afterBuild(latest, repository.repository, key, built, failedOn);
      const source = sourceAfterBuild(liveRoot(latest?.sourceRoot), sourceRoot, "built");
      return { ...next, record: withUsage({ ...next.record, sourceRoot: source }) };
    });
    yield* Effect.logInfo("worktree fork base built", {
      repository: repository.repository,
      platform: platform.kind,
      imageId,
      sha: tip,
    });
    for (const dropped of drop) yield* deleteImage(dropped);
    return built;
  });

  const settle = Effect.fnUntraced(function* (checkout: Checkout) {
    const { repository } = checkout;
    const key = keyOf(repository);
    const main = yield* mainCheckout(checkout.root);
    const latest = readRecordNow(repository);
    const saved = latest?.failure === null ? liveRoot(latest.sourceRoot) : undefined;
    // A linked worktree can supply its own ship files. Another clone may have none.
    const useSaved =
      saved !== undefined &&
      main !== saved &&
      canonicalPath(main) !== canonicalPath(saved) &&
      (!isTemporaryRoot(saved) || isTemporaryRoot(main));
    const sourceRoot = useSaved ? saved : main;
    return yield* build(useSaved ? sourceCheckout(repository, saved) : checkout, sourceRoot).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("worktree fork base build failed", {
            repository: repository.repository,
            platform: platform.kind,
            step: error.step,
            cause: error.cause,
          });
          const at = yield* Clock.currentTimeMillis;
          yield* updateRecord(repository, (record) => {
            const attempts =
              (record?.failure?.key === key ? (record.failure.attempts ?? 1) : 0) + 1;
            return {
              record: withUsage({
                ...(record ?? { repository: repository.repository, key, bases: [] }),
                checkedAt: at,
                failure: { key, at, message: error.message, attempts },
                sourceRoot: sourceAfterBuild(liveRoot(record?.sourceRoot), sourceRoot, "failed"),
              }),
            };
          }).pipe(Effect.ignore);
        }),
      ),
      Effect.mapError((cause) => new BaseUnavailable({ reason: "failed", cause })),
      // Not right after the fetch: the build's `git bundle` could still be reading the old packs.
      Effect.ensuring(vcs.repackAfterFetch(sourceRoot)),
    );
  });

  /** The build in flight for the checkout's repository, started now when there is none. */
  const buildOnce = Effect.fn("WorktreeForks.buildOnce")(function* (checkout: Checkout) {
    const key = checkout.repository.repository;
    const running = builds.get(key);
    if (running !== undefined) return running;
    const done = Deferred.makeUnsafe<ForkBase, BaseUnavailable>();
    builds.set(key, done);
    yield* settle(checkout).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => builds.delete(key)).pipe(Effect.andThen(Deferred.done(done, exit))),
      ),
      Effect.forkIn(scope),
    );
    return done;
  });

  const sourceForUse = Effect.fnUntraced(function* (record: ForkBaseRecord, checkout: Checkout) {
    if (record.sourceRoot === checkout.root) return record.sourceRoot;
    const saved = liveRoot(record.sourceRoot);
    if (saved !== undefined && !isTemporaryRoot(saved)) return saved;
    const main = yield* mainCheckout(checkout.root);
    if (!NodeFS.existsSync(main)) return record.sourceRoot;
    const failedWithoutSource = record.sourceRoot === undefined && record.failure !== null;
    return (saved !== undefined || failedWithoutSource) && isTemporaryRoot(main) ? saved : main;
  });

  const current: Bases["current"] = Effect.fn("WorktreeForks.currentBase")(
    function* (checkout, waitForFirst) {
      const key = keyOf(checkout.repository);
      let record = yield* readRecord(checkout.repository);
      const now = yield* Clock.currentTimeMillis;
      usedAt.set(checkout.repository.repository, now);
      if (record?.key === key) {
        const previous = record.sourceRoot;
        const sourceRoot = yield* sourceForUse(record, checkout);
        const changed = sourceRoot !== previous;
        // Usage can lag by an hour, but a replacement checkout should not inherit the old backoff.
        if (changed || record.lastUsedAt === undefined || now - record.lastUsedAt >= HOUR) {
          const updated = yield* updateRecord(checkout.repository, (latest) => {
            if (latest?.key !== key) return { record: null };
            const replace = changed && latest.sourceRoot === previous;
            return {
              record: withUsage(replace ? { ...latest, sourceRoot, failure: null } : latest),
            };
          }).pipe(Effect.orElseSucceed(() => null));
          record = updated?.record ?? record;
        }
      }
      const base = pickBase(record, key, now);
      const blocked = backingOff(record, key, now, host.baseRefreshMs);
      if (base !== null) {
        if (refreshDue(record, key, now, host.baseRefreshMs) && !blocked)
          yield* buildOnce(checkout);
        return base;
      }
      if (blocked) return yield* new BaseUnavailable({ reason: "failed" });
      const done = yield* buildOnce(checkout);
      if (!waitForFirst) return yield* new BaseUnavailable({ reason: "building" });
      return yield* Deferred.await(done);
    },
  );

  const hasBase: Bases["hasBase"] = Effect.fn("WorktreeForks.hasBase")(function* (checkout) {
    const record = yield* readRecord(checkout.repository);
    return pickBase(record, keyOf(checkout.repository), yield* Clock.currentTimeMillis) !== null;
  });

  const invalidate: Bases["invalidate"] = Effect.fn("WorktreeForks.invalidateBase")(
    function* (checkout, imageId) {
      const { repository } = checkout;
      const { record } = yield* updateRecord(repository, (latest) => ({
        record: withoutBase(latest, keyOf(repository), imageId),
      }));
      if (record === null) return;
      yield* Effect.logWarning("dropped a worktree fork base no copy can start from", {
        repository: repository.repository,
        platform: platform.kind,
        imageId,
      });
      yield* buildOnce(checkout);
      // The copy that found it broken runs locally at once instead of waiting on the delete.
      yield* deleteImage(imageId).pipe(Effect.forkIn(scope));
    },
    (effect) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("a broken worktree fork base could not be dropped", { cause }),
        ),
      ),
  );

  const refreshActive = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const repository of host.repositories.values()) {
      const key = keyOf(repository);
      const record = yield* readRecord(repository);
      const lastUsed = usedAt.get(repository.repository) ?? record?.lastUsedAt;
      const root = record?.sourceRoot;
      if (
        root !== undefined &&
        lastUsed !== undefined &&
        now - lastUsed < ACTIVE_WINDOW_MS &&
        NodeFS.existsSync(root) &&
        pickBase(record, key, now) !== null &&
        refreshDue(record, key, now, host.baseRefreshMs) &&
        !backingOff(record, key, now, host.baseRefreshMs)
      )
        yield* buildOnce(sourceCheckout(repository, root));
    }
  });

  const idle = Effect.suspend(() =>
    Effect.forEach([...builds.values()], (done) => Deferred.await(done).pipe(Effect.exit), {
      discard: true,
    }),
  );

  const kept = Effect.try({
    try: () => {
      const images = new Set<string>();
      for (const repository of host.repositories.values())
        for (const base of loadRecord(repository)?.bases ?? []) images.add(base.imageId);
      return images as ReadonlySet<string>;
    },
    catch: (cause) => new BaseDeleteFailed({ cause }),
  });

  return { current, hasBase, invalidate, refreshActive, idle, kept } satisfies Bases;
});
