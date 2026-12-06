import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import {
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  CLI_RELEASES_PAGE_URL,
  type CliArchivePlatformKey,
  isCliReleaseAssetUrl,
  parseChecksums,
} from "@l3tools/shared/cliRelease";

import * as HostProcess from "@l3tools/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";
import { windowsPowerShellPath } from "@l3tools/shared/windowsSystem";
import { isExactServiceVersion, parseServiceState, SERVICE_STATE_FILE } from "./serviceProtocol.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";
import {
  restoreHeldRuntimes,
  restoreInterruptedRuntimeSwaps,
  RUNTIME_SWAP_HOLDER_PREFIX,
} from "./runtimeSwap.ts";

const PINNED_RUNTIME_DIR = "runtime";
const PINNED_RUNTIME_INSTALL_TIMEOUT = Duration.minutes(10);
const PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT = Duration.minutes(1);
const PINNED_RUNTIME_ARCHIVE_FILE = "l3-runtime-archive";
/** Which verified archive a runtime came from; a sentinel alone may predate pinned downloads. */
export const PINNED_RUNTIME_PROVENANCE_FILE = ".provenance";
const PinnedRuntimeProvenance = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String, sha256: Schema.String }),
);
const decodeProvenance = Schema.decodeUnknownEffect(PinnedRuntimeProvenance);
const encodeProvenance = Schema.encodeEffect(PinnedRuntimeProvenance);
// Separate layers share one install lock across this process.
const pinnedRuntimeInstallLock = Semaphore.makeUnsafe(1);

export interface PinnedRuntimePaths {
  readonly versionDir: string;
  readonly entryPath: string;
  readonly sentinelPath: string;
}

export function pinnedRuntimeCommand(paths: PinnedRuntimePaths): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} {
  return { command: paths.entryPath, args: [] };
}

export function pinnedRuntimeVersionsDir(path: Path.Path, baseDir: string): string {
  return path.join(baseDir, PINNED_RUNTIME_DIR, "versions");
}

export function pinnedRuntimePaths(
  path: Path.Path,
  baseDir: string,
  version: string,
  platform: NodeJS.Platform,
): PinnedRuntimePaths {
  const versionDir = path.join(pinnedRuntimeVersionsDir(path, baseDir), version);
  return {
    versionDir,
    entryPath: path.join(versionDir, platform === "win32" ? "l3.exe" : "l3"),
    sentinelPath: path.join(versionDir, ".install-complete"),
  };
}

export class PinnedRuntimeInstallError extends Schema.TaggedError<PinnedRuntimeInstallError>()(
  "PinnedRuntimeInstallError",
  {
    step: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.optional(Schema.Number),
    httpStatus: Schema.optional(Schema.Number),
    downloadHost: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.exitCode === undefined
      ? `Pinned runtime install failed while ${this.step}.`
      : `Pinned runtime install failed while ${this.step} (exit code ${this.exitCode}).`;
  }
}

export class PinnedRuntimePreflightBlockedError extends Schema.TaggedError<PinnedRuntimePreflightBlockedError>()(
  "PinnedRuntimePreflightBlockedError",
  {
    version: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type PinnedRuntimeProgress =
  | { readonly stage: "download"; readonly received: number; readonly total: number | undefined }
  | { readonly stage: "verify" | "extract" | "validate" | "cached" };

/** Tar writes the executable before native packages; only a validated install gets a sentinel. */

interface PinnedRuntimeInstallInput {
  readonly baseDir: string;
  readonly version: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly validate: (
    paths: PinnedRuntimePaths,
  ) => Effect.Effect<void, PinnedRuntimeInstallError | PinnedRuntimePreflightBlockedError>;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly httpClient: HttpClient.HttpClient;
  /**
   * The executable this process runs, if any. A cached runtime that is this very executable is
   * reused as is; any other must record the archive the release's SHA256SUMS lists.
   */
  readonly runningExecutable?: string | undefined;
  readonly onProgress?: (progress: PinnedRuntimeProgress) => void;
}

// GitHub release downloads intermittently answer 5xx during incidents; a retry usually lands.
const DOWNLOAD_RETRY = { times: 3, schedule: Schedule.exponential("2 seconds") } as const;

const isTransientDownloadFailure = (
  error: HttpClientError.HttpClientError | Cause.TimeoutError,
): boolean => {
  // A slow link stalls past the bound and then recovers; the retry resumes from the bytes held.
  if (error._tag === "TimeoutError") return true;
  // Body bytes are read raw, so a DecodeError is a body that failed after the host answered.
  if (error.reason._tag === "DecodeError") return true;
  const status = error.response?.status;
  return status !== undefined && (status >= 500 || status === 429 || status === 408);
};

const CONTENT_RANGE = /^bytes (\d+)-\d+\/(\d+|\*)$/;

const concatChunks = (chunks: ReadonlyArray<Uint8Array>, length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const MAX_RELEASE_REDIRECTS = 5;

/** Follows redirects itself, so every hop, not only the first URL, stays on GitHub's release hosts. */
const releaseAssetClient = (httpClient: HttpClient.HttpClient) =>
  httpClient.pipe(
    HttpClient.transform((response, request) =>
      isCliReleaseAssetUrl(request.url)
        ? response
        : Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.InvalidUrlError({
                request,
                description: "l3 release downloads only follow GitHub release hosts",
              }),
            }),
          ),
    ),
    HttpClient.followRedirects(MAX_RELEASE_REDIRECTS),
    HttpClient.transformResponse(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  );

const fetchReleaseAsset = Effect.fn("cloud.pinned_runtime.fetch_release_asset")(function* (
  httpClient: HttpClient.HttpClient,
  url: string,
  step: string,
  // Only a digest-checked asset resumes; anything else restarts at byte 0 on each retry.
  resume: boolean,
  onProgress?: (progress: PinnedRuntimeProgress) => void,
) {
  const client = releaseAssetClient(httpClient);
  // Bytes from earlier attempts outlive the retry so a stalled download resumes with Range.
  let chunks: Array<Uint8Array> = [];
  let received = 0;
  // Bound stalls while holding the install lock, but allow transfers that keep
  // receiving bytes to finish regardless of their total duration.
  return yield* Effect.suspend(() => {
    if (!resume) {
      chunks = [];
      received = 0;
    }
    let request = HttpClientRequest.get(url);
    if (received > 0) {
      request = HttpClientRequest.setHeader(request, "range", `bytes=${received}-`);
    }
    return client.execute(request);
  }).pipe(
    // A resume answered 416 has nothing after the held bytes to send; the archive
    // checksum decides whether they are the whole file.
    Effect.filterOrElse(
      (response) => received > 0 && response.status === 416,
      HttpClientResponse.filterStatusOk,
    ),
    Effect.timeout(PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT),
    Effect.flatMap(
      Effect.fn(function* (response) {
        if (response.status === 416) return concatChunks(chunks, received);
        const contentRange =
          response.status === 206
            ? CONTENT_RANGE.exec(response.headers["content-range"] ?? "")
            : null;
        if (response.status === 206 && Number(contentRange?.[1]) !== received) {
          chunks = [];
          received = 0;
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "partial content does not resume the bytes already received",
            }),
          });
        }
        if (contentRange === null) {
          chunks = [];
          received = 0;
        }
        const length = Number(
          contentRange === null ? response.headers["content-length"] : contentRange[2],
        );
        const total = Number.isFinite(length) && length > 0 ? length : undefined;
        onProgress?.({ stage: "download", received, total });
        const attemptStart = received;
        yield* response.stream.pipe(
          Stream.timeoutOrElse({
            duration: PINNED_RUNTIME_DOWNLOAD_STALL_TIMEOUT,
            orElse: () => Stream.fail(new Cause.TimeoutError()),
          }),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              chunks.push(chunk);
              received += chunk.byteLength;
              onProgress?.({ stage: "download", received, total });
            }),
          ),
        );
        // A server may end a 206 before the declared total; a retry asks for the rest.
        if (
          resume &&
          contentRange !== null &&
          total !== undefined &&
          received > attemptStart &&
          received < total
        ) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "partial content ended before the declared total",
            }),
          });
        }
        if (total === undefined && received > 0) {
          onProgress?.({ stage: "download", received, total: received });
        }
        return concatChunks(chunks, received);
      }),
    ),
    Effect.retry({ ...DOWNLOAD_RETRY, while: isTransientDownloadFailure }),
    Effect.mapError(
      (cause) =>
        new PinnedRuntimeInstallError({
          step: cause._tag === "TimeoutError" ? `${step} (timed out)` : step,
          httpStatus:
            HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
              ? cause.reason.response.status
              : undefined,
          downloadHost: URL.parse(
            HttpClientError.isHttpClientError(cause) ? cause.request.url : url,
          )?.host,
          cause,
        }),
    ),
  );
});

const downloadArchive = Effect.fn("cloud.pinned_runtime.download_archive")(function* (
  input: PinnedRuntimeInstallInput,
) {
  const platformKey = cliArchivePlatformKey(input.platform, input.arch);
  if (platformKey === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `selecting a l3 release archive for ${input.platform}-${input.arch}`,
    });
  }
  input.onProgress?.({ stage: "download", received: 0, total: undefined });
  const { fileName, expected } = yield* publishedArchive(input, platformKey);
  const url = cliReleaseAssetUrl(input.version, fileName);
  const archive = yield* fetchReleaseAsset(
    input.httpClient,
    url,
    "downloading the l3 release archive",
    true,
    input.onProgress,
  );
  input.onProgress?.({ stage: "verify" });
  const digest = yield* Effect.tryPromise({
    try: () => crypto.subtle.digest("SHA-256", archive),
    catch: (cause) =>
      new PinnedRuntimeInstallError({ step: "verifying the l3 release archive", cause }),
  });
  if (Hex.encode(new Uint8Array(digest)) !== expected) {
    return yield* new PinnedRuntimeInstallError({
      step: "verifying the l3 release archive checksum",
    });
  }
  return { archive, provenance: { url, sha256: expected } };
});

const isAbsoluteArchivePath = (member: string): boolean => /^(?:\/|[A-Za-z]:)/.test(member);

/** An archive member tar could write outside the staging directory. */
const isUnsafeArchiveMember = (member: string): boolean =>
  isAbsoluteArchivePath(member) || member.split("/").includes("..");

// Release archives are POSIX; a backslash is a separator only to some readers.
const archivePathParts = (member: string) =>
  member.split("/").filter((part) => part !== "" && part !== ".");

/** Names the installer writes at the runtime root; an archive must not supply them. */
const RESERVED_RUNTIME_NAMES: ReadonlySet<string> = new Set([
  ".install-complete",
  PINNED_RUNTIME_PROVENANCE_FILE,
  PINNED_RUNTIME_ARCHIVE_FILE,
]);

/**
 * Whether a link in `directory` (its parts below the staging root) stays inside. A `..` after a
 * name may climb out of another link, where the kernel and text resolution disagree, so `..` may
 * only lead.
 */
const linkStaysInside = (directory: ReadonlyArray<string>, target: string): boolean => {
  if (isAbsoluteArchivePath(target) || target.includes("\\")) return false;
  const parts = [...directory];
  let descended = false;
  for (const part of archivePathParts(target)) {
    if (part !== "..") {
      descended = true;
      parts.push(part);
    } else if (descended || parts.pop() === undefined) {
      return false;
    }
  }
  return parts.length > 0;
};

/**
 * Why an archive is unsafe to extract, from `tar -tf` (names) and `tar -tvf` (types and link
 * targets), which list the same members in the same order and spelling.
 */
const unsafeArchiveListing = (
  names: ReadonlyArray<string>,
  verbose: ReadonlyArray<string>,
): string | undefined => {
  if (names.length !== verbose.length) return "its listings disagree";
  for (const [index, name] of names.entries()) {
    if (name.includes("\\")) return `${name} is not a POSIX path`;
    if (isUnsafeArchiveMember(name)) return `${name} leaves its directory`;
    const parts = archivePathParts(name);
    // Within the stem directory tar strips, or at the root if `.` counts as that stem.
    if (parts.length <= 2 && RESERVED_RUNTIME_NAMES.has(parts.at(-1) ?? "")) {
      return `${parts.at(-1)} is reserved`;
    }
    const line = verbose[index] ?? "";
    const type = line[0];
    if (type === "-" || type === "d") continue;
    if (type !== "l") return `${name} is not a file, directory, or symlink`;
    const marker = ` ${name} -> `;
    const at = line.indexOf(marker);
    // Below the stem directory tar strips.
    const directory = parts.slice(1, -1);
    if (at === -1 || !linkStaysInside(directory, line.slice(at + marker.length))) {
      return `${name} links outside it`;
    }
  }
  return undefined;
};

const listingLines = (stdout: string) => stdout.split(/\r?\n/).filter((line) => line.length > 0);

const isInside = (path: Path.Path, root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

const runTar = Effect.fn("cloud.pinned_runtime.run_tar")(function* (
  input: PinnedRuntimeInstallInput,
  args: ReadonlyArray<string>,
  step: string,
) {
  return yield* input.runner
    .run({
      command: cliArchiveTarCommand(input.platform, process.env),
      args,
      timeout: PINNED_RUNTIME_INSTALL_TIMEOUT,
    })
    .pipe(
      Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })),
      Effect.filterOrFail(
        (result) => result.code === 0,
        (result) =>
          new PinnedRuntimeInstallError({
            step,
            exitCode: Number(result.code),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
      ),
    );
});

/**
 * The listing already refused escapes; this checks what tar actually wrote. Only files,
 * directories, and links that stay inside are allowed, never hardlinks, and the entrypoint must be
 * a real executable inside it before anything runs it.
 */
const checkExtractedRuntime = Effect.fn("cloud.pinned_runtime.check_extracted")(function* (
  input: PinnedRuntimeInstallInput,
  stagingDir: string,
  entryPath: string,
  /** Reserved names the installer itself has written by now. */
  recorded: ReadonlySet<string>,
) {
  const { fs, path } = input;
  const unsafe = (step: string) => new PinnedRuntimeInstallError({ step });
  const realStaging = yield* fs.realPath(stagingDir);
  // Walked by hand: a recursive readDirectory follows directory links and loops on a cycle.
  const check = (
    directory: string,
  ): Effect.Effect<void, PinnedRuntimeInstallError | PlatformError> =>
    fs.readDirectory(directory).pipe(
      Effect.flatMap((names) =>
        Effect.forEach(
          names,
          Effect.fnUntraced(function* (name) {
            const entryFile = path.join(directory, name);
            const entry = path.relative(stagingDir, entryFile);
            if (
              directory === stagingDir &&
              RESERVED_RUNTIME_NAMES.has(name) &&
              !recorded.has(name)
            ) {
              return yield* unsafe(`checking the l3 release archive (${name} is reserved)`);
            }
            const info = yield* fs.lstat(entryFile);
            const hardlinked = info.type === "File" && Option.getOrElse(info.nlink, () => 1n) > 1n;
            if (
              hardlinked ||
              (info.type !== "File" && info.type !== "Directory" && info.type !== "SymbolicLink")
            ) {
              return yield* unsafe(
                `checking the l3 release archive (${entry} is not a file, directory, or symlink)`,
              );
            }
            if (info.type === "Directory") return yield* check(entryFile);
            if (info.type !== "SymbolicLink") return;
            // Node's realpath resolves `..` as text, so links are checked one at a time instead.
            const linkDirectory = path
              .relative(stagingDir, directory)
              .split(path.sep)
              .filter((part) => part !== "");
            if (!linkStaysInside(linkDirectory, yield* fs.readLink(entryFile))) {
              return yield* unsafe(`checking the l3 release archive (${entry} links outside it)`);
            }
          }),
          { concurrency: 16, discard: true },
        ),
      ),
    );
  yield* check(stagingDir);
  const entry = yield* fs.lstat(entryPath);
  if (
    entry.type !== "File" ||
    (input.platform !== "win32" && (entry.mode & 0o111) === 0) ||
    !isInside(path, realStaging, yield* fs.realPath(entryPath))
  ) {
    return yield* unsafe("checking the l3 release archive (its l3 is not an executable file)");
  }
});

const installFromArchive = Effect.fn("cloud.pinned_runtime.install_archive")(function* (
  input: PinnedRuntimeInstallInput,
  stagingDir: string,
  entryPath: string,
  archive: Uint8Array,
) {
  const { fs, path } = input;
  const archivePath = path.join(stagingDir, PINNED_RUNTIME_ARCHIVE_FILE);
  yield* fs
    .writeFile(archivePath, archive)
    .pipe(
      Effect.mapError(
        (cause) => new PinnedRuntimeInstallError({ step: "writing the l3 release archive", cause }),
      ),
    );
  input.onProgress?.({ stage: "extract" });
  const names = yield* runTar(input, ["-tf", archivePath], "listing the l3 release archive");
  const verbose = yield* runTar(input, ["-tvf", archivePath], "listing the l3 release archive");
  const unsafe = unsafeArchiveListing(listingLines(names.stdout), listingLines(verbose.stdout));
  if (unsafe !== undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `checking the l3 release archive (${unsafe})`,
    });
  }
  // Strip the archive's stem directory so the executable lands at <versionDir>/l3.
  yield* runTar(
    input,
    ["-xf", archivePath, "-C", stagingDir, "--strip-components=1"],
    "extracting the l3 release archive",
  );
  yield* fs.remove(archivePath, { force: true }).pipe(Effect.ignore);
  yield* checkStagedRuntime(input, stagingDir, entryPath, new Set());
});

const checkStagedRuntime = (
  input: PinnedRuntimeInstallInput,
  stagingDir: string,
  entryPath: string,
  recorded: ReadonlySet<string>,
) =>
  checkExtractedRuntime(input, stagingDir, entryPath, recorded).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        Effect.fail(
          new PinnedRuntimeInstallError({ step: "checking the extracted l3 release", cause }),
        ),
    }),
  );

/** The release's archive for this machine and its checksum; fails when the release lists none. */
const publishedArchive = Effect.fn("cloud.pinned_runtime.published_archive")(function* (
  input: PinnedRuntimeInstallInput,
  platformKey: CliArchivePlatformKey,
) {
  const fileName = cliArchiveFileName(input.version, platformKey);
  const checksumsBytes = yield* fetchReleaseAsset(
    input.httpClient,
    cliReleaseAssetUrl(input.version, CLI_RELEASE_CHECKSUMS_FILE),
    "downloading the l3 release checksums",
    false,
  );
  const checksums = parseChecksums(new TextDecoder().decode(checksumsBytes));
  const expected = checksums.get(fileName);
  if (expected === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `finding ${fileName} in the l3 release checksums`,
    });
  }
  return { fileName, expected };
});

const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

/** Whether an install failed because the release source does not publish the version for this machine. */
export const isUnpublishedRelease = (error: unknown): error is PinnedRuntimeInstallError =>
  isPinnedRuntimeInstallError(error) &&
  (error.step.startsWith("finding ") ||
    (error.step.startsWith("downloading the l3 release") &&
      HttpClientError.isHttpClientError(error.cause) &&
      error.cause.response?.status === 404));

/** Why a downloaded release could not be installed, failing closed with a manual fallback. */
export function pinnedRuntimeFailureReason(
  error: PinnedRuntimeInstallError,
  targetVersion: string,
): string {
  const unpublished: boolean = isUnpublishedRelease(error as unknown);
  if (unpublished) {
    return `Release v${targetVersion} has no Linux x64 archive or no SHA256SUMS entry for it, so l3 was left unchanged. Update manually from ${CLI_RELEASES_PAGE_URL}.`;
  }
  const failure = [
    error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
    error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
  return `Could not install l3@${targetVersion} while ${error.step}${failure ? ` (${failure})` : ""}, so l3 was left unchanged.`;
}

interface PinnedRuntimeProvenanceRecord {
  readonly url: string;
  readonly sha256: string;
}

/** Whether the runtime at `versionDir` records exactly this verified archive. */
const recordsProvenance = Effect.fn("cloud.pinned_runtime.records_provenance")(function* (
  input: PinnedRuntimeInstallInput,
  versionDir: string,
  provenance: PinnedRuntimeProvenanceRecord,
) {
  const recorded = yield* input.fs
    .readFileString(input.path.join(versionDir, PINNED_RUNTIME_PROVENANCE_FILE))
    .pipe(Effect.flatMap(decodeProvenance), Effect.option);
  return (
    Option.isSome(recorded) &&
    recorded.value.sha256 === provenance.sha256 &&
    recorded.value.url === provenance.url
  );
});

/** Whether a cached runtime records the archive and checksum the release publishes today. */
const hasPublishedProvenance = Effect.fn("cloud.pinned_runtime.has_published_provenance")(
  function* (input: PinnedRuntimeInstallInput, versionDir: string) {
    const platformKey = cliArchivePlatformKey(input.platform, input.arch);
    if (platformKey === undefined) {
      return yield* new PinnedRuntimeInstallError({
        step: `selecting a l3 release archive for ${input.platform}-${input.arch}`,
      });
    }
    const { fileName, expected } = yield* publishedArchive(input, platformKey);
    return yield* recordsProvenance(input, versionDir, {
      url: cliReleaseAssetUrl(input.version, fileName),
      sha256: expected,
    });
  },
);

/** Whether `entryPath` is the executable this process already runs, so needs no download record. */
const isRunningExecutable = (input: PinnedRuntimeInstallInput, entryPath: string) =>
  input.runningExecutable === undefined
    ? Effect.succeed(false)
    : Effect.all([input.fs.realPath(entryPath), input.fs.realPath(input.runningExecutable)]).pipe(
        Effect.map(([entry, running]) => entry === running),
        Effect.orElseSucceed(() => false),
      );

/**
 * Moves a validated staging tree to `paths.versionDir` under a lock shared with other processes.
 * Whatever was there is moved aside first and restored if the swap fails, so a runtime in use is
 * never missing. Returns false when another process already published this very archive.
 */
const publishStagedRuntime = Effect.fn("cloud.pinned_runtime.publish")(function* (
  input: PinnedRuntimeInstallInput,
  paths: PinnedRuntimePaths,
  stagingDir: string,
  provenance: PinnedRuntimeProvenanceRecord,
) {
  const { fs, path } = input;
  const versionsDir = path.dirname(paths.versionDir);
  const failed = (step: string) => (cause: unknown) =>
    new PinnedRuntimeInstallError({ step, cause });
  const swap = Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => restoreHeldRuntimes(versionsDir),
      catch: failed("restoring a runtime an interrupted swap moved aside"),
    });
    const [entryExists, sentinel, sameArchive] = yield* Effect.all([
      fs.exists(paths.entryPath),
      fs.readFileString(paths.sentinelPath).pipe(Effect.option),
      recordsProvenance(input, paths.versionDir, provenance),
    ]).pipe(Effect.mapError(failed("checking a concurrently published pinned runtime")));
    if (
      entryExists &&
      Option.isSome(sentinel) &&
      sentinel.value.trim() === input.version &&
      sameArchive
    ) {
      return false;
    }
    const occupied = yield* fs.lstat(paths.versionDir).pipe(Effect.isSuccess);
    if (!occupied) {
      yield* fs
        .rename(stagingDir, paths.versionDir)
        .pipe(Effect.mapError(failed("publishing the pinned runtime")));
      return true;
    }
    // If this process dies between the renames, the next install or launcher start restores it.
    const aside = yield* fs
      .makeTempDirectory({ directory: versionsDir, prefix: RUNTIME_SWAP_HOLDER_PREFIX })
      .pipe(Effect.mapError(failed("preparing the pinned runtime directory")));
    const previous = path.join(aside, path.basename(paths.versionDir));
    yield* Effect.uninterruptible(
      fs
        .rename(paths.versionDir, previous)
        .pipe(
          Effect.andThen(
            fs
              .rename(stagingDir, paths.versionDir)
              .pipe(
                Effect.tapError(() => fs.rename(previous, paths.versionDir).pipe(Effect.ignore)),
              ),
          ),
        ),
    ).pipe(
      Effect.mapError(failed("publishing the pinned runtime")),
      // A failed restore leaves the old runtime in its holder rather than deleting it.
      Effect.tapError(() =>
        fs.exists(previous).pipe(
          Effect.flatMap((kept) =>
            kept ? Effect.void : fs.remove(aside, { recursive: true, force: true }),
          ),
          Effect.ignore,
        ),
      ),
    );
    yield* fs.remove(aside, { recursive: true, force: true }).pipe(Effect.ignore);
    return true;
  });
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => acquireServiceSelectionLock(versionsDir),
      catch: failed("locking the pinned runtime directory"),
    }),
    () => swap,
    (release) =>
      Effect.try({ try: release, catch: failed("unlocking the pinned runtime directory") }).pipe(
        Effect.ignore,
      ),
  );
});

const installPinnedRuntime = Effect.fn("cloud.pinned_runtime.ensure_installed")(function* (
  input: PinnedRuntimeInstallInput,
) {
  const { fs } = input;
  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);
  yield* Effect.tryPromise({
    try: () => restoreInterruptedRuntimeSwaps(input.path.dirname(paths.versionDir)),
    catch: (cause) =>
      new PinnedRuntimeInstallError({
        step: "restoring a runtime an interrupted swap moved aside",
        cause,
      }),
  });
  const [entryExists, sentinel] = yield* Effect.all([
    fs.exists(paths.entryPath),
    fs.readFileString(paths.sentinelPath).pipe(Effect.option),
  ]).pipe(
    Effect.mapError(
      (cause) => new PinnedRuntimeInstallError({ step: "checking the pinned runtime", cause }),
    ),
  );
  const alreadyPinned =
    entryExists &&
    Option.isSome(sentinel) &&
    sentinel.value.trim() === input.version &&
    ((yield* isRunningExecutable(input, paths.entryPath)) ||
      (yield* hasPublishedProvenance(input, paths.versionDir)));
  if (alreadyPinned) {
    input.onProgress?.({ stage: "cached" });
    yield* input.validate(paths);
    return paths;
  }

  const versionsDir = input.path.dirname(paths.versionDir);
  yield* fs.makeDirectory(versionsDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new PinnedRuntimeInstallError({
          step: "preparing the pinned runtime directory",
          cause,
        }),
    ),
  );
  // Downloads are buffered in memory and can take hours; staging only once they finish keeps a
  // staging directory's age a sign of abandonment for prunes in other processes.
  const { archive, provenance } = yield* downloadArchive(input);
  const stagingDir = yield* fs
    .makeTempDirectory({
      directory: versionsDir,
      prefix: PINNED_RUNTIME_STAGING_PREFIX,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "preparing the pinned runtime directory",
            cause,
          }),
      ),
    );
  const stagingPaths: PinnedRuntimePaths = {
    versionDir: stagingDir,
    entryPath: input.path.join(stagingDir, input.path.relative(paths.versionDir, paths.entryPath)),
    sentinelPath: input.path.join(stagingDir, ".install-complete"),
  };

  return yield* Effect.gen(function* () {
    yield* installFromArchive(input, stagingDir, stagingPaths.entryPath, archive);

    input.onProgress?.({ stage: "validate" });
    yield* input.validate(stagingPaths);
    // Exclusive creates never write through a link the archive or the runtime left there.
    yield* encodeProvenance(provenance).pipe(
      Effect.flatMap((record) =>
        fs.writeFileString(input.path.join(stagingDir, PINNED_RUNTIME_PROVENANCE_FILE), record, {
          flag: "wx",
        }),
      ),
      Effect.andThen(
        fs.writeFileString(stagingPaths.sentinelPath, `${input.version}\n`, { flag: "wx" }),
      ),
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "recording the completed install", cause }),
      ),
    );
    // Validation ran the executable, which could have changed the tree since it was checked.
    yield* checkStagedRuntime(
      input,
      stagingDir,
      stagingPaths.entryPath,
      new Set([PINNED_RUNTIME_PROVENANCE_FILE, input.path.basename(stagingPaths.sentinelPath)]),
    );
    const published = yield* publishStagedRuntime(input, paths, stagingDir, provenance);
    if (!published) yield* input.validate(paths);
    return paths;
  }).pipe(
    Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

export const ensurePinnedRuntimeInstalled = (input: PinnedRuntimeInstallInput) =>
  pinnedRuntimeInstallLock.withPermit(installPinnedRuntime(input));

const PINNED_RUNTIME_STAGING_PREFIX = ".staging-";
const PINNED_RUNTIME_PRUNED_PREFIX = ".pruned-";
/**
 * Another process may have just published a runtime it has not yet pointed anything at: an
 * update, a downgrade, or the install script between unpacking and linking. The install lock only
 * covers this process, so recently completed runtimes are left for a later prune.
 */
const PINNED_RUNTIME_PRUNE_GRACE = Duration.hours(1);
/**
 * One `l3` launcher path per line, appended by the install scripts and by any prune that finds a
 * launcher on PATH. A service does not see the installer's `L3CODE_INSTALL_BIN_DIR` or the
 * interactive PATH, so this is how it finds a custom one, including installs that predate the file.
 */
const PINNED_RUNTIME_LAUNCHERS_FILE = "launchers";

/**
 * Starts on a fresh line whatever the file ends with when the append lands: another process's
 * append may have been cut short since this one read the file. Readers skip the blank lines.
 */
const launcherRecords = (launchers: ReadonlyArray<string>) =>
  `\n${launchers.map((launcher) => `${launcher}\n`).join("")}`;

export function launcherOwnsVersionsDir(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Node preserves argv0's spelling; resolve bare names on PATH to find the launcher symlink. */
export const resolveLauncherPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const invokedAs = yield* HostProcess.InvokedAs;
  const cwd = yield* HostProcess.WorkingDirectory;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  if (invokedAs.includes("/") || invokedAs.includes("\\")) {
    return path.resolve(cwd, invokedAs);
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const searchPath = environment["PATH"] ?? "";
  for (const directory of searchPath.split(delimiter)) {
    // POSIX shells search the working directory for an empty entry of a nonempty PATH.
    if (directory.length === 0 && (platform === "win32" || searchPath.length === 0)) continue;
    const candidate = path.resolve(cwd, directory || ".", invokedAs);
    const info = yield* fs.stat(candidate).pipe(Effect.option);
    // Like the shell, pass over directories and non-executable files named the same.
    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    ) {
      return candidate;
    }
  }
  return undefined;
});

/**
 * `l3 update` repoints the launcher it was started through, which may be on neither PATH nor the
 * default bin dir. Unrecorded, the next prune would remove the runtime it now points at.
 */
export const recordPinnedRuntimeLauncher = Effect.fn("cloud.pinned_runtime.record_launcher")(
  function* (input: { readonly baseDir: string; readonly launcher: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const launchersFile = path.join(
      input.baseDir,
      PINNED_RUNTIME_DIR,
      PINNED_RUNTIME_LAUNCHERS_FILE,
    );
    // Prune may run in another process, such as the service, whose working directory differs.
    const launcher = path.resolve(input.launcher);
    const recorded = yield* fs.readFileString(launchersFile).pipe(Effect.orElseSucceed(() => ""));
    if (recorded.split(/\r?\n/).includes(launcher)) return;
    yield* fs.writeFileString(launchersFile, launcherRecords([launcher]), { flag: "a" });
  },
);

/** Whether `candidate` is a version's own executable, `<versionsDir>/<version>/l3[.exe]`. */
export function isVersionExecutable(
  path: Path.Path,
  versionsDir: string,
  candidate: string,
): boolean {
  const relative = path.relative(versionsDir, path.resolve(candidate));
  // On another Windows drive, relative() returns the absolute path, like `D:\l3.exe`.
  return !path.isAbsolute(relative) && /^(?!\.\.)[^\\/]+[\\/]l3(?:\.exe)?$/i.test(relative);
}

/** The executable a `l3.cmd` shim written by the install script or `l3 update` runs. */
export const windowsShimTarget = (contents: string) => /^"([^"]+)"/m.exec(contents)?.[1];

/** Like {@link windowsShimTarget}, but only for a shim exactly as written; never a user's wrapper. */
export const generatedWindowsShimTarget = (contents: string) =>
  /^@echo off\r?\n"([^"]+)" %\*\s*$/.exec(contents)?.[1];

/**
 * The `l3` script the install scripts and `l3 update` write on macOS and Linux. Exec by absolute
 * path: through a symlink, argv0 is the link, and the Cursor SDK looks for its helpers beside it.
 */
export const posixLauncherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

/** The executable a script exactly as {@link posixLauncherScript} writes it runs; never a user's wrapper. */
export const readPosixLauncherTarget = Effect.fn("cloud.pinned_runtime.read_posix_launcher")(
  function* (launcher: string) {
    const fs = yield* FileSystem.FileSystem;
    // Stat first so a runtime binary found the same way is never read whole.
    const info = yield* fs.stat(launcher).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File" || info.value.size > 4096n) {
      return undefined;
    }
    const contents = yield* fs.readFileString(launcher).pipe(Effect.option);
    if (Option.isNone(contents)) return undefined;
    const quoted = /^#!\/bin\/sh\nexec '((?:[^']|'\\'')*)' "\$@"\n$/.exec(contents.value)?.[1];
    return quoted?.replaceAll("'\\''", "'");
  },
);

/**
 * The `l3` this executable was started through on macOS or Linux: a legacy symlink into this
 * home's runtime/versions, or, since a script execs the executable and argv0 names it, an unedited
 * {@link posixLauncherScript} that runs it.
 */
export const findPosixLauncher = Effect.fn("cloud.pinned_runtime.find_posix_launcher")(
  function* (input: { readonly launchedAs: string; readonly versionsDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const linkTarget = yield* fs.readLink(input.launchedAs).pipe(Effect.option);
    if (Option.isSome(linkTarget)) {
      const resolved = path.resolve(path.dirname(input.launchedAs), linkTarget.value);
      return isVersionExecutable(path, input.versionsDir, resolved) ? input.launchedAs : undefined;
    }
    const realPath = (file: string) =>
      fs.realPath(file).pipe(Effect.orElseSucceed(() => undefined));
    const executable = yield* realPath(input.launchedAs);
    const realVersionsDir = yield* realPath(input.versionsDir);
    if (
      executable === undefined ||
      realVersionsDir === undefined ||
      !isVersionExecutable(path, realVersionsDir, executable)
    ) {
      return undefined;
    }
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(input.versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    const cwd = yield* HostProcess.WorkingDirectory;
    const searchPath = environment["PATH"] ?? "";
    const candidates = [
      // PATH first, resolved like the shell does: it decides which l3 the user runs. An empty
      // entry of a nonempty PATH is the working directory; an empty PATH searches nothing.
      ...(searchPath.length === 0 ? [] : searchPath.split(":")).map((directory) =>
        path.resolve(cwd, directory || ".", "l3"),
      ),
      path.join(
        environment["L3CODE_INSTALL_BIN_DIR"] ||
          path.join(yield* HostProcess.HomeDirectory, ".local", "bin"),
        "l3",
      ),
      ...recorded.split(/\r?\n/),
    ].filter((candidate) => path.isAbsolute(candidate));
    for (const candidate of candidates) {
      // The script itself, so an alias that links to it keeps working.
      const script = yield* realPath(candidate);
      if (script === undefined) continue;
      // Like the shell, pass over a script nobody can execute.
      const info = yield* fs.stat(script).pipe(Effect.option);
      if (Option.isNone(info) || (info.value.mode & 0o111) === 0) continue;
      const target = yield* readPosixLauncherTarget(script);
      if (target !== undefined && (yield* realPath(target)) === executable) return script;
    }
    return undefined;
  },
);

/** Writes {@link posixLauncherScript} at `launcher` in one rename, replacing a legacy symlink rather than writing through it. */
export const writePosixLauncher = Effect.fn("cloud.pinned_runtime.write_posix_launcher")(
  function* (input: {
    readonly launcher: string;
    readonly executable: string;
    /** Fail instead of replacing a file that is there, even one created after the caller looked. */
    readonly exclusive: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const staging = yield* fs.makeTempFileScoped({
      directory: path.dirname(input.launcher),
      prefix: ".l3-",
    });
    yield* fs.writeFileString(staging, posixLauncherScript(input.executable));
    yield* fs.chmod(staging, 0o755);
    yield* input.exclusive ? fs.link(staging, input.launcher) : fs.rename(staging, input.launcher);
  },
  Effect.scoped,
);

/** Where the `l3` launchers written by the install scripts and `l3 update` point. */
const shellLauncherTargets = Effect.fn("cloud.pinned_runtime.shell_launcher_targets")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const launcherName = platform === "win32" ? "l3.cmd" : "l3";
  const launchersFile = path.join(baseDir, PINNED_RUNTIME_DIR, PINNED_RUNTIME_LAUNCHERS_FILE);
  const recorded = (yield* fs.readFileString(launchersFile).pipe(Effect.orElseSucceed(() => "")))
    .split(/\r?\n/)
    .filter((launcher) => launcher.trim().length > 0);
  const found = [
    environment["L3CODE_INSTALL_BIN_DIR"] || path.join(home, ".local", "bin"),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(platform === "win32" ? ";" : ":"),
  ]
    .filter((directory) => path.isAbsolute(directory))
    .map((directory) => path.join(directory, launcherName));
  const versionsDir = pinnedRuntimeVersionsDir(path, baseDir);
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const inVersionsDir = (candidate: string) =>
    launcherOwnsVersionsDir(path, versionsDir, candidate) ||
    launcherOwnsVersionsDir(path, realVersionsDir, candidate);
  const unrecorded: Array<string> = [];
  const targets: Array<string> = [];
  for (const launcher of [...recorded, ...found]) {
    const resolved =
      platform === "win32"
        ? yield* fs.readFileString(launcher).pipe(
            Effect.map(windowsShimTarget),
            Effect.orElseSucceed(() => undefined),
          )
        : // Fully resolved, through chained links and a symlinked L3 home alike.
          yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined));
    if (resolved === undefined) continue;
    const scriptTarget =
      platform === "win32" ? undefined : yield* readPosixLauncherTarget(resolved);
    const target =
      scriptTarget === undefined
        ? resolved
        : yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => scriptTarget));
    // A runtime's own entry, on the macOS service PATH or recorded by an earlier prune, is no launcher.
    // It is named as `versions/<version>/l3`, and neither it nor its directory is a link.
    const entryDir = path.dirname(path.resolve(launcher));
    const parent = path.dirname(entryDir);
    if (
      platform !== "win32" &&
      scriptTarget === undefined &&
      (parent === versionsDir || parent === realVersionsDir) &&
      target === path.join(realVersionsDir, path.basename(entryDir), path.basename(launcher))
    ) {
      continue;
    }
    targets.push(target);
    if (inVersionsDir(target) && !recorded.includes(launcher) && !unrecorded.includes(launcher)) {
      unrecorded.push(launcher);
    }
  }
  if (unrecorded.length > 0) {
    yield* fs
      .writeFileString(launchersFile, launcherRecords(unrecorded), { flag: "a" })
      .pipe(Effect.ignore);
  }
  return targets;
});

/**
 * Resolved executables rather than command lines: a server started through the `l3` symlink
 * shows up as `l3 serve`, possibly from another L3 home that runs this home's runtimes. Windows
 * has no symlink launcher, and its `l3.cmd` shim runs the absolute path, so command lines do there.
 */
const runningExecutables = Effect.fn("cloud.pinned_runtime.running_executables")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  if (platform === "linux") {
    const pids = yield* fs.readDirectory("/proc").pipe(Effect.option);
    if (Option.isNone(pids)) return Option.none<string>();
    const executables: Array<string> = [];
    for (const pid of pids.value) {
      if (!/^\d+$/.test(pid)) continue;
      // Unreadable ones belong to other users or are this user's non-dumpable daemons (systemd
      // --user, ssh-agent). Neither runs a l3 runtime, and bailing on them would never prune.
      const executable = yield* fs.readLink(`/proc/${pid}/exe`).pipe(Effect.option);
      if (Option.isSome(executable)) executables.push(executable.value);
    }
    return executables.length === 0 ? Option.none<string>() : Option.some(executables.join("\n"));
  }
  const result = yield* runner
    .run({
      ...(platform === "win32"
        ? {
            command: windowsPowerShellPath(yield* HostProcess.Environment),
            args: [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine",
            ],
          }
        : { command: "lsof", args: ["-nP", "-w", "-d", "txt", "-F", "n"] }),
      timeout: Duration.seconds(10),
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(Effect.option);
  return Option.isSome(result) && result.value.code === 0 && result.value.stdout.length > 0
    ? Option.some(result.value.stdout)
    : Option.none<string>();
});

const selectUnusedRuntimes = Effect.fn("cloud.pinned_runtime.select_unused")(function* (input: {
  readonly baseDir: string;
  readonly keep: ReadonlyArray<string>;
  readonly references: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const entries = yield* fs.readDirectory(versionsDir).pipe(Effect.orElseSucceed(() => []));
  // An interrupted prune has already renamed its runtime out of the way.
  const pruned = new Set(
    entries
      .filter((entry) => entry.startsWith(PINNED_RUNTIME_PRUNED_PREFIX))
      .map((entry) => path.join(versionsDir, entry)),
  );

  const settledBefore =
    (yield* Clock.currentTimeMillis) - Duration.toMillis(PINNED_RUNTIME_PRUNE_GRACE);
  const completed: Array<string> = [];
  for (const version of entries) {
    const holder = version.startsWith(RUNTIME_SWAP_HOLDER_PREFIX);
    if (version.startsWith(PINNED_RUNTIME_STAGING_PREFIX) || holder) {
      // A crashed or interrupted install leaves its staging directory behind.
      const stagingDir = path.join(versionsDir, version);
      // A holder whose runtime never moved back is its only copy, which the next install restores.
      if (holder) {
        const held = yield* fs.readDirectory(stagingDir).pipe(Effect.option);
        if (Option.isNone(held)) continue;
        const restored = yield* Effect.forEach(held.value, (name) =>
          fs.exists(path.join(versionsDir, name)).pipe(Effect.orElseSucceed(() => false)),
        );
        if (!restored.every(Boolean)) continue;
      }
      const modifiedAt = yield* fs.stat(stagingDir).pipe(
        Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
        Effect.orElseSucceed(() => undefined),
      );
      if (modifiedAt !== undefined && modifiedAt < settledBefore) pruned.add(stagingDir);
      continue;
    }
    if (!isExactServiceVersion(version)) continue;
    const versionDir = path.join(versionsDir, version);
    const sentinelPath = path.join(versionDir, ".install-complete");
    const isLink = yield* fs.readLink(versionDir).pipe(Effect.isSuccess);
    const sentinel = yield* fs.readFileString(sentinelPath).pipe(Effect.option);
    const completedAt = yield* fs.stat(sentinelPath).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    );
    if (
      !isLink &&
      Option.isSome(sentinel) &&
      sentinel.value.trim() === version &&
      completedAt !== undefined &&
      completedAt < settledBefore
    ) {
      completed.push(version);
    }
  }
  if (completed.length === 0) return pruned;

  const keep = new Set(input.keep);
  const stateText = yield* fs
    .readFileString(path.join(input.baseDir, PINNED_RUNTIME_DIR, SERVICE_STATE_FILE))
    .pipe(
      Effect.asSome,
      Effect.catch((error) =>
        Effect.succeed(error.reason._tag === "NotFound" ? Option.none<string>() : undefined),
      ),
    );
  // State this version cannot read may reference runtimes in ways it does not know.
  if (stateText === undefined) return pruned;
  if (Option.isSome(stateText)) {
    const state = parseServiceState(stateText.value);
    if (state === undefined) return pruned;
    keep.add(state.activeVersion);
    if (state.update !== undefined) {
      // A committed update never returns to the runtime it replaced.
      if (state.update.status !== "committed") keep.add(state.update.fromVersion);
      keep.add(state.update.targetVersion);
    }
  }
  const executables = yield* runningExecutables();
  // Without a process list, a runtime in use would look unused.
  if (Option.isNone(executables)) return pruned;
  const platform = yield* HostProcess.Platform;
  // Windows paths are case-insensitive, and shims and process lists need not agree on case.
  const foldCase = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
  const references = [
    executables.value,
    ...(yield* shellLauncherTargets(input.baseDir)),
    ...input.references,
  ].map(foldCase);
  // Process executables are resolved, so they name the real path of a symlinked L3 home.
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));

  for (const version of completed) {
    const versionDir = path.join(versionsDir, version);
    const prefixes = [versionDir, path.join(realVersionsDir, version)].map((dir) =>
      foldCase(dir + path.sep),
    );
    if (
      keep.has(version) ||
      references.some((reference) => prefixes.some((prefix) => reference.includes(prefix)))
    ) {
      continue;
    }
    const target = path.join(versionsDir, `${PINNED_RUNTIME_PRUNED_PREFIX}${version}`);
    // Renaming first means an interrupted removal never leaves a partial tree that still carries
    // its sentinel and would pass for a complete install.
    yield* fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.andThen(fs.rename(versionDir, target)),
      Effect.andThen(Effect.sync(() => pruned.add(target))),
      Effect.catch((cause) =>
        Effect.logWarning("Could not remove an unused l3 runtime.", { version, cause }),
      ),
    );
  }
  return pruned;
});

/**
 * Keep runtimes named by callers, service state, running processes, launchers, or references,
 * and anything published within an hour. Only prune completed runtimes and staging directories
 * untouched for an hour; leave symlinks and unexpected entries untouched.
 */
export const prunePinnedRuntimes = Effect.fn("cloud.pinned_runtime.prune")(function* (input: {
  readonly baseDir: string;
  readonly keep: ReadonlyArray<string>;
  readonly references?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Only selection and the renames race an install; deleting renamed trees can take a while.
  const pruned = yield* pinnedRuntimeInstallLock.withPermit(
    selectUnusedRuntimes({ ...input, references: input.references ?? [] }),
  );
  const removed: Array<string> = [];
  for (const target of pruned) {
    const name = path.basename(target);
    yield* fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (name.startsWith(PINNED_RUNTIME_PRUNED_PREFIX)) {
            removed.push(name.slice(PINNED_RUNTIME_PRUNED_PREFIX.length));
          }
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not remove an unused l3 runtime.", { target, cause }),
      ),
    );
  }
  return removed;
});
