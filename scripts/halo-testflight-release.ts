#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { makeHaloAsc, type HaloBuild } from "./halo-testflight-asc.ts";
import { archiveHaloNative, prepareHaloNative } from "./halo-testflight-native.ts";
import { readHaloUploadId, uploadHaloArchive, verifyHaloArchive } from "./halo-testflight.ts";
import { acquireDevRunnerLock } from "./lib/dev-runner-lock.ts";
import { loadRepoEnv } from "./lib/public-config.ts";

class HaloReleaseError extends Schema.TaggedError<
  HaloReleaseError,
  { readonly brand: unique symbol }
>()("HaloReleaseError", {
  message: Schema.String,
}) {}

const ReleaseVersion = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/));
const BuildNumber = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/));
const GitCommit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const ApplicationId = "6843146054";
const InternalGroup = "Halo Internal";
const StateFile = "release-state.json";
const ReceiptFile = "testflight-receipt.json";
const NotesFile = "What-to-Test-en-US.txt";

const Comparison = Schema.Struct({
  version: ReleaseVersion,
  buildNumber: BuildNumber,
  buildId: Schema.NonEmptyString,
  source: Schema.NullOr(GitCommit),
});
const ReleaseProgress = Schema.Union([
  Schema.TaggedStruct("reserved", {}),
  Schema.TaggedStruct("archived", { archiveHash: Schema.NonEmptyString }),
  Schema.TaggedStruct("uploading", { archiveHash: Schema.NonEmptyString }),
  Schema.TaggedStruct("uploadIdentified", {
    archiveHash: Schema.NonEmptyString,
    uploadId: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("buildIdentified", {
    archiveHash: Schema.NonEmptyString,
    uploadId: Schema.NonEmptyString,
    buildId: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("available", {
    archiveHash: Schema.NonEmptyString,
    uploadId: Schema.NonEmptyString,
    buildId: Schema.NonEmptyString,
  }),
]);
const CommonState = {
  version: ReleaseVersion,
  buildNumber: BuildNumber,
  source: GitCommit,
  previousBuild: Schema.NullOr(Comparison),
  notes: Schema.optionalKey(Schema.String),
};
const ReleaseState = Schema.Struct({ ...CommonState, progress: ReleaseProgress });
const LegacyReleaseState = Schema.Struct({
  ...CommonState,
  archiveHash: Schema.optionalKey(Schema.String),
  uploadStarted: Schema.Boolean,
  uploadId: Schema.optionalKey(Schema.String),
  buildId: Schema.optionalKey(Schema.String),
});
const decodeVersion = Schema.decodeUnknownEffect(ReleaseVersion);
const decodeBuildNumber = Schema.decodeUnknownEffect(BuildNumber);
const decodeCommit = Schema.decodeUnknownEffect(GitCommit);
const decodeStoredJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCurrentState = Schema.decodeUnknownEffect(ReleaseState);
const decodeLegacyState = Schema.decodeUnknownEffect(LegacyReleaseState);
export const decodeHaloReleaseState = Effect.fn("haloRelease.decodeState")(function* (
  text: string,
) {
  const decoded = yield* decodeStoredJson(text);
  if (typeof decoded === "object" && decoded !== null && "progress" in decoded) {
    return yield* decodeCurrentState(decoded);
  }
  const stored = yield* decodeLegacyState(decoded);
  const { archiveHash, uploadStarted, uploadId, buildId, ...common } = stored;
  if (
    (uploadStarted && !archiveHash) ||
    (!uploadStarted && (uploadId || buildId)) ||
    (buildId && !uploadId)
  ) {
    return yield* new HaloReleaseError({
      message: "The saved release contains inconsistent upload state.",
    });
  }
  if (uploadStarted && !common.notes)
    return yield* new HaloReleaseError({ message: "The saved upload has no What to Test notes." });
  let progress: typeof ReleaseProgress.Type;
  if (buildId && uploadId && archiveHash)
    progress = { _tag: "buildIdentified", archiveHash, uploadId, buildId };
  else if (uploadId && archiveHash) progress = { _tag: "uploadIdentified", archiveHash, uploadId };
  else if (uploadStarted && archiveHash) progress = { _tag: "uploading", archiveHash };
  else if (archiveHash) progress = { _tag: "archived", archiveHash };
  else progress = { _tag: "reserved" };
  return { ...common, progress };
});
const ReceiptSource = Schema.Struct({
  appId: Schema.Literal(ApplicationId),
  version: ReleaseVersion,
  buildNumber: BuildNumber,
  buildId: Schema.NonEmptyString,
  source: GitCommit,
});
const decodeReceiptSource = Schema.decodeUnknownEffect(Schema.fromJsonString(ReceiptSource));

export type HaloReleaseState = typeof ReleaseState.Type;
type State = HaloReleaseState;
const archiveHashOf = (state: State) =>
  "archiveHash" in state.progress ? state.progress.archiveHash : undefined;
const uploadIdOf = (state: State) =>
  "uploadId" in state.progress ? state.progress.uploadId : undefined;
const buildIdOf = (state: State) =>
  "buildId" in state.progress ? state.progress.buildId : undefined;
const uploadStarted = (state: State) => !["reserved", "archived"].includes(state.progress._tag);
interface AppleReleaseList {
  readonly builds: ReadonlyArray<HaloBuild>;
  readonly uploads: ReadonlyArray<{
    readonly version: string;
    readonly build: string;
    readonly state: string;
    readonly id: string;
  }>;
}

export function nextHaloBuildNumber(releases: AppleReleaseList, version: string) {
  let highest = 0n;
  for (const release of [...releases.builds, ...releases.uploads]) {
    if (release.version !== version || !/^[0-9]+$/.test(release.build)) continue;
    const build = BigInt(release.build);
    if (build > highest) highest = build;
  }
  return String(highest + 1n);
}

const releaseLabel = (state: State) => `${state.version} (${state.buildNumber})`;

interface FinishedBuild {
  readonly notesId: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly internalBuildState: string;
}

interface DeliveryOperations<Error, Context> {
  readonly releases: () => Effect.Effect<AppleReleaseList, Error, Context>;
  readonly save: (state: State) => Effect.Effect<void, Error, Context>;
  readonly upload: () => Effect.Effect<void, Error, Context>;
  readonly uploadEvidence: Effect.Effect<string | undefined, Error, Context>;
  readonly finish: (
    build: HaloBuild,
    notes: string,
  ) => Effect.Effect<FinishedBuild, Error, Context>;
  readonly wait: Effect.Effect<void, Error, Context>;
  readonly attemptLimit: number;
}

export const deliverHaloRelease = Effect.fn("haloRelease.deliver")(function* <Error, Context>(
  input: State,
  operations: DeliveryOperations<Error, Context>,
  retryUpload = false,
) {
  const archiveHash = archiveHashOf(input);
  if (!input.notes || !archiveHash) {
    return yield* new HaloReleaseError({
      message: "A verified archive and What to Test are required.",
    });
  }
  const target = { version: input.version, build: input.buildNumber };
  const matches = (release: { readonly version: string; readonly build: string }) =>
    release.version === target.version && release.build === target.build;
  let state = input;
  const recoverUpload = Effect.gen(function* () {
    if (state.progress._tag !== "uploading") return;
    const uploadId = yield* operations.uploadEvidence;
    if (uploadId) {
      state = {
        ...state,
        progress: { _tag: "uploadIdentified", archiveHash, uploadId },
      };
      yield* operations.save(state);
    }
  });

  yield* recoverUpload;
  let releases = yield* operations.releases();
  const existing = releases.builds.some(matches) || releases.uploads.some(matches);
  if (
    !uploadStarted(state) &&
    (existing || BigInt(state.buildNumber) < BigInt(nextHaloBuildNumber(releases, state.version)))
  ) {
    return yield* new HaloReleaseError({
      message: `Apple already advanced past the reservation for ${releaseLabel(state)}. Create a release with the next build number.`,
    });
  }
  if (retryUpload && (existing || !uploadStarted(state) || uploadIdOf(state) || buildIdOf(state))) {
    return yield* new HaloReleaseError({
      message:
        "An upload retry requires a previous unconfirmed attempt and no Apple upload or build.",
    });
  }
  let uploadFailure: Option.Option<Error> = Option.none();
  if (!uploadStarted(state) || retryUpload) {
    const started: State = { ...state, progress: { _tag: "uploading", archiveHash } };
    yield* operations.save(started);
    state = started;
    const uploaded = yield* Effect.result(operations.upload());
    if (uploaded._tag === "Failure") {
      uploadFailure = Option.some(uploaded.failure);
      yield* Console.warn("Xcode did not confirm the upload. Checking its delivery receipt.");
    }
    yield* recoverUpload;
    releases = yield* operations.releases();
  }

  if (!uploadIdOf(state)) {
    if (releases.builds.some(matches) || releases.uploads.some(matches)) {
      return yield* new HaloReleaseError({
        message:
          "Apple has a build that could not be matched to this archive’s Xcode delivery receipt.",
      });
    }
    if (Option.isSome(uploadFailure)) {
      return yield* Effect.fail(uploadFailure.value);
    }
    return yield* new HaloReleaseError({
      message: `Xcode’s upload.log contains no buildUploads ID for ${releaseLabel(state)}. Inspect upload.log and App Store Connect before running --retry-upload.`,
    });
  }

  let unexpectedUpload = false;
  for (let attempt = 0; attempt < operations.attemptLimit; attempt++) {
    yield* recoverUpload;
    const uploadId = uploadIdOf(state);
    const buildId = buildIdOf(state);
    const upload = uploadId
      ? releases.uploads.find((candidate) => matches(candidate) && candidate.id === uploadId)
      : undefined;
    const build = uploadId
      ? releases.builds.find((candidate) => matches(candidate) && candidate.uploadId === uploadId)
      : undefined;
    if (
      (!uploadId && (releases.builds.some(matches) || releases.uploads.some(matches))) ||
      (buildId && build && build.id !== buildId)
    ) {
      return yield* new HaloReleaseError({
        message:
          "Apple has a build that could not be matched to this archive’s Xcode delivery receipt.",
      });
    }
    unexpectedUpload = Boolean(
      uploadId &&
      !upload &&
      !build &&
      (releases.builds.some(matches) || releases.uploads.some(matches)),
    );
    if (!buildId && build && uploadId) {
      state = {
        ...state,
        progress: { _tag: "buildIdentified", archiveHash, uploadId, buildId: build.id },
      };
      yield* operations.save(state);
    }
    if (build?.processingState === "VALID" && uploadId) {
      if (build.audience !== "INTERNAL_ONLY") {
        return yield* new HaloReleaseError({
          message: "The received build is not internal-only.",
        });
      }
      const result = yield* operations.finish(build, input.notes);
      if (result.internalBuildState === "IN_BETA_TESTING") {
        state = {
          ...state,
          progress: { _tag: "available", archiveHash, uploadId, buildId: build.id },
        };
        yield* operations.save(state);
        return { state, build, result };
      }
    }
    if (
      (build && !["PROCESSING", "VALID"].includes(build.processingState)) ||
      (!build && upload && ["FAILED", "INVALID"].includes(upload.state))
    ) {
      return yield* new HaloReleaseError({
        message: `Apple rejected ${releaseLabel(state)}. Inspect its build status in App Store Connect.`,
      });
    }
    if (attempt + 1 < operations.attemptLimit) {
      yield* operations.wait;
      releases = yield* operations.releases();
    }
  }
  return yield* new HaloReleaseError({
    message: unexpectedUpload
      ? `Apple shows another upload for ${releaseLabel(state)}. The recorded Xcode delivery is not visible.`
      : `Apple has not made ${releaseLabel(state)} available. Resume build ${state.buildNumber} to check again.`,
  });
});

const atomicWrite = Effect.fn("haloRelease.atomicWrite")(function* (file: string, value: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.makeTempFileScoped({
    directory: path.dirname(file),
    prefix: ".halo-release-",
  });
  yield* fs.writeFileString(temp, value);
  yield* fs.rename(temp, file);
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const git = Effect.fn("haloRelease.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("git", [...args], { cwd, stderr: "inherit" }),
  );
  const text = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
  const code = yield* child.exitCode;
  if (code !== 0) {
    return yield* new HaloReleaseError({ message: `git ${args[0]} failed (exit ${code}).` });
  }
  return text;
}, Effect.scoped);

const resolveCommit = Effect.fn("haloRelease.resolveCommit")(function* (
  repoRoot: string,
  ref: string,
) {
  const commit = (yield* git(repoRoot, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ])).trim();
  return yield* decodeCommit(commit);
});

const PodLockPath = "apps/mobile/native/ios/Podfile.lock";

/** Commits and pushes a pod lock that drifted from `source`; only a clean main checkout of origin's main qualifies. */
export const commitPodLock = Effect.fn("haloRelease.commitPodLock")(function* (
  repoRoot: string,
  source: string,
  lock: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const branch = (yield* git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
    Effect.orElseSucceed(() => ""),
  )).trim();
  yield* git(repoRoot, ["fetch", "--quiet", "--no-tags", "origin", "main"]);
  const head = yield* resolveCommit(repoRoot, "HEAD");
  const remote = yield* resolveCommit(repoRoot, "FETCH_HEAD");
  const dirty = (yield* git(repoRoot, ["status", "--porcelain"])).trim();
  if (branch !== "main" || head !== source || remote !== source || dirty !== "") {
    return yield* new HaloReleaseError({
      message: `The native pods changed since ${PodLockPath} was committed. Release from a clean main checkout that matches origin to commit the new lock automatically.`,
    });
  }
  yield* fs.writeFileString(path.join(repoRoot, PodLockPath), lock);
  yield* git(repoRoot, [
    "commit",
    "--quiet",
    "-m",
    "fix(mobile): update the iOS pod lock",
    "--",
    PodLockPath,
  ]);
  yield* git(repoRoot, ["push", "--quiet", "origin", "HEAD:main"]);
  const updated = yield* resolveCommit(repoRoot, "HEAD");
  yield* Console.log(`Committed and pushed the updated pod lock as ${updated}.`);
  return updated;
});

const compareUploadedDatesDesc = (a: string, b: string) => {
  const timeA = Date.parse(a);
  const timeB = Date.parse(b);
  const finiteA = Number.isFinite(timeA);
  const finiteB = Number.isFinite(timeB);
  if (finiteA && finiteB) {
    if (timeB !== timeA) return timeB - timeA;
    return b.localeCompare(a);
  }
  if (finiteA !== finiteB) return finiteB ? 1 : -1;
  return b.localeCompare(a);
};

export const findComparison = Effect.fn("haloRelease.findComparison")(function* (
  repoRoot: string,
  buildRoot: string,
  builds: ReadonlyArray<HaloBuild>,
) {
  const prior = builds
    .filter((build) => build.distributed)
    .toSorted((a, b) => compareUploadedDatesDesc(a.uploadedDate, b.uploadedDate))[0];
  if (!prior) return null;
  yield* decodeVersion(prior.version);
  yield* decodeBuildNumber(prior.build);
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const receiptPath = path.join(
    buildRoot,
    `halo-testflight-${prior.version}-${prior.build}`,
    ReceiptFile,
  );
  const receipt = yield* fs
    .readFileString(receiptPath)
    .pipe(Effect.flatMap(decodeReceiptSource), Effect.option);
  const source =
    Option.isSome(receipt) &&
    receipt.value.buildId === prior.id &&
    receipt.value.version === prior.version &&
    receipt.value.buildNumber === prior.build
      ? yield* resolveCommit(repoRoot, receipt.value.source).pipe(Effect.orElseSucceed(() => null))
      : null;
  return { version: prior.version, buildNumber: prior.build, buildId: prior.id, source };
});

const setupRelease = Effect.fn("haloRelease.setup")(function* (input: {
  repoRoot: string;
  buildRoot: string;
  version: string;
  requestedBuild?: string | undefined;
  resume?: string | undefined;
  sourceRef?: string | undefined;
  upload: boolean;
  asc?: Effect.Success<typeof makeHaloAsc> | undefined;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const directoryFor = (build: string) =>
    path.join(input.buildRoot, `halo-testflight-${input.version}-${build}`);
  if (input.resume) {
    const file = path.join(directoryFor(input.resume), StateFile);
    const state = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeHaloReleaseState));
    if (
      state.version !== input.version ||
      state.buildNumber !== input.resume ||
      (input.sourceRef && state.source !== (yield* resolveCommit(input.repoRoot, input.sourceRef)))
    ) {
      return yield* new HaloReleaseError({
        message: "The requested release does not match the saved state.",
      });
    }
    yield* atomicWrite(file, json(state));
    return state;
  }
  const source = yield* resolveCommit(input.repoRoot, input.sourceRef ?? "HEAD");
  const releases = input.asc ? yield* input.asc.listReleases() : { builds: [], uploads: [] };
  if (
    input.requestedBuild &&
    input.upload &&
    input.requestedBuild !== nextHaloBuildNumber(releases, input.version)
  ) {
    return yield* new HaloReleaseError({
      message: "Use Apple's next available build number for upload.",
    });
  }
  const number = input.requestedBuild ?? nextHaloBuildNumber(releases, input.version);
  const directory = directoryFor(number);
  if (yield* fs.exists(directory)) {
    return yield* new HaloReleaseError({
      message: `Release directory already exists. Use --resume ${number}.`,
    });
  }
  const previousBuild = yield* findComparison(input.repoRoot, input.buildRoot, releases.builds);
  const state: State = {
    source,
    version: input.version,
    buildNumber: number,
    previousBuild,
    progress: { _tag: "reserved" },
  };
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* atomicWrite(path.join(directory, StateFile), json(state));
  return state;
});

const writeComparison = Effect.fn("haloRelease.writeComparison")(function* (
  repoRoot: string,
  releaseDir: string,
  source: string,
  previous: State["previousBuild"],
) {
  const path = yield* Path.Path;
  const diffPath = path.join(releaseDir, "previous-testflight.diff");
  if (!previous?.source) {
    const unavailable = "No verified prior TestFlight source receipt. Comparison unavailable.";
    yield* atomicWrite(diffPath, `# ${unavailable}\n`);
    yield* Console.warn(unavailable);
    return;
  }
  const diff = yield* git(repoRoot, [
    "diff",
    "--no-ext-diff",
    "--no-color",
    previous.source,
    source,
    "--",
  ]);
  yield* atomicWrite(diffPath, diff);
  yield* Console.log(
    `Compared TestFlight ${previous.version} (${previous.buildNumber}) ${previous.source} with ${source}.\n${diffPath}`,
  );
});

const testAreas = [
  {
    files: [
      "apps/mobile/src/lib/threadActivity.ts",
      "apps/mobile/src/features/threads/ThreadFeed.tsx",
      "apps/mobile/src/features/threads/pending-thread-feed.ts",
    ],
    step: "Run a tool-heavy turn. Confirm progress messages stay visible and routine work stays grouped. Expand an activity group and inspect a command’s output.",
  },
  {
    files: [
      "apps/mobile/src/features/threads/ModelPresetRail.tsx",
      "apps/mobile/src/features/threads/model-preset-switcher.ts",
      "apps/mobile/src/lib/modelPresets.ts",
    ],
    step: "Open the model rail, tap a preset dot, and drag to another preset. Confirm the rail stays open to preview and tapping outside applies the last preview.",
  },
  {
    files: [
      "apps/mobile/push/watcher-core.mjs",
      "apps/mobile/push/watcher.mjs",
      "apps/mobile/push/worker.mjs",
    ],
    step: "With notifications enabled, background Halo and finish a turn. Tap its alert and confirm it opens the right chat.",
  },
  {
    files: ["apps/mobile/assets/halo/icon.png", "apps/mobile/assets/halo/ios-tinted.png"],
    step: "Check the updated Halo icon on the Home Screen in both default and tinted appearance.",
  },
  {
    files: ["apps/mobile/src/features/usage/UsageRouteScreen.tsx"],
    step: "Open Usage and switch between Tokens and Limits. Pull to refresh and confirm that the connected providers appear.",
  },
];
const isAppSource =
  /^(apps\/mobile\/|packages\/(client-runtime|contracts|shared)\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|patches\/)/;
const isTestOrDocumentation = /(^|\/)(__tests__|fixtures)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.md$/;

export function generateHaloTestNotes(files: ReadonlyArray<string> | undefined) {
  if (!files) return;
  const changed = new Set(
    files.filter((file) => isAppSource.test(file) && !isTestOrDocumentation.test(file)),
  );
  const steps: string[] = [];
  for (const area of testAreas) {
    const matched = area.files.map((file) => changed.delete(file));
    if (matched.some(Boolean)) steps.push(area.step);
  }
  if (changed.size !== 0) return;
  if (steps.length === 0) {
    steps.push(
      "Install this build in TestFlight and launch Halo. Open an existing chat and send a message. Confirm the reply appears.",
    );
  }
  return steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
}

const defaultNotes = Effect.fn("haloRelease.defaultNotes")(function* (
  repoRoot: string,
  state: State,
) {
  if (state.previousBuild?.source) {
    const files = (yield* git(repoRoot, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      state.previousBuild.source,
      state.source,
      "--",
    ])).split("\0");
    const notes = generateHaloTestNotes(files);
    if (notes) return notes;
  }
  return yield* new HaloReleaseError({
    message:
      "This source comparison needs specific What to Test steps. Pass verified candidate steps with --notes-file.",
  });
});

const getArchiveHash = Effect.fn("haloRelease.getArchiveHash")(function* (app: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const details = yield* spawner.string(
    ChildProcess.make("/usr/bin/codesign", ["--display", "--verbose=4", app]),
    { includeStderr: true },
  );
  const hash = /^CDHash=([a-f0-9]+)$/m.exec(details)?.[1];
  if (!hash)
    return yield* new HaloReleaseError({ message: "The archive has no signed code hash." });
  return hash;
});

const release = Command.make(
  "halo-testflight-release",
  {
    version: Flag.String("app-version").pipe(Flag.withSchema(ReleaseVersion)),
    source: Flag.String("source").pipe(Flag.optional),
    build: Flag.String("build").pipe(Flag.withSchema(BuildNumber), Flag.optional),
    resume: Flag.String("resume").pipe(Flag.withSchema(BuildNumber), Flag.optional),
    notes: Flag.File("notes-file", { mustExist: true }).pipe(Flag.optional),
    compareOnly: Flag.Boolean("compare-only").pipe(Flag.withDefault(false)),
    check: Flag.Boolean("check").pipe(Flag.withDefault(false)),
    upload: Flag.Boolean("upload").pipe(Flag.withDefault(false)),
    retryUpload: Flag.Boolean("retry-upload").pipe(Flag.withDefault(false)),
  },
  Effect.fn("haloRelease.run")(function* (options) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const repoRoot = yield* fs.realPath(yield* path.fromFileUrl(new URL("..", import.meta.url)));
    const buildRoot = path.join(repoRoot, "apps", "mobile", "build");
    const cacheOverride = yield* Config.option(Config.String("HALO_TESTFLIGHT_CACHE_DIR"));
    const home = yield* Config.String("HOME");
    const cache = Option.getOrElse(cacheOverride, () =>
      path.join(home, "Library", "Caches", "com.columbuslabs.halo-testflight"),
    );
    yield* fs.makeDirectory(cache, { recursive: true });
    const cacheRoot = yield* fs.realPath(cache);
    const requestedBuild = Option.getOrUndefined(options.build);
    const resume = Option.getOrUndefined(options.resume);
    const sourceRef = Option.getOrUndefined(options.source);
    const notesPath = Option.getOrUndefined(options.notes);
    if (
      (resume && requestedBuild) ||
      (options.check && options.compareOnly) ||
      (options.upload && (options.check || options.compareOnly)) ||
      (options.retryUpload && (!resume || !options.upload))
    ) {
      return yield* new HaloReleaseError({
        message: "Invalid combination of TestFlight release flags.",
      });
    }
    yield* acquireDevRunnerLock(cacheRoot, "Halo TestFlight").pipe(
      Effect.mapError(
        () =>
          new HaloReleaseError({
            message: `Could not acquire the Halo release lock at ${cacheRoot}.`,
          }),
      ),
    );

    const needsApple = options.upload || options.compareOnly || (!resume && !requestedBuild);
    const asc = needsApple ? yield* makeHaloAsc : undefined;
    if (asc) yield* asc.verifyIdentity();

    const releaseDirFor = (build: string) =>
      path.join(buildRoot, `halo-testflight-${options.version}-${build}`);
    let state = yield* setupRelease({
      repoRoot,
      buildRoot,
      version: options.version,
      requestedBuild,
      resume,
      sourceRef,
      upload: options.upload,
      asc,
    });

    const releaseDir = releaseDirFor(state.buildNumber);
    const save = (next: State) => atomicWrite(path.join(releaseDir, StateFile), json(next));
    yield* Console.log(
      `Halo ${releaseLabel(state)} from ${state.source}. Resume with --app-version ${state.version} --resume ${state.buildNumber}.`,
    );
    if (asc && resume && options.upload && !uploadStarted(state)) {
      const current = yield* asc.listReleases();
      const next = nextHaloBuildNumber(current, state.version);
      if (BigInt(state.buildNumber) < BigInt(next)) {
        return yield* new HaloReleaseError({
          message: `Apple moved past the reservation for ${releaseLabel(state)}. Create a release with the next build number.`,
        });
      }
      const previous = yield* findComparison(repoRoot, buildRoot, current.builds);
      if (
        previous?.buildId !== state.previousBuild?.buildId ||
        previous?.source !== state.previousBuild?.source
      ) {
        state = {
          version: state.version,
          buildNumber: state.buildNumber,
          source: state.source,
          previousBuild: previous,
          progress: state.progress,
        };
        yield* save(state);
        yield* writeComparison(repoRoot, releaseDir, state.source, previous);
        return yield* new HaloReleaseError({
          message:
            "The previous TestFlight build changed. Refresh What to Test from the updated comparison.",
        });
      }
    }
    if (options.compareOnly || !archiveHashOf(state)) {
      yield* writeComparison(repoRoot, releaseDir, state.source, state.previousBuild);
    }
    if (options.compareOnly) return;

    if (notesPath) {
      const notes = (yield* fs.readFileString(notesPath)).trim();
      if (!notes || (uploadStarted(state) && state.notes !== notes)) {
        return yield* new HaloReleaseError({
          message: "What to Test must be nonempty and match any notes already submitted.",
        });
      }
      state = { ...state, notes };
      yield* save(state);
    }
    if (options.upload && !state.notes && !uploadStarted(state)) {
      state = { ...state, notes: yield* defaultNotes(repoRoot, state) };
      yield* save(state);
    }
    if (state.notes) yield* atomicWrite(path.join(releaseDir, NotesFile), `${state.notes}\n`);

    const native = {
      repoRoot,
      cacheRoot,
      releaseDir,
      source: state.source,
      version: state.version,
      build: state.buildNumber,
    };
    if (options.check) return yield* prepareHaloNative(native);

    const archive = path.join(releaseDir, "Halo.xcarchive");
    const exportOptions = path.join(releaseDir, "ExportOptions.plist");
    const artifact = { archive, version: state.version, build: state.buildNumber, exportOptions };
    if (!options.upload || !uploadStarted(state) || options.retryUpload) {
      const verified = archiveHashOf(state)
        ? yield* verifyHaloArchive(artifact)
        : yield* archiveHaloNative(native).pipe(
            Effect.catchTags({
              HaloPodLockChangedError: (changed) =>
                Effect.gen(function* () {
                  const source = yield* commitPodLock(repoRoot, state.source, changed.lock);
                  state = { ...state, source };
                  yield* save(state);
                  yield* writeComparison(repoRoot, releaseDir, source, state.previousBuild);
                  return yield* archiveHaloNative({ ...native, source });
                }),
            }),
          );
      const hash = yield* getArchiveHash(verified.app);
      if (archiveHashOf(state) && archiveHashOf(state) !== hash) {
        return yield* new HaloReleaseError({
          message: "The signed archive no longer matches the saved release.",
        });
      }
      if (!archiveHashOf(state)) {
        state = { ...state, progress: { _tag: "archived", archiveHash: hash } };
        yield* save(state);
      }
      yield* Console.log(`Verified signed archive ${archive}`);
    }
    if (!options.upload || !asc) return;

    const uploadLog = path.join(releaseDir, "upload.log");
    const delivery = {
      uploadEvidence: readHaloUploadId(uploadLog),
      releases: () => asc.listReleases(state.version),
      save,
      upload: () =>
        uploadHaloArchive({
          ...artifact,
          exportPath: path.join(releaseDir, "export"),
          log: uploadLog,
        }),
      finish: asc.finishBuild,
      wait: Effect.sleep("15 seconds"),
      attemptLimit: 40,
    };
    type DeliveryEffect =
      | ReturnType<(typeof delivery)["releases" | "save" | "upload" | "finish"]>
      | (typeof delivery)["uploadEvidence"];
    const finished = yield* deliverHaloRelease<
      Effect.Error<DeliveryEffect>,
      Effect.Services<DeliveryEffect>
    >(state, delivery, options.retryUpload);
    yield* atomicWrite(
      path.join(releaseDir, ReceiptFile),
      json({
        appId: ApplicationId,
        appName: "Halo Remote Client",
        bundleId: "com.columbuslabs.halo",
        version: finished.state.version,
        buildNumber: finished.state.buildNumber,
        source: finished.state.source,
        archive,
        archiveHash: archiveHashOf(finished.state),
        priorBuild: finished.state.previousBuild,
        buildId: finished.build.id,
        uploadId: uploadIdOf(finished.state),
        processingState: finished.build.processingState,
        audience: finished.build.audience,
        uploadedDate: finished.build.uploadedDate,
        group: { id: finished.result.groupId, name: finished.result.groupName },
        notes: { id: finished.result.notesId, locale: "en-US", whatsNew: finished.state.notes },
        internalBuildState: finished.result.internalBuildState,
      }),
    );
    yield* Console.log(
      `Halo ${releaseLabel(finished.state)} is available in ${InternalGroup}. What to Test verified.`,
    );
  }, Effect.scoped),
);

const AscKeys = ["HALO_ASC_KEY_PATH", "HALO_ASC_KEY_ID", "HALO_ASC_ISSUER_ID"] as const;

if (import.meta.main) {
  // The shell wins; otherwise read the App Store Connect key from the git-ignored repo .env files.
  const repoEnv = loadRepoEnv({ baseEnv: {} });
  const ascFallback = Object.fromEntries(AscKeys.map((key) => [key, repoEnv[key]]));
  Command.run(release, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord(ascFallback)),
      ),
    ),
    NodeRuntime.runMain,
  );
}
