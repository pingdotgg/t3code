import type { RepositoryIdentity, SourceControlProviderError } from "@t3tools/contracts";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { canonicalRepositoryPath, normalizeGitRemoteUrl } from "@t3tools/shared/git";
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

import * as ProcessRunner from "../processRunner.ts";
import {
  isLocalRemoteUrl,
  selectRequirementRemote,
  sourceControlDefinitions,
} from "../sourceControl/sourceControlDefinitions.ts";
import { gitVersionAtLeast } from "../vcs/GitVcsDriverCore.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";

const DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY = 512;
// Minute-by-minute sweeps need cached hits; clone, publish and PR discovery force refresh.
const DEFAULT_POSITIVE_CACHE_TTL = Duration.minutes(15);
const DEFAULT_NEGATIVE_CACHE_TTL = Duration.minutes(1);

// A repository without a usable remote. With a stamp of the config files that said so, the miss
// keeps the positive TTL until one of them changes, so sweeps stop re-running Git for it.
class Unresolved extends Data.Class<{ readonly stamp: string | undefined }> {}

const REMOTE_CONFIG_PATTERN = "^(remote\\..*\\.(url|gh-resolved)|include(if\\..*)?\\.path)$";
const INCLUDE_CONFIG_LINE = /^include(?:if\..*)?\.path(?: |$)/u;

export interface RepositoryIdentityResolverOptions {
  readonly cacheCapacity?: number;
  readonly refine?: (
    identity: RepositoryIdentity,
  ) => Effect.Effect<RepositoryIdentity, SourceControlProviderError>;
}

export class RepositoryIdentityResolver extends Context.Service<
  RepositoryIdentityResolver,
  {
    readonly resolve: <E = never>(
      cwd: string,
      options?: {
        readonly refresh?: boolean;
        readonly remoteOnly?: boolean;
        readonly onUnavailable?: (
          remote: RepositoryIdentity | null,
          reason?: "missing-directory" | "unavailable",
        ) => Effect.Effect<RepositoryIdentity | null, E>;
      },
    ) => Effect.Effect<RepositoryIdentity | null, E>;
  }
>()("t3/project/RepositoryIdentityResolver") {}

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

function parseRemoteFetchUrls(stdout: string, configuredUrls: ReadonlyMap<string, string>) {
  const remotes = new Map<string, string>();
  const fetchRemotes = new Map<string, string>();
  let hasLocalOrigin = false;
  for (const line of stdout.split(/\r?\n/)) {
    // Git uses a tab before the URL and one space before the direction; both can occur in URLs.
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) continue;
    const [, remoteName = "", fetchUrl = "", direction = ""] = match;
    if (direction !== "fetch" || !remoteName || !fetchUrl) continue;
    fetchRemotes.set(remoteName, fetchUrl);
    if (remoteName === "origin" && isLocalRemoteUrl(fetchUrl)) hasLocalOrigin = true;
    const configuredUrl = configuredUrls.get(remoteName);
    const remoteUrl =
      configuredUrl !== undefined &&
      isRecognizedRemote(configuredUrl) &&
      !(isInsteadOfShorthand(configuredUrl) && isRecognizedRemote(fetchUrl))
        ? configuredUrl
        : fetchUrl;
    if (isLocalRemoteUrl(remoteUrl)) continue;
    // The identity names the remote, not the login used to reach it.
    remotes.set(remoteName, withoutRemoteUrlCredentials(remoteUrl));
  }
  return { remotes, fetchRemotes, hasLocalOrigin };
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
  const canonicalPath = canonicalKey.split("/").slice(1).join("/");
  const displayPath = repositoryPathFromRemoteUrl(remoteUrl);
  if (displayPath === null) return canonicalPath;
  // A host that names repositories literally keeps the `.git` the display path drops.
  return (
    [displayPath, `${displayPath}.git`].find(
      (path) => canonicalRepositoryPath(path) === canonicalRepositoryPath(canonicalPath),
    ) ?? canonicalPath
  );
}

// A leading `-` on the user or host would be read by ssh as an option.
const SSH_REMOTE = /^((?:ssh:\/\/)?)((?:[^-@/:][^@/:]*@)?)([A-Za-z0-9][A-Za-z0-9._-]*)([:/].*)$/su;
const SSH_HOST_NAME = /^[a-z0-9][a-z0-9.-]*$/u;
const IPV4 = /^[\d.]+$/u;

// Keys an SSH remote by the host its ssh config alias (`Host github.com-personal`) points at.
// A dotted host may have a separate SSH endpoint; only a public forge or another configured
// remote's host confirms the replacement. `ssh -G` opens no connection.
const sshResolvedRemoteUrl = Effect.fn("RepositoryIdentityResolver.sshResolvedRemoteUrl", {
  attributes: routineSpan,
})(function* (remoteUrl: string, remotes: ReadonlyMap<string, string>) {
  const match = isSshRemoteUrl(remoteUrl) ? SSH_REMOTE.exec(remoteUrl.trim()) : null;
  if (!match) return { url: remoteUrl, usedSshConfig: false };
  const [, scheme = "", user = "", host = "", rest = ""] = match;
  if (sourceControlDefinitions.findByPublicHost(host)) {
    return { url: remoteUrl, usedSshConfig: false };
  }
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const result = yield* processRunner
    .run({
      command: "ssh",
      args: ["-G", `${user}${host}`],
      timeout: Duration.seconds(5),
      maxOutputBytes: 64_000,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
      routine: true,
    })
    .pipe(Effect.option);
  if (result._tag === "None" || result.value.code !== 0) {
    return { url: remoteUrl, usedSshConfig: true };
  }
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
    hostName === host.toLowerCase()
  )
    return { url: remoteUrl, usedSshConfig: true };
  const resolvedUrl = `${scheme}${user}${hostName}${rest}`;
  if (
    host.includes(".") &&
    !sourceControlDefinitions.findByPublicHost(
      sourceControlDefinitions.repositoryKeyFromRemote(resolvedUrl).split("/")[0]!,
    ) &&
    !Array.from(remotes.values()).some(
      (url) =>
        (/^https?:\/\//iu.test(url) || isSshRemoteUrl(url)) &&
        parseGitRemoteHost(url)?.host === hostName,
    )
  ) {
    return { url: remoteUrl, usedSshConfig: true };
  }
  return { url: resolvedUrl, usedSshConfig: true };
});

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
  readonly hasLocalOrigin: boolean;
  readonly rootPath: string;
}): RepositoryIdentity {
  const canonicalKey = sourceControlDefinitions.repositoryKeyFromRemote(input.keyUrl);
  const sourceControlProvider = sourceControlDefinitions.recognizeRemote(input.keyUrl);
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
    ...(input.hasLocalOrigin ? { hasLocalOrigin: true } : {}),
  };
}

class RepositoryIdentityCacheKey extends Data.Class<{
  readonly rootPath: string;
  readonly isBare: boolean;
}> {}

const gitEnv = (platform: NodeJS.Platform): NodeJS.ProcessEnv => ({
  ...unsetInheritedRepositoryEnv(process.env, platform),
  ...explicitBareRepositoryEnv(process.env, platform),
  LC_ALL: "C",
});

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

const missingDirectory = Symbol("MissingDirectory");

const resolveRepositoryIdentityCacheKey = Effect.fn("RepositoryIdentityResolver.resolveCacheKey", {
  attributes: routineSpan,
})(function* (cwd: string) {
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
  if (!isFolder) return missingDirectory;

  // git is always a real executable; cmd shell mode would split spaced paths on re-tokenization.
  const topLevelResult = yield* processRunner
    .run({
      command: "git",
      args: ["-C", cwd, "rev-parse", "--show-cdup", "--show-toplevel"],
      env,
      timeoutBehavior: "timedOutResult",
      routine: true,
    })
    .pipe(Effect.option);
  if (topLevelResult._tag === "None" || topLevelResult.value.timedOut) {
    return undefined;
  }
  const hasEntry = (target: string) =>
    fileSystem.lstat(target).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      Effect.orElseSucceed(() => true),
    );
  const hasSkippedCheckout = Effect.fn("RepositoryIdentityResolver.hasSkippedCheckout", {
    attributes: routineSpan,
  })(function* (levels = Infinity) {
    if (levels === 0) return false;
    const physical = yield* fileSystem.realPath(cwd).pipe(Effect.option);
    if (physical._tag === "None") return true;
    if (levels === Infinity) {
      const start = physical.value.split(path.sep).join("/");
      const stopBefore = (ancestor: string) => {
        const prefix = `${ancestor.split(path.sep).join("/").replace(/\/$/u, "")}/`;
        if (start.startsWith(prefix) && start.length > prefix.length)
          levels = Math.min(levels, start.slice(prefix.length).split("/").length);
      };
      const mount =
        /^fatal: not a git repository \(or any parent up to mount point ([\s\S]+?)\)\r?\nStopping at filesystem boundary /mu.exec(
          topLevelResult.value.stderr,
        )?.[1];
      if (mount) stopBefore(mount);
      const ceilings = (yield* HostProcess.Environment).GIT_CEILING_DIRECTORIES;
      let resolveSymlinks = true;
      for (const entry of ceilings?.split(path.sep === "\\" ? ";" : ":") ?? []) {
        if (!entry) resolveSymlinks = false;
        else if (path.isAbsolute(entry)) {
          const ceiling = resolveSymlinks
            ? yield* fileSystem.realPath(entry).pipe(Effect.orElseSucceed(() => undefined))
            : entry;
          if (ceiling) stopBefore(ceiling);
        }
      }
    }
    let directory = physical.value;
    for (let depth = 0; depth < levels; depth++) {
      if (yield* hasEntry(path.join(directory, ".git"))) return true;
      const config = path.join(directory, "config");
      if (
        yield* fileSystem.stat(config).pipe(
          Effect.map((info) => info.type === "File"),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          Effect.orElseSucceed(() => true),
        )
      ) {
        const bare = yield* processRunner
          .run({
            command: "git",
            args: ["config", "--no-includes", "--file", config, "--bool", "--get", "core.bare"],
            env,
            timeoutBehavior: "timedOutResult",
            routine: true,
          })
          .pipe(Effect.option);
        if (bare._tag === "None" || bare.value.timedOut || bare.value.stdout.trim() === "true")
          return true;
        if (
          bare.value.code !== 0 &&
          (yield* hasEntry(path.join(directory, "objects"))) &&
          (yield* hasEntry(path.join(directory, "refs")))
        )
          return true;
      }
      const parent = path.dirname(directory);
      if (parent === directory) return false;
      directory = parent;
    }
    return false;
  });
  if (topLevelResult.value.code === 0) {
    // Git appends LF on every platform; a preceding CR belongs to the path.
    const [, climb, rootPath] =
      /^((?:\.\.\/)*)\n([\s\S]+)\n$/u.exec(topLevelResult.value.stdout) ?? [];
    if (
      climb === undefined ||
      !rootPath ||
      (yield* hasSkippedCheckout(climb.length / "../".length))
    )
      return undefined;
    return new RepositoryIdentityCacheKey({ rootPath, isBare: false });
  }
  // Explicit Git directories preserve safe.bareRepository=explicit for both layouts.
  for (const [gitDir, entry] of [
    [".", "HEAD"],
    [".git", ".git"],
  ] as const) {
    // An explicit --git-dir fails unless the folder has this entry; a symlink counts even
    // when its target is missing, as git reads a symlinked HEAD's target text.
    if (!(yield* hasEntry(path.join(cwd, entry)))) continue;
    const bareResult = yield* processRunner
      .run({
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
        timeoutBehavior: "timedOutResult",
        routine: true,
      })
      .pipe(Effect.option);
    if (bareResult._tag === "None" || bareResult.value.timedOut) return undefined;
    if (bareResult.value.code !== 0) {
      if (entry === ".git" || (yield* hasEntry(path.join(cwd, "objects")))) return undefined;
      continue;
    }

    const [isBare, ...rootLines] = bareResult.value.stdout.split("\n");
    const rootPath = rootLines.join("\n").replace(/\n$/, "");
    // A checkout's .git directory contains remotes but is not a project root.
    return isBare === "true" && rootPath.length > 0
      ? new RepositoryIdentityCacheKey({ rootPath, isBare: true })
      : null;
  }
  if (!/^fatal: not a git repository \(or /mu.test(topLevelResult.value.stderr)) return undefined;
  return (yield* hasSkippedCheckout()) ? undefined : null;
});

const resolveRepositoryIdentityFromCacheKey = Effect.fn(
  "RepositoryIdentityResolver.resolveFromCacheKey",
  { attributes: routineSpan },
)(function* (cacheKey: RepositoryIdentityCacheKey, configStamp: string | undefined) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const env = gitEnv(yield* HostProcess.Platform);
  const runGit = (args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command: "git",
        args: ["-C", cacheKey.rootPath, ...(cacheKey.isBare ? ["--git-dir=."] : []), ...args],
        env,
        timeoutBehavior: "timedOutResult",
        routine: true,
      })
      .pipe(Effect.option);
  const [remoteResult, configResult] = yield* Effect.all(
    [runGit(["remote", "-v"]), runGit(["config", "--get-regexp", REMOTE_CONFIG_PATTERN])],
    { concurrency: "unbounded" },
  );
  if (
    remoteResult._tag === "None" ||
    remoteResult.value.code !== 0 ||
    remoteResult.value.timedOut ||
    remoteResult.value.stdoutTruncated ||
    remoteResult.value.stdoutInvalidUtf8
  ) {
    return new Unresolved({ stamp: undefined });
  }

  // Exits 1 when no key matches.
  const resolved =
    configResult._tag === "Some" && configResult.value.code === 0 ? configResult.value.stdout : "";
  const hasEmptyRemoteUrl = resolved
    .split("\n")
    .some((line) => /^remote\.[^ ]+\.url ?$/u.test(line));
  const version = hasEmptyRemoteUrl ? yield* runGit(["version"]) : Option.none();
  const versionResolved =
    !hasEmptyRemoteUrl ||
    (version._tag === "Some" &&
      version.value.code === 0 &&
      !version.value.timedOut &&
      !version.value.stdoutTruncated &&
      !version.value.stdoutInvalidUtf8);
  // The stamp cannot see a file that an include pulls in, so a config with one keeps retrying.
  const stampCoversConfig =
    configStamp !== undefined &&
    versionResolved &&
    configResult._tag === "Some" &&
    (configResult.value.code === 0 || configResult.value.code === 1) &&
    !configResult.value.timedOut &&
    !configResult.value.stdoutTruncated &&
    !configResult.value.stdoutInvalidUtf8 &&
    !resolved.split("\n").some((line) => INCLUDE_CONFIG_LINE.test(line));
  const stamp = stampCoversConfig ? configStamp : undefined;
  const emptyClears = version._tag === "Some" && gitVersionAtLeast(version.value.stdout, 46);
  const { remotes, fetchRemotes, hasLocalOrigin } = parseRemoteFetchUrls(
    remoteResult.value.stdout,
    parseConfiguredRemoteUrls(resolved, emptyClears),
  );
  const remote = pickPrimaryRemote(remotes, resolved);
  if (!remote) {
    return new Unresolved({ stamp });
  }
  const originUrl = remotes.get("origin");
  const primaryResolved = yield* sshResolvedRemoteUrl(remote.remoteUrl, remotes);
  const originResolved =
    originUrl === undefined || originUrl === remote.remoteUrl
      ? primaryResolved
      : yield* sshResolvedRemoteUrl(originUrl, remotes);
  const baseUsedSshConfig = primaryResolved.usedSshConfig || originResolved.usedSshConfig;
  const withStamp = (
    value: {
      readonly identity: RepositoryIdentity;
      readonly issueIdentity?: RepositoryIdentity | null;
    },
    usedSshConfig: boolean,
  ): {
    readonly identity: RepositoryIdentity;
    readonly issueIdentity?: RepositoryIdentity | null;
    readonly stamp?: string;
  } => (stamp !== undefined && !usedSshConfig ? { ...value, stamp } : value);
  const identity = buildRepositoryIdentity({
    ...remote,
    keyUrl: primaryResolved.url,
    originUrl,
    originKeyUrl: originResolved.url,
    hasLocalOrigin,
    rootPath: cacheKey.rootPath,
  });
  if (hasLocalOrigin) return withStamp({ identity, issueIdentity: null }, baseUsedSshConfig);
  const selected = selectRequirementRemote(
    Array.from(fetchRemotes, ([name, url]) => ({ name, url })),
  );
  if (!selected) return withStamp({ identity, issueIdentity: null }, baseUsedSshConfig);
  if (
    identity.origin === undefined &&
    selected.remoteName === remote.remoteName &&
    selected.remoteUrl === remote.remoteUrl &&
    (selected.remoteName === "origin" ||
      selected.remoteUrl === fetchRemotes.get(selected.remoteName))
  )
    return withStamp({ identity }, baseUsedSshConfig);
  const issueResolved =
    selected.remoteUrl === originUrl
      ? originResolved
      : yield* sshResolvedRemoteUrl(selected.remoteUrl, remotes);
  const issueIdentity = buildRepositoryIdentity({
    remoteName: selected.remoteName,
    remoteUrl: selected.remoteUrl,
    keyUrl: issueResolved.url,
    originUrl: undefined,
    originKeyUrl: undefined,
    hasLocalOrigin: false,
    rootPath: cacheKey.rootPath,
  });
  return withStamp({ identity, issueIdentity }, baseUsedSshConfig || issueResolved.usedSshConfig);
});

const unconfirmedProvider = Symbol("UnconfirmedProvider");

export const make = Effect.fn("RepositoryIdentityResolver.make")(function* (
  options: RepositoryIdentityResolverOptions = {},
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cacheCapacity = options.cacheCapacity ?? DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY;
  const refine = options.refine ?? Effect.succeed;
  const timeToLive = (exit: Exit.Exit<unknown>) =>
    Exit.match(exit, {
      onSuccess: (value) =>
        value === unconfirmedProvider
          ? Duration.zero
          : value == null ||
              value === missingDirectory ||
              (value instanceof Unresolved && value.stamp === undefined)
            ? DEFAULT_NEGATIVE_CACHE_TTL
            : DEFAULT_POSITIVE_CACHE_TTL,
      onFailure: () => Duration.zero,
    });

  const repositoryRootCache = yield* Cache.makeWith<
    string,
    RepositoryIdentityCacheKey | null | typeof missingDirectory | undefined
  >(
    (cwd) =>
      resolveRepositoryIdentityCacheKey(cwd).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    { capacity: cacheCapacity, timeToLive },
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
    const remotes = yield* statStamp(fileSystem, path.join(gitDir, "remotes"));
    if (remotes !== "missing") return undefined;
    const branchesPath = path.join(gitDir, "branches");
    const branches = yield* statStamp(fileSystem, branchesPath);
    if (branches === undefined) return undefined;
    if (branches !== "missing") {
      if (!branches.startsWith("Directory:")) return undefined;
      const entries = yield* fileSystem
        .readDirectory(branchesPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (entries === undefined || entries.length > 0) return undefined;
    }
    const shared = yield* sharedConfigFiles;
    if (shared === undefined) return undefined;
    const stamps = yield* Effect.forEach(
      [path.join(gitDir, "config.worktree"), ...shared],
      (file) => statStamp(fileSystem, file),
    );
    return stamps.includes(undefined) ? undefined : [config, branches, ...stamps].join("|");
  });

  type ResolvedRemoteIdentity = Exclude<
    Effect.Success<ReturnType<typeof resolveRepositoryIdentityFromCacheKey>>,
    Unresolved
  >;
  const stampedKeyOf = (cacheKey: RepositoryIdentityCacheKey) =>
    `${cacheKey.isBare ? "bare" : "work"}\0${cacheKey.rootPath}`;
  const stampedRemoteIdentities = new Map<
    string,
    { readonly stamp: string; readonly value: ResolvedRemoteIdentity }
  >();
  let refreshGeneration = 0;

  const remoteIdentityCache = yield* Cache.makeWith(
    (cacheKey: RepositoryIdentityCacheKey) =>
      Effect.gen(function* () {
        const generationBefore = refreshGeneration;
        const stampedKey = stampedKeyOf(cacheKey);
        // Stamped before Git reads the files, so a write in between changes the next comparison.
        const stamp = yield* configStamp(cacheKey);
        if (stamp !== undefined && refreshGeneration === generationBefore) {
          const entry = stampedRemoteIdentities.get(stampedKey);
          if (entry !== undefined && entry.stamp === stamp) {
            stampedRemoteIdentities.delete(stampedKey);
            stampedRemoteIdentities.set(stampedKey, entry);
            return entry.value;
          }
        }
        const result = yield* resolveRepositoryIdentityFromCacheKey(cacheKey, stamp).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        );
        if (refreshGeneration === generationBefore) {
          if (result instanceof Unresolved || result.stamp === undefined) {
            stampedRemoteIdentities.delete(stampedKey);
          } else if (cacheCapacity > 0) {
            stampedRemoteIdentities.delete(stampedKey);
            while (stampedRemoteIdentities.size >= cacheCapacity) {
              const oldestKey = stampedRemoteIdentities.keys().next().value;
              if (oldestKey === undefined) break;
              stampedRemoteIdentities.delete(oldestKey);
            }
            stampedRemoteIdentities.set(stampedKey, { stamp: result.stamp, value: result });
          }
        }
        return result;
      }),
    { capacity: cacheCapacity, timeToLive },
  );

  const providerIdentityCache = yield* Cache.makeWith<
    RepositoryIdentity,
    RepositoryIdentity | typeof unconfirmedProvider
  >(
    (identity) =>
      refine(identity).pipe(
        Effect.orElseSucceed((): typeof unconfirmedProvider => unconfirmedProvider),
      ),
    { capacity: cacheCapacity, timeToLive },
  );

  const resolve: RepositoryIdentityResolver["Service"]["resolve"] = Effect.fnUntraced(
    function* (cwd, options) {
      if (options?.refresh) yield* Cache.invalidate(repositoryRootCache, cwd);
      const cacheKey = yield* Cache.get(repositoryRootCache, cwd);
      if (cacheKey === missingDirectory) {
        return yield* options?.onUnavailable?.(null, "missing-directory") ?? Effect.succeed(null);
      }
      if (cacheKey !== undefined) {
        if (cacheKey === null) return null;
        if (options?.refresh) {
          refreshGeneration += 1;
          stampedRemoteIdentities.delete(stampedKeyOf(cacheKey));
          yield* Cache.invalidate(remoteIdentityCache, cacheKey);
        }
        const cached = Option.getOrUndefined(yield* Cache.getOption(remoteIdentityCache, cacheKey));
        if (cached instanceof Unresolved && cached.stamp !== undefined) {
          if (cached.stamp === (yield* configStamp(cacheKey))) return null;
          // Drops only the entry read above; a concurrent caller may have replaced it already.
          yield* Cache.invalidateWhen(remoteIdentityCache, cacheKey, (entry) => entry === cached);
        }
        const remote = yield* Cache.get(remoteIdentityCache, cacheKey);
        if (remote === null || remote instanceof Unresolved) return null;
        if (remote !== undefined) {
          const { identity, issueIdentity } = remote;
          if (options?.remoteOnly) return identity;
          if (options?.refresh) {
            yield* Cache.invalidate(providerIdentityCache, identity);
            if (issueIdentity) yield* Cache.invalidate(providerIdentityCache, issueIdentity);
          }
          const result = yield* Cache.get(providerIdentityCache, identity);
          const issue = issueIdentity && (yield* Cache.get(providerIdentityCache, issueIdentity));
          const grouping = result === unconfirmedProvider ? identity : result;
          const selected = issue === unconfirmedProvider ? issueIdentity : issue;
          const resolved =
            selected === undefined ? grouping : { ...grouping, issueRepository: selected };
          if (
            issue === unconfirmedProvider ||
            (issue === undefined && result === unconfirmedProvider)
          )
            return yield* (
              options?.onUnavailable?.(resolved, "unavailable") ?? Effect.succeed(resolved)
            );
          return resolved;
        }
      }
      return yield* options?.onUnavailable?.(null, "unavailable") ?? Effect.succeed(null);
    },
  );

  return RepositoryIdentityResolver.of({ resolve });
});

export const layer = Layer.effect(RepositoryIdentityResolver, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);
