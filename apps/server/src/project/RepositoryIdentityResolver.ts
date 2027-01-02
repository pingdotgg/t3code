import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { SourceControlProviderError } from "@t3tools/contracts/sourceControl";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import { isScpLikeCloneUrl, withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import {
  canonicalRepositoryPath,
  canonicalScpRepositoryPath,
  normalizeGitRemoteUrl,
} from "@t3tools/shared/git";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { gitVersionAtLeast } from "../vcs/GitVcsDriverCore.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY = 512;
// Minute-by-minute sweeps need cached hits; clone, publish and PR discovery force refresh.
const DEFAULT_POSITIVE_CACHE_TTL = Duration.minutes(15);
const DEFAULT_NEGATIVE_CACHE_TTL = Duration.minutes(1);
// Pull request reads resolve every project and tracked folder at once, and entries filled
// together expire together; uncapped, that started hundreds of Git processes in one burst.
const GIT_PROCESS_CONCURRENCY = 4;
// `rev-parse`, two bare-repository probes, `remote` and `config`.
const GIT_CHECKS_PER_FOLDER = 5;

// The stamp covers the config files behind the answer, and is undefined when something else can
// change it too. While it matches, a miss keeps the positive TTL and a refresh starts no Git.
interface ResolvedIdentity {
  readonly identity: RepositoryIdentity | null;
  readonly stamp: string | undefined;
}

const REMOTE_CONFIG_PATTERN = "^(remote\\..*\\.(url|gh-resolved)|include(if\\..*)?\\.path)$";
const INCLUDE_CONFIG_LINE = /^include(?:if\..*)?\.path(?: |$)/u;

// Git did not answer (a stalled disk or FUSE mount), so the repository is unknown, not missing.
export class RepositoryIdentityUnavailableError extends Schema.TaggedError<RepositoryIdentityUnavailableError>()(
  "RepositoryIdentityUnavailableError",
  {
    cwd: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Git did not answer while reading the repository identity.";
  }
}

export interface RepositoryIdentityResolverOptions {
  readonly cacheCapacity?: number;
  readonly refine?: (
    identity: RepositoryIdentity,
  ) => Effect.Effect<RepositoryIdentity, SourceControlProviderError>;
}

export class RepositoryIdentityResolver extends Context.Service<
  RepositoryIdentityResolver,
  {
    readonly resolve: (
      cwd: string,
      options?: { readonly refresh?: boolean },
    ) => Effect.Effect<RepositoryIdentity | null, RepositoryIdentityUnavailableError>;
  }
>()("t3/project/RepositoryIdentityResolver") {}

// Local paths such as GitButler's gb-local=. would give unrelated repos the same identity.
function isLocalRemoteUrl(url: string): boolean {
  if (/^file:/i.test(url)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return false;
  if (/^[a-z]:[\\/]/i.test(url)) return true;
  // Git treats `host:path` as scp-style only when the colon precedes any slash.
  const colonIndex = url.indexOf(":");
  const slashIndex = url.search(/[\\/]/);
  return colonIndex === -1 || (slashIndex !== -1 && slashIndex < colonIndex);
}

// `github:owner/repo` reads as scp syntax with a dotless host; an explicit `https://gitlab/` does not.
function isInsteadOfShorthand(url: string): boolean {
  return (
    !/^[a-z][a-z0-9+.-]*:\/\//i.test(url) &&
    parseGitRemoteHost(url)?.hostname.includes(".") === false
  );
}

const isRecognizedRemote = (url: string) =>
  (sourceControlDefinitions.recognizeRemote(url)?.kind ?? "unknown") !== "unknown";

// `git remote -v` applies url.*.insteadOf, which can point a GitHub remote at a proxy or mirror.
// A recognized configured URL wins unless it is a shorthand like `github:` rewritten to a forge.
function parseConfiguredRemoteUrls(config: string, emptyClears: boolean): Map<string, string> {
  const urls = new Map<string, string>();
  for (const line of config.split("\n")) {
    const match = /^remote\.([^ ]+)\.url(?: (.*))?$/u.exec(line);
    if (!match?.[1]) continue;
    // Git fetches from the first of several configured URLs; from Git 2.46 an empty value clears
    // the ones before it.
    if (!match[2]) {
      if (emptyClears) urls.delete(match[1]);
    } else if (!urls.has(match[1])) {
      urls.set(match[1], match[2]);
    }
  }
  return urls;
}

function parseRemoteFetchUrls(
  stdout: string,
  configuredUrls: ReadonlyMap<string, string>,
): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    // Git uses a tab before the URL and one space before the direction; both can occur in URLs.
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) continue;
    const [, remoteName = "", fetchUrl = "", direction = ""] = match;
    const configuredUrl = configuredUrls.get(remoteName);
    const remoteUrl =
      configuredUrl !== undefined &&
      isRecognizedRemote(configuredUrl) &&
      !(isInsteadOfShorthand(configuredUrl) && isRecognizedRemote(fetchUrl))
        ? configuredUrl
        : fetchUrl;
    if (
      direction !== "fetch" ||
      remoteName.length === 0 ||
      remoteUrl.length === 0 ||
      isLocalRemoteUrl(remoteUrl)
    ) {
      continue;
    }
    // The identity names the remote, not the login used to reach it.
    remotes.set(remoteName, withoutRemoteUrlCredentials(remoteUrl));
  }
  return remotes;
}

// `gh repo set-default` marks one remote with `base`, or with OWNER/REPO when it picked a
// parent repository. gh reads PRs from that repository, so the identity follows the mark when
// a remote fetches it. The locator must name a real remote: review checkouts fetch through it.
function pickMarkedRemote(
  remotes: ReadonlyMap<string, string>,
  resolved: string,
): { readonly remoteName: string; readonly remoteUrl: string } | null {
  const marks = resolved.split("\n").flatMap((line) => {
    const match = /^remote\.(.+)\.gh-resolved\s+(\S+)$/u.exec(line.trim());
    const remoteUrl = match?.[1] === undefined ? undefined : remotes.get(match[1]);
    return match?.[1] && match[2] && remoteUrl
      ? [{ remoteName: match[1], remoteUrl, value: match[2] }]
      : [];
  });
  // gh's choice is ambiguous with several marks; GitHubSourceControlProvider ignores them too.
  const [mark, ...others] = marks;
  if (!mark || others.length > 0) return null;
  if (mark.value === "base") return { remoteName: mark.remoteName, remoteUrl: mark.remoteUrl };
  // Compare hosts with HTTP ports kept: one hostname can serve separate forges on two ports.
  const host = parseGitRemoteHost(mark.remoteUrl)?.host;
  const markedPath = mark.value.toLowerCase();
  const [remoteName, remoteUrl] =
    [...remotes.entries()].find(
      ([, url]) =>
        parseGitRemoteHost(url)?.host === host &&
        normalizeGitRemoteUrl(url).split("/").slice(1).join("/") === markedPath,
    ) ?? [];
  return remoteName && remoteUrl ? { remoteName, remoteUrl } : null;
}

function pickPrimaryRemote(
  remotes: ReadonlyMap<string, string>,
  resolved: string,
): { readonly remoteName: string; readonly remoteUrl: string } | null {
  const marked = pickMarkedRemote(remotes, resolved);
  if (marked) return marked;

  for (const preferredRemoteName of ["upstream", "origin"] as const) {
    const remoteUrl = remotes.get(preferredRemoteName);
    if (remoteUrl) {
      return { remoteName: preferredRemoteName, remoteUrl };
    }
  }

  const [remoteName, remoteUrl] =
    [...remotes.entries()].toSorted(([left], [right]) => left.localeCompare(right))[0] ?? [];
  return remoteName && remoteUrl ? { remoteName, remoteUrl } : null;
}

function repositoryPathOf(canonicalKey: string, remoteUrl: string): string {
  const [host = "", ...segments] = canonicalKey.split("/");
  const canonicalPath = segments.join("/");
  const displayPath = repositoryPathFromRemoteUrl(remoteUrl);
  if (displayPath === null) return canonicalPath;
  const scp = isScpLikeCloneUrl(remoteUrl);
  const expected = canonicalRepositoryPath(canonicalPath);
  // A host that names repositories literally keeps the `.git` the display path drops.
  return (
    [displayPath, `${displayPath}.git`].find(
      (path) =>
        (scp ? canonicalScpRepositoryPath(host, path) : canonicalRepositoryPath(path)) === expected,
    ) ?? canonicalPath
  );
}

// A leading `-` on the user or host would be read by ssh as an option.
const SSH_REMOTE = /^((?:ssh:\/\/)?)((?:[^-@/:][^@/:]*@)?)([A-Za-z0-9][A-Za-z0-9._-]*)([:/].*)$/su;
const SSH_HOST_NAME = /^[a-z0-9][a-z0-9.-]*$/u;
const IPV4 = /^[\d.]+$/u;

// Keys an SSH remote by the host its ssh config alias (`Host github.com-personal`) points at.
// A dotted host may be a forge whose SSH endpoint has another name, so only a public forge
// replaces it. `ssh -G` prints the configuration it would use and opens no connection.
const sshResolvedRemoteUrl = Effect.fn("RepositoryIdentityResolver.sshResolvedRemoteUrl")(
  function* (remoteUrl: string) {
    const match = isSshRemoteUrl(remoteUrl) ? SSH_REMOTE.exec(remoteUrl.trim()) : null;
    if (!match) return remoteUrl;
    const [, scheme = "", user = "", host = "", rest = ""] = match;
    if (sourceControlDefinitions.findByPublicHost(host)) return remoteUrl;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const result = yield* processRunner
      .run({
        command: "ssh",
        args: ["-G", `${user}${host}`],
        timeout: Duration.seconds(5),
        maxOutputBytes: 64_000,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.option);
    if (result._tag === "None" || result.value.code !== 0) return remoteUrl;
    const hostName = result.value.stdout
      .split("\n")
      .find((line) => line.startsWith("hostname "))
      ?.slice("hostname ".length)
      .trim()
      .toLowerCase();
    if (
      hostName === undefined ||
      !SSH_HOST_NAME.test(hostName) ||
      IPV4.test(hostName) ||
      hostName === host.toLowerCase() ||
      (host.includes(".") && !sourceControlDefinitions.findByPublicHost(hostName))
    ) {
      return remoteUrl;
    }
    return `${scheme}${user}${hostName}${rest}`;
  },
);

function buildRepositoryOrigin(
  originUrl: string | undefined,
  originKeyUrl: string | undefined,
  canonicalKey: string,
): RepositoryIdentity["origin"] {
  if (!originUrl) return undefined;
  const originKey = sourceControlDefinitions.repositoryKeyFromRemote(originKeyUrl ?? originUrl);
  if (originKey === canonicalKey) return undefined;
  const displayName = repositoryPathOf(originKey, originUrl);
  return { canonicalKey: originKey, remoteUrl: originUrl, ...(displayName ? { displayName } : {}) };
}

function buildRepositoryIdentity(input: {
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly keyUrl: string;
  readonly originUrl: string | undefined;
  readonly originKeyUrl: string | undefined;
  readonly rootPath: string;
}): RepositoryIdentity {
  const canonicalKey = sourceControlDefinitions.repositoryKeyFromRemote(input.keyUrl);
  const sourceControlProvider = sourceControlDefinitions.recognizeRemote(input.remoteUrl);
  const repositoryPath = repositoryPathOf(canonicalKey, input.remoteUrl);
  const repositoryPathSegments = repositoryPath.split("/").filter((segment) => segment.length > 0);
  const [owner] = repositoryPathSegments;
  const repositoryName = repositoryPathSegments.at(-1);
  const origin = buildRepositoryOrigin(input.originUrl, input.originKeyUrl, canonicalKey);

  return {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: input.remoteName,
      remoteUrl: input.remoteUrl,
    },
    rootPath: input.rootPath,
    ...(repositoryPath ? { displayName: repositoryPath } : {}),
    ...(sourceControlProvider ? { provider: sourceControlProvider.kind } : {}),
    ...(owner ? { owner } : {}),
    ...(repositoryName ? { name: repositoryName } : {}),
    ...(origin ? { origin } : {}),
  };
}

const webPortOf = (address: string) =>
  /^https?:\/\//iu.test(address) ? (URL.parse(address)?.port ?? "") : "";

// Keys omit ports, so an origin on another server of the same host can share the primary's key.
// Runs after refinement, which knows the web port behind an SSH primary.
function withSameKeyOrigin(
  identity: RepositoryIdentity,
  originUrl: string | undefined,
): RepositoryIdentity {
  const { canonicalKey, displayName, locator, webUrl } = identity;
  if (
    originUrl === undefined ||
    originUrl === locator.remoteUrl ||
    webPortOf(originUrl) === webPortOf(webUrl ?? locator.remoteUrl)
  ) {
    return identity;
  }
  const origin = { canonicalKey, remoteUrl: originUrl, ...(displayName ? { displayName } : {}) };
  return { ...identity, origin };
}

class RepositoryIdentityCacheKey extends Data.Class<{
  readonly rootPath: string;
  readonly isBare: boolean;
}> {}

const gitEnv = (platform: NodeJS.Platform): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...unsetInheritedRepositoryEnv(process.env, platform),
    ...explicitBareRepositoryEnv(process.env, platform),
    // `git config` alone reads only the file `GIT_CONFIG` names, and `git remote` reads all of them.
    GIT_CONFIG: undefined,
  };
  if (platform === "win32") {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase() === "GIT_CONFIG") env[key] = undefined;
    }
  }
  return env;
};

const runGitProbe = (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  cwd: string,
  input: ProcessRunner.ProcessRunInput,
) =>
  processRunner.run({ ...input, timeoutBehavior: "timedOutResult" }).pipe(
    Effect.mapError((cause) => new RepositoryIdentityUnavailableError({ cwd, cause })),
    Effect.filterOrFail(
      (result) => !result.timedOut,
      () => new RepositoryIdentityUnavailableError({ cwd }),
    ),
  );

// Git replaces a config file on every write, sometimes within one filesystem clock tick.
const statStamp = (fileSystem: FileSystem.FileSystem, target: string) =>
  fileSystem.stat(target).pipe(
    Effect.map(({ type, mtime, size, ino }) =>
      Option.match(mtime, {
        onNone: () => undefined,
        onSome: (date) => `${type}:${date.getTime()}:${size}:${Option.getOrUndefined(ino)}`,
      }),
    ),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("missing")),
    Effect.orElseSucceed(() => undefined),
  );

// Git finds a worktree by its .git entry and, before 2.38, any Git directory by its HEAD, here or in
// a parent. Reading a link fails with NotFound only when there is no entry at all, so a dangling
// symlink counts as one. Every other outcome leaves the answer to Git.
const hasNoGitDirectory = Effect.fn("RepositoryIdentityResolver.hasNoGitDirectory")(
  function* (cwd: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let folder = yield* fileSystem.realPath(cwd);
    while (true) {
      for (const entry of [".git", "HEAD"]) {
        const isMissing = yield* fileSystem.readLink(path.join(folder, entry)).pipe(
          Effect.as(false),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(true)),
        );
        if (!isMissing) return false;
      }
      const parent = path.dirname(folder);
      if (parent === folder) return true;
      folder = parent;
    }
  },
  Effect.orElseSucceed(() => false),
);

const resolveRepositoryIdentityCacheKey = Effect.fn("RepositoryIdentityResolver.resolveCacheKey")(
  function* (cwd: string, hadNoRepository: boolean) {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = gitEnv(yield* HostProcess.Platform);

    // `git -C` cannot enter a missing folder or a file, so every probe below would fail.
    const isFolder = yield* fileSystem.stat(cwd).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      Effect.orElseSucceed(() => true),
    );
    if (!isFolder) return null;

    // Starting Git in a plain folder can take seconds on macOS. Only a folder Git already found
    // nothing in pays for this walk.
    if (hadNoRepository && (yield* hasNoGitDirectory(cwd))) return null;

    // git is always a real executable; cmd shell mode would split spaced paths on re-tokenization.
    const topLevelResult = yield* runGitProbe(processRunner, cwd, {
      command: "git",
      args: ["-C", cwd, "rev-parse", "--show-toplevel"],
      env,
    });
    if (topLevelResult.code === 0) {
      // Git appends LF on every platform; a preceding CR belongs to the path.
      const rootPath = topLevelResult.stdout.replace(/\n$/, "");
      return rootPath.length > 0
        ? new RepositoryIdentityCacheKey({ rootPath, isBare: false })
        : null;
    }

    // Explicit Git directories preserve safe.bareRepository=explicit for both layouts.
    for (const [gitDir, entry] of [
      [".", "HEAD"],
      [".git", ".git"],
    ] as const) {
      // An explicit --git-dir fails unless the folder has this entry; a symlink counts even
      // when its target is missing, as git reads a symlinked HEAD's target text.
      const target = path.join(cwd, entry);
      const hasEntry = yield* fileSystem.exists(target).pipe(
        Effect.flatMap((exists) =>
          exists
            ? Effect.succeed(true)
            : fileSystem.readLink(target).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
        ),
        Effect.orElseSucceed(() => true),
      );
      if (!hasEntry) continue;
      const bareResult = yield* runGitProbe(processRunner, cwd, {
        command: "git",
        args: [
          "-C",
          cwd,
          `--git-dir=${gitDir}`,
          "rev-parse",
          "--is-bare-repository",
          "--absolute-git-dir",
        ],
        env,
      });
      if (bareResult.code !== 0) continue;

      const [isBare, ...rootLines] = bareResult.stdout.split("\n");
      const rootPath = rootLines.join("\n").replace(/\n$/, "");
      // A checkout's .git directory contains remotes but is not a project root.
      return isBare === "true" && rootPath.length > 0
        ? new RepositoryIdentityCacheKey({ rootPath, isBare: true })
        : null;
    }
    return null;
  },
);

const resolveRepositoryIdentityFromCacheKey = Effect.fn(
  "RepositoryIdentityResolver.resolveFromCacheKey",
)(function* (
  cacheKey: RepositoryIdentityCacheKey,
  configStamp: string | undefined,
  refine: NonNullable<RepositoryIdentityResolverOptions["refine"]>,
): Effect.fn.Return<
  ResolvedIdentity,
  RepositoryIdentityUnavailableError,
  ProcessRunner.ProcessRunner
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const env = gitEnv(yield* HostProcess.Platform);
  const gitInput = (args: ReadonlyArray<string>) => ({
    command: "git",
    args: ["-C", cacheKey.rootPath, ...(cacheKey.isBare ? ["--git-dir=."] : []), ...args],
    env,
  });
  const runGit = (args: ReadonlyArray<string>) =>
    processRunner.run({ ...gitInput(args), timeoutBehavior: "timedOutResult" }).pipe(Effect.option);
  const [remoteResult, configResult] = yield* Effect.all(
    [
      runGitProbe(processRunner, cacheKey.rootPath, gitInput(["remote", "-v"])),
      runGit(["config", "--get-regexp", REMOTE_CONFIG_PATTERN]),
    ],
    { concurrency: "unbounded" },
  );
  if (remoteResult.code !== 0) {
    return { identity: null, stamp: undefined };
  }

  // Exits 1 when no key matches.
  const resolved =
    configResult._tag === "Some" && configResult.value.code === 0 ? configResult.value.stdout : "";
  const version = resolved.split("\n").some((line) => /^remote\.[^ ]+\.url ?$/u.test(line))
    ? yield* runGit(["version"])
    : Option.none();
  const emptyClears = version._tag === "Some" && gitVersionAtLeast(version.value.stdout, 46);
  const remotes = parseRemoteFetchUrls(
    remoteResult.stdout,
    parseConfiguredRemoteUrls(resolved, emptyClears),
  );
  const remote = pickPrimaryRemote(remotes, resolved);
  // The stamp cannot see a file that an include pulls in, so a config with one keeps retrying.
  const stamp =
    configResult._tag === "Some" &&
    (configResult.value.code === 0 || configResult.value.code === 1) &&
    !resolved.split("\n").some((line) => INCLUDE_CONFIG_LINE.test(line))
      ? configStamp
      : undefined;
  if (!remote) return { identity: null, stamp };
  const originUrl = remotes.get("origin");
  const keyUrl = yield* sshResolvedRemoteUrl(remote.remoteUrl);
  const originKeyUrl =
    originUrl === undefined || originUrl === remote.remoteUrl
      ? keyUrl
      : yield* sshResolvedRemoteUrl(originUrl);
  const identity = buildRepositoryIdentity({
    ...remote,
    keyUrl,
    originUrl,
    originKeyUrl,
    rootPath: cacheKey.rootPath,
  });
  const refined = yield* refine(identity).pipe(Effect.orElseSucceed(() => identity));
  // Other hosts also depend on the user's ssh config and forge logins, and Forgejo's web address
  // comes from its login even on its public host.
  const onPublicHosts = [remote.remoteUrl, originUrl ?? remote.remoteUrl].every((url) => {
    const host = sourceControlDefinitions.findByPublicHost(parseGitRemoteHost(url)?.hostname ?? "");
    return host !== undefined && host.kind !== "forgejo";
  });
  return {
    identity: identity.origin ? refined : withSameKeyOrigin(refined, originUrl),
    stamp: onPublicHosts ? stamp : undefined,
  };
});

export const make = Effect.fn("RepositoryIdentityResolver.make")(function* (
  options: RepositoryIdentityResolverOptions = {},
) {
  const unboundedRunner = yield* ProcessRunner.ProcessRunner;
  const gitProcesses = yield* Semaphore.make(GIT_PROCESS_CONCURRENCY);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cacheCapacity = options.cacheCapacity ?? DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY;
  const refine = options.refine ?? Effect.succeed;
  // Git stuck on a dead drive can survive its kill. The arguments name the folder, so a check
  // never starts again beside its own stuck process, and different checks still run together.
  const gitSemaphores = yield* Cache.make({
    capacity: cacheCapacity * GIT_CHECKS_PER_FOLDER,
    lookup: (_command: string) => Semaphore.make(1),
  });
  const processRunner = ProcessRunner.ProcessRunner.of({
    // Untraced: the wrapped runner already spans each process.
    run: Effect.fnUntraced(function* (input) {
      if (input.command !== "git") return yield* unboundedRunner.run(input);
      const pollSemaphore = yield* Cache.get(gitSemaphores, input.args.join("\0"));
      return yield* unboundedRunner.run({ ...input, pollSemaphore });
    }, gitProcesses.withPermits(1)),
  });
  const timeToLive =
    <A>(isMiss: (value: A) => boolean) =>
    (exit: Exit.Exit<A, unknown>) =>
      Exit.match(exit, {
        onSuccess: (value) =>
          isMiss(value) ? DEFAULT_NEGATIVE_CACHE_TTL : DEFAULT_POSITIVE_CACHE_TTL,
        onFailure: () => Duration.zero,
      });

  // Outlives the short TTL of a miss, so the next lookup knows Git found nothing here.
  const foldersWithoutRepository = yield* Cache.make({
    capacity: cacheCapacity,
    lookup: (_cwd: string) => Effect.succeed(true),
  });
  const repositoryRootCache = yield* Cache.makeWith<
    string,
    RepositoryIdentityCacheKey | null,
    RepositoryIdentityUnavailableError
  >(
    (cwd) =>
      Cache.has(foldersWithoutRepository, cwd).pipe(
        Effect.flatMap((hadNoRepository) =>
          resolveRepositoryIdentityCacheKey(cwd, hadNoRepository),
        ),
        Effect.tap((cacheKey) =>
          cacheKey === null
            ? Cache.set(foldersWithoutRepository, cwd, true)
            : Cache.invalidate(foldersWithoutRepository, cwd),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    {
      capacity: cacheCapacity,
      timeToLive: timeToLive((cacheKey: RepositoryIdentityCacheKey | null) => cacheKey === null),
    },
  );

  // Global and system config can add a remote or an include to every repository. Git names
  // those files whether or not they exist yet; when it cannot, misses keep the short TTL.
  const sharedConfigFiles = yield* Effect.cached(
    Effect.gen(function* () {
      const env = gitEnv(yield* HostProcess.Platform);
      const [global, system] = yield* Effect.forEach(
        ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"],
        (name) =>
          processRunner
            .run({ command: "git", args: ["var", name], env, timeoutBehavior: "timedOutResult" })
            .pipe(
              // Exits 1 when the source is disabled, such as with GIT_CONFIG_NOSYSTEM.
              Effect.map((result) =>
                result.code === 0 || result.code === 1
                  ? result.stdout.split("\n").filter((line) => line.length > 0)
                  : undefined,
              ),
              Effect.orElseSucceed(() => undefined),
            ),
        { concurrency: "unbounded" },
      );
      const files = global && system ? [...global, ...system] : undefined;
      // Git reads a relative path from each repository it runs in; a stat here would not.
      return files?.every((file) => path.isAbsolute(file)) ? files : undefined;
    }),
  );

  // `git config --worktree` writes `config.worktree` once extensions.worktreeConfig is on. A
  // linked worktree's `.git` is a file, so it has no stamp and keeps the short TTL.
  const configStamp = Effect.fnUntraced(function* ({
    rootPath,
    isBare,
  }: RepositoryIdentityCacheKey) {
    const gitDir = isBare ? rootPath : path.join(rootPath, ".git");
    const config = yield* statStamp(fileSystem, path.join(gitDir, "config"));
    if (!config?.startsWith("File:")) return undefined;
    const shared = yield* sharedConfigFiles;
    if (shared === undefined) return undefined;
    const stamps = yield* Effect.forEach(
      [path.join(gitDir, "config.worktree"), ...shared],
      (file) => statStamp(fileSystem, file),
    );
    return stamps.includes(undefined) ? undefined : [config, ...stamps].join("|");
  });

  const repositoryIdentityCache = yield* Cache.makeWith(
    (cacheKey: RepositoryIdentityCacheKey) =>
      // Stamped before Git reads the files, so a write in between changes the next comparison.
      configStamp(cacheKey).pipe(
        Effect.flatMap((stamp) => resolveRepositoryIdentityFromCacheKey(cacheKey, stamp, refine)),
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      ),
    {
      capacity: cacheCapacity,
      timeToLive: timeToLive(
        ({ identity, stamp }: ResolvedIdentity) => identity === null && stamp === undefined,
      ),
    },
  );

  // Below the root, a repository created in between would own the folder, so only Git can answer.
  const readUnchanged = Effect.fnUntraced(
    function* (cwd: string) {
      const cacheKey = Option.getOrNull(yield* Cache.getOption(repositoryRootCache, cwd));
      if (cacheKey === null || path.resolve(cwd) !== path.resolve(cacheKey.rootPath)) return null;
      const cached = Option.getOrNull(yield* Cache.getOption(repositoryIdentityCache, cacheKey));
      if (cached?.stamp === undefined) return null;
      return cached.stamp === (yield* configStamp(cacheKey)) ? cached : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const resolve: RepositoryIdentityResolver["Service"]["resolve"] = Effect.fnUntraced(
    function* (cwd, options) {
      if (options?.refresh) {
        const unchanged = yield* readUnchanged(cwd);
        if (unchanged !== null) return unchanged.identity;
        yield* Cache.invalidate(repositoryRootCache, cwd);
      }
      const cacheKey = yield* Cache.get(repositoryRootCache, cwd);
      if (cacheKey === null) return null;
      if (options?.refresh) yield* Cache.invalidate(repositoryIdentityCache, cacheKey);
      const cached = Option.getOrUndefined(
        yield* Cache.getOption(repositoryIdentityCache, cacheKey),
      );
      if (cached?.identity === null && cached.stamp !== undefined) {
        if (cached.stamp === (yield* configStamp(cacheKey))) return null;
        // Drops only the entry read above; a concurrent caller may have replaced it already.
        yield* Cache.invalidateWhen(repositoryIdentityCache, cacheKey, (entry) => entry === cached);
      }
      return (yield* Cache.get(repositoryIdentityCache, cacheKey)).identity;
    },
  );

  return RepositoryIdentityResolver.of({ resolve });
});

export const layer = Layer.effect(RepositoryIdentityResolver, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);
