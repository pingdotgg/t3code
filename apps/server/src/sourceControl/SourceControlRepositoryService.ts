// oxlint-disable-next-line effecttsgo/node-builtin-import -- rmdir(2): Effect's remove unlinks files and links too
import * as NodeFSP from "node:fs/promises";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import {
  GitCommandError,
  SourceControlProviderError,
  SourceControlRepositoryError,
  type GitCommandFailureReason,
  type SourceControlCloneRepositoryInput,
  type SourceControlCloneRepositoryResult,
  type SourceControlCloneProtocol,
  SourceControlProviderKind,
  type SourceControlPublishRepositoryInput,
  type SourceControlPublishRepositoryResult,
  type SourceControlRepositoryCloneUrls,
  type SourceControlRepositoryInfo,
  type SourceControlRepositoryLookupInput,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  gitLfsDownloadProgressLine,
  isGitFilterProgressLine,
  parseGitCloneProgressLine,
  type GitCloneProgressLine,
} from "../project/gitCloneProgress.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  cloneUrlEndpoint,
  cloneUrlForProtocol,
  cloneUrlProtocol,
  isSafeAutoCloneUrl,
} from "@t3tools/shared/cloneUrl";
const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);
const isSourceControlProviderError = Schema.is(SourceControlProviderError);
const isGitCommandError = Schema.is(GitCommandError);

export class SourceControlRepositoryService extends Context.Service<
  SourceControlRepositoryService,
  {
    readonly lookupRepository: (
      input: SourceControlRepositoryLookupInput,
    ) => Effect.Effect<SourceControlRepositoryInfo, SourceControlRepositoryError>;
    readonly prepareClone: (
      input: SourceControlCloneRepositoryInput,
    ) => Effect.Effect<SourceControlPreparedClone, SourceControlRepositoryError>;
    readonly cloneRepository: (
      input: SourceControlCloneRepositoryInput,
      options?: SourceControlCloneOptions,
    ) => Effect.Effect<SourceControlCloneRepositoryResult, SourceControlRepositoryError>;
    /**
     * Undoes `prepareClone` for a clone git never started: removes the destination, if it was
     * not there before, and the parents preparing made, each only while it is empty.
     */
    readonly unprepareClone: (
      prepared: Pick<
        SourceControlPreparedClone,
        "destinationPath" | "destinationExisted" | "createdDirectories"
      >,
    ) => Effect.Effect<void>;
    readonly publishRepository: (
      input: SourceControlPublishRepositoryInput,
    ) => Effect.Effect<SourceControlPublishRepositoryResult, SourceControlRepositoryError>;
  }
>()("t3/sourceControl/SourceControlRepositoryService") {}

export interface SourceControlPreparedClone {
  readonly destinationPath: string;
  readonly remoteUrl: string;
  readonly cloneUrl: string;
  readonly repository: SourceControlRepositoryInfo | null;
  /** Whether the destination was there before, so cleanup leaves it rather than removing it. */
  readonly destinationExisted: boolean;
  /** Parents preparing created, outermost first; cleanup removes them only while empty. */
  readonly createdDirectories: ReadonlyArray<string>;
}

export interface SourceControlCloneOptions {
  readonly onProgress?: (line: GitCloneProgressLine) => Effect.Effect<void>;
  /** Overrides the default clone budget; `null` disables the deadline. */
  readonly timeoutMs?: number | null;
  /**
   * For a clone no person chose on this machine: only safe https and ssh URLs, for the
   * primary and any fallback, with git allowed no other transport, prompt or LFS download.
   */
  readonly restrictProtocols?: boolean;
  /**
   * Runs once git has a `.t3-clone-*` folder beside the destination to write into, before git
   * starts, so a caller can record it for a restart to remove. Failing stops the clone.
   */
  readonly onStagingCreated?: (
    stagingPath: string,
  ) => Effect.Effect<void, SourceControlRepositoryError>;
  /**
   * Checks the finished checkout while it is still in the staging folder. Failing fails the
   * clone with the destination untouched, and the staging folder is removed.
   */
  readonly beforeLand?: (checkoutPath: string) => Effect.Effect<void, SourceControlRepositoryError>;
  /**
   * Runs once the checkout is in the destination. Git writes beside it, in a folder only this
   * clone owns, so until then the destination holds only what preparing made or what arrived
   * there since, and only `unprepareClone` may clean up after a failed clone. From then on the
   * checkout is the destination's, which no cleanup removes.
   */
  readonly onLanded?: Effect.Effect<void>;
}

// Older/mobile synchronous RPCs need deadlines; tracked clones use progress and Cancel instead.
const CLONE_TIMEOUT_MS = 120_000;
const CLONE_ENV = {
  // Force piped progress immediately; refuse credential prompts that would hang without a tty.
  GIT_PROGRESS_DELAY: "0",
  GIT_TERMINAL_PROMPT: "0",
  // English progress without overriding LC_CTYPE, which a global post-checkout hook inherits.
  LANGUAGE: "C",
} satisfies NodeJS.ProcessEnv;
const SSH_FALLBACK_ENV = {
  ...CLONE_ENV,
  // Refuse GUI askpass prompts during an automatic SSH fallback; ssh-agent still answers.
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv;
// Git honors these for the clone and every transport, submodule and redirect it follows. LFS
// smudging would fetch from endpoints the repository names, so pointers stay pointers.
const RESTRICTED_CLONE_ENV = {
  ...SSH_FALLBACK_ENV,
  GIT_ALLOW_PROTOCOL: "https:ssh",
  GIT_PROTOCOL_FROM_USER: "0",
  GIT_LFS_SKIP_SMUDGE: "1",
  GCM_INTERACTIVE: "never",
} satisfies NodeJS.ProcessEnv;
// Well inside the tracker's stall window, at about the pace git itself reports.
const LFS_DOWNLOAD_POLL_INTERVAL = Duration.seconds(2);

function mapRepositoryError(operation: string, provider: SourceControlProviderKind) {
  return Effect.mapError((cause: unknown) =>
    isSourceControlRepositoryError(cause)
      ? cause
      : new SourceControlRepositoryError({
          operation,
          provider,
          detail:
            (isSourceControlProviderError(cause)
              ? SourceControlProvider.userFacingSourceControlDetail(cause.cause)
              : undefined) ?? "The source control operation could not be completed.",
          cause,
        }),
  );
}

function toRepositoryInfo(
  provider: SourceControlProviderKind,
  urls: SourceControlRepositoryCloneUrls,
): SourceControlRepositoryInfo {
  return {
    provider,
    nameWithOwner: urls.nameWithOwner,
    url: urls.url,
    sshUrl: urls.sshUrl,
  };
}

// Redact credentials from client clone snapshots; git still receives the credentials.
function redactRemoteUrl(remoteUrl: string): string {
  try {
    const url = new URL(remoteUrl);
    // Clone URLs have no legitimate query; when one is present it is a token.
    if (url.username.length === 0 && url.password.length === 0 && url.search.length === 0) {
      return remoteUrl;
    }
    url.username = "";
    url.password = "";
    url.search = "";
    return url.toString();
  } catch {
    return remoteUrl;
  }
}

// Userinfo can contain @; remove through the last one before the host boundary.
const URL_WITH_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi;
// Git leaves quotes inside query tokens unescaped; consume through the closing quote.
const QUOTED_URL_QUERY = /(['"])([a-z][a-z0-9+.-]*:\/\/[^\s?]*)\?.*\1(?=[\s:]|$)/gi;
const URL_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s?]*)\?[^\s]*/gi;

function redactUrlCredentials(text: string): string {
  return text
    .replace(QUOTED_URL_QUERY, "$1$2$1")
    .replace(URL_QUERY, "$1")
    .replace(URL_WITH_USERINFO, "$1");
}

// The remote already exists after push failure; advise fixing access and pushing.
// Use fixed text and provider URLs because git stderr can expose credentials.
function publishPushFailureDetail(input: {
  readonly urls: SourceControlRepositoryCloneUrls;
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly reason: GitCommandFailureReason | undefined;
}): string {
  const created = `Created ${input.urls.nameWithOwner} and added it as remote "${input.remoteName}", but the push failed`;
  const switchToHttps = `git remote set-url ${input.remoteName} ${input.urls.url}`;
  const usesSsh = input.remoteUrl === input.urls.sshUrl;
  switch (input.reason) {
    case "authentication_failed":
      return usesSsh
        ? `${created} because SSH authentication was rejected. Add an SSH key to your account, or switch the remote to HTTPS with "${switchToHttps}", then push again.`
        : `${created} because Git could not authenticate. Check your Git credentials, then push again.`;
    case "host_key_unverified":
      return `${created} because the host's SSH key is not trusted yet. Verify it by connecting once with ssh, or switch the remote to HTTPS with "${switchToHttps}", then push again.`;
    default:
      return `${created}. Fix the problem, then push again.`;
  }
}

type CloneFallback =
  | { readonly protocol: "https"; readonly url: string }
  | { readonly protocol: "ssh"; readonly url: string };

/**
 * SSH rejection can be retried over HTTPS when the host's credential helper is available,
 * and a GitHub HTTPS authentication failure can be retried over SSH. Explicit protocol
 * requests and embedded URL credentials must not fall back; unknown URL shapes must not be guessed.
 */
function fallbackClone(
  input: SourceControlCloneRepositoryInput,
  prepared: SourceControlPreparedClone,
): CloneFallback | null {
  const protocol = cloneUrlProtocol(prepared.cloneUrl);
  if (protocol === "ssh") {
    if (input.protocol === "ssh") return null;
    const url =
      prepared.repository?.sshUrl === prepared.cloneUrl
        ? prepared.repository.url
        : cloneUrlForProtocol(prepared.cloneUrl, "https");
    return url === null || url === prepared.cloneUrl ? null : { protocol: "https", url };
  }
  if (
    protocol === "https" &&
    input.protocol !== "https" &&
    /^https:\/\//i.test(prepared.cloneUrl) &&
    prepared.remoteUrl === prepared.cloneUrl &&
    sourceControlDefinitions.recognizeRemote(prepared.cloneUrl)?.kind === "github"
  ) {
    const url = cloneUrlForProtocol(prepared.cloneUrl, "ssh");
    return url === null || url === prepared.cloneUrl ? null : { protocol: "ssh", url };
  }
  return null;
}

const isSshRejection = (error: SourceControlRepositoryError) =>
  isGitCommandError(error.cause) &&
  (error.cause.reason === "authentication_failed" || error.cause.reason === "host_key_unverified");

const isHttpsAuthRejection = (error: SourceControlRepositoryError) =>
  isGitCommandError(error.cause) && error.cause.reason === "authentication_failed";

function isRetryableFallbackError(
  fallback: CloneFallback,
  error: SourceControlRepositoryError,
): boolean {
  return fallback.protocol === "https" ? isSshRejection(error) : isHttpsAuthRejection(error);
}

function fallbackFailureDetail(
  fallback: CloneFallback,
  primaryError: SourceControlRepositoryError,
  fallbackError: SourceControlRepositoryError,
): string {
  if (fallback.protocol === "https") {
    return `${primaryError.detail} Cloning over HTTPS instead also failed: ${fallbackError.detail}`;
  }
  const primaryDetail = /[.!?]$/.test(primaryError.detail)
    ? primaryError.detail
    : `${primaryError.detail}.`;
  const sshDetail = /[.!?]$/.test(fallbackError.detail)
    ? fallbackError.detail
    : `${fallbackError.detail}.`;
  return `${primaryDetail} Cloning over SSH instead also failed: ${sshDetail} Run \`gh auth setup-git\` on the server or add an SSH key to your GitHub account, then retry.`;
}

/** Fixed guidance for a clone no one is watching on this machine; git's own text says less. */
function restrictedCloneFailure(
  error: SourceControlRepositoryError,
  cloneUrl: string,
): SourceControlRepositoryError {
  const reason = isGitCommandError(error.cause) ? error.cause.reason : undefined;
  const host = cloneUrlEndpoint(cloneUrl)?.host ?? "the repository's host";
  const detail =
    reason === "authentication_failed"
      ? `Git on this machine could not sign in to ${host}. Add this machine's SSH key to your account there, or set up a Git credential helper for HTTPS (for GitHub, run \`gh auth setup-git\`), then try again.`
      : reason === "host_key_unverified"
        ? `This machine does not trust ${host}'s SSH host key yet. Verify it by connecting once with ssh from this machine, then try again.`
        : undefined;
  return detail === undefined
    ? error
    : new SourceControlRepositoryError({
        operation: error.operation,
        provider: error.provider,
        detail,
        cause: error.cause,
      });
}

function selectRemoteUrl(
  urls: SourceControlRepositoryCloneUrls,
  protocol: SourceControlCloneProtocol | undefined,
): string {
  switch (protocol ?? "auto") {
    case "https":
      return urls.url;
    case "ssh":
    case "auto":
      return urls.sshUrl;
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const path = yield* Path.Path;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;

  const ensureConcreteProvider = (input: {
    readonly operation: string;
    readonly provider: SourceControlProviderKind;
  }) => {
    if (input.provider !== "unknown") {
      return Effect.succeed(input.provider);
    }

    return Effect.fail(
      new SourceControlRepositoryError({
        operation: input.operation,
        provider: input.provider,
        detail: "Choose a source control provider before continuing.",
      }),
    );
  };

  const lookupRepository = Effect.fn("SourceControlRepositoryService.lookupRepository")(
    function* (input: SourceControlRepositoryLookupInput) {
      const providerKind = yield* ensureConcreteProvider({
        operation: "lookupRepository",
        provider: input.provider,
      });
      const provider = yield* providers.get(providerKind);
      const urls = yield* provider.getRepositoryCloneUrls({
        cwd: input.cwd ?? config.cwd,
        repository: input.repository.trim(),
      });
      return toRepositoryInfo(providerKind, urls);
    },
    // Someone adding or cloning a repository is waiting, so a background rate-limit pause must not
    // refuse the lookup.
    Effect.provideService(SourceControlRateLimit.Interactive, true),
  );

  const normalizeDestinationPath = Effect.fn("SourceControlRepositoryService.normalizeDestination")(
    function* (destinationPath: string) {
      const trimmed = destinationPath.trim();
      if (trimmed.length === 0) {
        return yield* new SourceControlRepositoryError({
          operation: "cloneRepository",
          provider: SourceControlProviderKind.make("unknown"),
          detail: "Choose a destination path before cloning.",
        });
      }

      return path.resolve(expandHomePath(trimmed, yield* HostProcess.HomeDirectory));
    },
  );

  const prepareDestination = Effect.fn("SourceControlRepositoryService.prepareDestination")(
    function* (destinationPath: string) {
      const normalizedDestination = yield* normalizeDestinationPath(destinationPath);
      const destinationExisted = yield* fileSystem.exists(normalizedDestination);
      if (destinationExisted) {
        const entries = yield* fileSystem
          .readDirectory(normalizedDestination, { recursive: false })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "Destination path already exists and is not a directory.",
                  cause,
                }),
            ),
          );
        if (entries.length > 0) {
          return yield* new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail: "Destination path already exists and is not empty.",
          });
        }
      }
      const createdDirectories: Array<string> = [];
      if (!destinationExisted) {
        // Skip existing parents: recursive mkdir on a Windows drive root fails with EPERM.
        let missing = path.dirname(normalizedDestination);
        while (!(yield* fileSystem.exists(missing)) && path.dirname(missing) !== missing) {
          createdDirectories.unshift(missing);
          missing = path.dirname(missing);
        }
        if (createdDirectories.length > 0) {
          yield* fileSystem.makeDirectory(path.dirname(normalizedDestination), { recursive: true });
        }
      }

      return {
        destinationPath: normalizedDestination,
        parentPath: path.dirname(normalizedDestination),
        directoryName: path.basename(normalizedDestination),
        destinationExisted,
        createdDirectories,
      };
    },
  );

  const prepareClone = Effect.fn("SourceControlRepositoryService.prepareClone")(function* (
    input: SourceControlCloneRepositoryInput,
  ) {
    const preparedDestination = yield* prepareDestination(input.destinationPath);
    let repository: SourceControlRepositoryInfo | null = null;
    let remoteUrl = input.remoteUrl?.trim() ?? null;
    let provider: SourceControlProviderKind =
      input.provider ?? SourceControlProviderKind.make("unknown");

    if (input.provider && input.repository) {
      repository = yield* lookupRepository({
        provider: input.provider,
        repository: input.repository,
        cwd: preparedDestination.parentPath,
      });
      remoteUrl = selectRemoteUrl(repository, input.protocol);
      provider = input.provider;
    }

    if (!remoteUrl) {
      return yield* new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider,
        detail: "Enter a repository path or clone URL before cloning.",
      });
    }

    return {
      destinationPath: preparedDestination.destinationPath,
      remoteUrl: redactRemoteUrl(remoteUrl),
      cloneUrl: remoteUrl,
      repository,
      destinationExisted: preparedDestination.destinationExisted,
      createdDirectories: preparedDestination.createdDirectories,
    } satisfies SourceControlPreparedClone;
  });

  // Git and git-lfs print nothing while one object downloads, so a healthy transfer reads as a
  // stall. Its partial files growing are the only sign of life a plain clone gives.
  const watchLfsDownload = (
    destinationPath: string,
    onChange: (partialBytes: number) => Effect.Effect<void>,
  ) => {
    const incomplete = path.join(destinationPath, ".git", "lfs", "incomplete");
    const partialBytes = fileSystem.readDirectory(incomplete).pipe(
      Effect.flatMap(
        Effect.forEach((name) =>
          fileSystem
            .stat(path.join(incomplete, name))
            .pipe(Effect.map((info) => Number(info.size))),
        ),
      ),
      Effect.map((sizes) => sizes.reduce((total, size) => total + size, 0)),
      // No directory means no LFS download; a part that landed mid-read counts on the next poll.
      Effect.orElseSucceed(() => 0),
    );
    return Effect.gen(function* () {
      let previous = 0;
      while (true) {
        yield* Effect.sleep(LFS_DOWNLOAD_POLL_INTERVAL);
        const current = yield* partialBytes;
        if (current > 0 && current !== previous) yield* onChange(current);
        previous = current;
      }
    });
  };

  const runClone = Effect.fn("SourceControlRepositoryService.runClone")(function* (
    input: SourceControlCloneRepositoryInput,
    /** Where a relative clone source resolves from: the folder the destination is in. */
    cwd: string,
    destinationPath: string,
    cloneUrl: string,
    options?: SourceControlCloneOptions,
    env: NodeJS.ProcessEnv = CLONE_ENV,
  ) {
    const onProgress = options?.onProgress;
    // Git mixes progress and diagnostics on stderr; retain non-progress tail lines for failure details.
    const stderrTail: Array<string> = [];
    let filterPercent: number | null = null;
    const onStderrLine = (line: string) => {
      const parsed = parseGitCloneProgressLine(line);
      if (parsed && isGitFilterProgressLine(line)) filterPercent = parsed.percent;
      if (parsed) return onProgress ? onProgress(parsed) : Effect.void;
      return Effect.sync(() => {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("Cloning into")) return;
        // Git echoes the remote in some failures; the tail becomes user-facing text.
        stderrTail.push(redactUrlCredentials(trimmed));
        if (stderrTail.length > 4) stderrTail.shift();
      });
    };
    // Git misreads @ in a pathless URL's query as userinfo and echoes its suffix as the host.
    // It also matches schemes case-sensitively (`GIT_ALLOW_PROTOCOL`, remote helpers): `HTTPS://`
    // is refused as an unknown transport, though URL schemes are case-insensitive.
    const normalizedCloneUrl = cloneUrl
      .replace(/^[a-z][a-z0-9+.-]*(?=:\/\/)/i, (scheme) => scheme.toLowerCase())
      .replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)\?/i, "$1/?");
    const provider = input.provider ?? SourceControlProviderKind.make("unknown");
    const timeoutMs = options?.timeoutMs === undefined ? CLONE_TIMEOUT_MS : options.timeoutMs;
    const clone = git
      .execute({
        operation: "SourceControlRepositoryService.cloneRepository",
        cwd,
        args: ["clone", "--progress", "--", normalizedCloneUrl, destinationPath],
        // The deadline is applied below so a timeout is reported as one, not as git's last line.
        timeoutMs: null,
        // Buffered output is unused and progress can be huge; cap it while retaining line callbacks.
        maxOutputBytes: 256 * 1024,
        appendTruncationMarker: true,
        keepLineCallbacksAfterTruncation: true,
        env,
        progress: { onStderrLine },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new SourceControlRepositoryError({
              operation: "cloneRepository",
              provider,
              detail:
                stderrTail.length > 0
                  ? stderrTail.join(" ")
                  : "The repository could not be cloned.",
              cause,
            }),
        ),
      );
    const watchedClone = onProgress
      ? clone.pipe(
          Effect.raceFirst(
            watchLfsDownload(destinationPath, (partialBytes) =>
              onProgress(gitLfsDownloadProgressLine(partialBytes, filterPercent)),
            ),
          ),
        )
      : clone;
    if (timeoutMs === null) return yield* watchedClone;
    // Interrupting the clone closes the scope that owns git, which kills it.
    return yield* watchedClone.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new SourceControlRepositoryError({
              operation: "cloneRepository",
              provider,
              detail: `The clone timed out after ${Duration.format(Duration.millis(timeoutMs))}.`,
            }),
          ),
      }),
    );
  });

  const cloneRepository = Effect.fn("SourceControlRepositoryService.cloneRepository")(function* (
    input: SourceControlCloneRepositoryInput,
    options?: SourceControlCloneOptions,
  ) {
    const restricted = options?.restrictProtocols === true;
    // Checked before preparing, which creates parent folders.
    const requestedUrl = input.remoteUrl?.trim();
    if (
      restricted &&
      (input.repository !== undefined ||
        requestedUrl === undefined ||
        !isSafeAutoCloneUrl(requestedUrl))
    ) {
      return yield* new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider: input.provider ?? SourceControlProviderKind.make("unknown"),
        detail:
          "This repository address cannot be cloned automatically. Only https:// and ssh:// addresses without credentials can.",
      });
    }
    const prepared = yield* prepareClone(input);
    const provider = input.provider ?? SourceControlProviderKind.make("unknown");
    // Git writes into a folder only this clone owns, beside the destination, so a clone that
    // fails or stops never touched the destination, nor anything that arrived there meanwhile.
    return yield* Effect.acquireUseRelease(
      fileSystem
        .makeTempDirectory({
          directory: path.dirname(prepared.destinationPath),
          prefix: ".t3-clone-",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new SourceControlRepositoryError({
                operation: "cloneRepository",
                provider,
                detail: "The clone could not start next to its destination.",
                cause,
              }),
          ),
        ),
      (staging) =>
        (options?.onStagingCreated?.(staging) ?? Effect.void).pipe(
          Effect.andThen(
            cloneThenLand(
              input,
              prepared,
              path.join(staging, path.basename(prepared.destinationPath)),
              options,
            ),
          ),
        ),
      (staging) =>
        fileSystem.remove(staging, { recursive: true, force: true }).pipe(
          // Interrupted git may hold its files a moment longer.
          Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 5 }),
          Effect.ignoreCause({ log: true }),
        ),
    );
  });

  /**
   * Moves a finished checkout into the destination, only while that is missing or an empty
   * folder: POSIX rename refuses a folder with anything in it. Windows renames onto no folder,
   * so an empty one is removed first, by rmdir(2), which also refuses one with anything in it.
   */
  const land = (staged: string, destinationPath: string, provider: SourceControlProviderKind) => {
    const occupied = (cause: unknown) =>
      new SourceControlRepositoryError({
        operation: "cloneRepository",
        provider,
        detail:
          "Something else arrived in the destination folder while the repository was cloning, so the clone was not put there.",
        cause,
      });
    return fileSystem
      .rename(staged, destinationPath)
      .pipe(
        Effect.catch(() =>
          Effect.tryPromise({ try: () => NodeFSP.rmdir(destinationPath), catch: occupied }).pipe(
            Effect.andThen(
              fileSystem.rename(staged, destinationPath).pipe(Effect.mapError(occupied)),
            ),
          ),
        ),
      );
  };

  const cloneThenLand = Effect.fn("SourceControlRepositoryService.cloneThenLand")(function* (
    input: SourceControlCloneRepositoryInput,
    prepared: SourceControlPreparedClone,
    staged: string,
    options: SourceControlCloneOptions | undefined,
  ) {
    const restricted = options?.restrictProtocols === true;
    const provider = input.provider ?? SourceControlProviderKind.make("unknown");
    const candidate = fallbackClone(input, prepared);
    const fallback =
      restricted && candidate !== null && !isSafeAutoCloneUrl(candidate.url) ? null : candidate;
    const primaryEnv = restricted ? RESTRICTED_CLONE_ENV : CLONE_ENV;
    const fallbackEnv = restricted
      ? RESTRICTED_CLONE_ENV
      : fallback?.protocol === "ssh"
        ? SSH_FALLBACK_ENV
        : CLONE_ENV;
    // Relative sources resolve from the destination's folder, as they did before staging.
    const cwd = path.dirname(prepared.destinationPath);
    const primary = runClone(input, cwd, staged, prepared.cloneUrl, options, primaryEnv).pipe(
      Effect.as(prepared.remoteUrl),
    );
    const cloned =
      fallback === null
        ? primary
        : primary.pipe(
            Effect.catchIf(
              (error) => isRetryableFallbackError(fallback, error),
              (primaryError) =>
                // Whatever the first attempt left is in the staging folder, which is this clone's.
                fileSystem.remove(staged, { recursive: true, force: true }).pipe(
                  Effect.ignore,
                  Effect.andThen(runClone(input, cwd, staged, fallback.url, options, fallbackEnv)),
                  Effect.as(redactRemoteUrl(fallback.url)),
                  Effect.mapError(
                    (fallbackError) =>
                      new SourceControlRepositoryError({
                        operation: "cloneRepository",
                        provider: primaryError.provider,
                        detail: fallbackFailureDetail(fallback, primaryError, fallbackError),
                        cause: fallbackError.cause,
                      }),
                  ),
                ),
            ),
          );
    const remoteUrl = yield* restricted
      ? cloned.pipe(Effect.mapError((error) => restrictedCloneFailure(error, prepared.cloneUrl)))
      : cloned;
    yield* options?.beforeLand?.(staged) ?? Effect.void;
    // Landed and reported together: the caller's cleanup then knows the checkout is its own.
    yield* Effect.uninterruptible(
      land(staged, prepared.destinationPath, provider).pipe(
        Effect.andThen(options?.onLanded ?? Effect.void),
      ),
    );

    // A ref list read while the clone ran saw an unborn HEAD and no refs.
    yield* git.invalidateRefs(prepared.destinationPath);
    return {
      cwd: prepared.destinationPath,
      remoteUrl,
      repository: prepared.repository,
    };
  });

  const unprepareClone: SourceControlRepositoryService["Service"]["unprepareClone"] = Effect.fn(
    "SourceControlRepositoryService.unprepareClone",
  )(function* (prepared) {
    const folders = [
      ...(prepared.destinationExisted ? [] : [prepared.destinationPath]),
      ...prepared.createdDirectories.toReversed(),
    ];
    // rmdir(2) itself, never unlink: it leaves a file, a symlink, or a folder anything arrived in.
    for (const folder of folders) {
      yield* Effect.tryPromise({ try: () => NodeFSP.rmdir(folder), catch: () => folder }).pipe(
        Effect.ignore,
      );
    }
  });

  const publishRepository = Effect.fn("SourceControlRepositoryService.publishRepository")(
    function* (input: SourceControlPublishRepositoryInput) {
      const providerKind = yield* ensureConcreteProvider({
        operation: "publishRepository",
        provider: input.provider,
      });
      const provider = yield* providers.get(providerKind);
      const urls = yield* provider.createRepository({
        cwd: input.cwd,
        repository: input.repository.trim(),
        visibility: input.visibility,
      });
      const remoteUrl = selectRemoteUrl(urls, input.protocol);
      const remoteName = yield* git.ensureRemote({
        cwd: input.cwd,
        preferredName: input.remoteName?.trim() || "origin",
        url: remoteUrl,
      });

      // Empty repos cannot push HEAD; report partial success because the remote already exists.
      const hasCommits = yield* git
        .execute({
          operation: "SourceControlRepositoryService.publishRepository.headCheck",
          cwd: input.cwd,
          args: ["rev-parse", "--verify", "HEAD"],
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (!hasCommits) {
        const details = yield* git.statusDetails(input.cwd).pipe(Effect.orElseSucceed(() => null));
        return {
          repository: toRepositoryInfo(providerKind, urls),
          remoteName,
          remoteUrl,
          branch: details?.branch ?? "main",
          status: "remote_added" as const,
        };
      }

      const push = (pushUrl: string) =>
        git.pushCurrentBranch(input.cwd, null, { remoteName }).pipe(
          Effect.map((result) => ({ branch: result.branch, remoteUrl: pushUrl })),
          Effect.mapError(
            (cause) =>
              new SourceControlRepositoryError({
                operation: "publishRepository",
                provider: providerKind,
                detail: publishPushFailureDetail({
                  urls,
                  remoteName,
                  remoteUrl: pushUrl,
                  reason: cause.reason,
                }),
                cause,
              }),
          ),
        );

      // Like clone, an auto-selected SSH remote switches to HTTPS when SSH is refused;
      // otherwise the remote keeps failing every later fetch and push.
      const canSwitchToHttps = input.protocol !== "ssh" && remoteUrl === urls.sshUrl;
      const pushed = yield* push(remoteUrl).pipe(
        Effect.catchIf(
          (error) => canSwitchToHttps && isSshRejection(error),
          (sshError) =>
            git
              .execute({
                operation: "SourceControlRepositoryService.publishRepository.switchToHttps",
                cwd: input.cwd,
                args: ["remote", "set-url", remoteName, urls.url],
              })
              .pipe(
                Effect.mapError(() => sshError),
                Effect.andThen(push(urls.url)),
              ),
        ),
      );

      return {
        repository: toRepositoryInfo(providerKind, urls),
        remoteName,
        remoteUrl: pushed.remoteUrl,
        branch: pushed.branch,
        status: "pushed" as const,
      };
    },
  );

  // Forwarders retain the underlying operation spans.
  return SourceControlRepositoryService.of({
    lookupRepository: Effect.fnUntraced(function* (input) {
      return yield* lookupRepository(input).pipe(
        mapRepositoryError("lookupRepository", input.provider),
      );
    }),
    prepareClone: Effect.fnUntraced(function* (input) {
      return yield* prepareClone(input).pipe(
        mapRepositoryError(
          "cloneRepository",
          input.provider ?? SourceControlProviderKind.make("unknown"),
        ),
      );
    }),
    cloneRepository: Effect.fnUntraced(function* (input, options) {
      return yield* cloneRepository(input, options).pipe(
        mapRepositoryError(
          "cloneRepository",
          input.provider ?? SourceControlProviderKind.make("unknown"),
        ),
      );
    }),
    unprepareClone,
    publishRepository: Effect.fnUntraced(function* (input) {
      return yield* publishRepository(input).pipe(
        mapRepositoryError("publishRepository", input.provider),
      );
    }),
  });
});

export const layer = Layer.effect(SourceControlRepositoryService, make);
