import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import { SourceControlProviderError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as ForgejoCli from "./ForgejoCli.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  combinedAuthOutput,
  firstSafeAuthLine,
  isExecutableOnPath,
  isMissingExecutable,
  providerAuth,
  probeSourceControlProvider,
  type SourceControlAuthProbeInput,
  type SourceControlCliDiscoverySpec,
  type SourceControlManagedCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import {
  parseGitRemoteHost,
  unknownRemoteProvider,
} from "@t3tools/source-control-core/shared/definition";
import {
  addForgejoWipPrefix,
  exceedsForgejoTitleByteLimit,
  FORGEJO_TITLE_MAX_BYTES,
  ForgejoPullRequestSchema,
  toForgejoChangeRequest,
} from "./forgejoPullRequests.ts";
import * as ForgejoChangeRequestTemplate from "./forgejoChangeRequestTemplate.ts";

const isForgejoCliError = Schema.is(ForgejoCli.ForgejoCliError);

/**
 * What Settings says about gt. With `defaultHost`, it names the account a repository published
 * without a server goes to; without it, any signed-in account.
 */
function gtAuth(input: SourceControlAuthProbeInput, defaultHost?: string) {
  const accounts = ForgejoCli.parseGtAccounts(input.stdout);
  if (!accounts)
    return providerAuth({
      status: "unknown",
      detail: firstSafeAuthLine(combinedAuthOutput(input)) ?? "Could not read gt's accounts.",
    });
  const chosen =
    defaultHost === undefined
      ? undefined
      : ForgejoCli.defaultGtLogin(ForgejoCli.parseForgejoLogins(input.stdout), defaultHost);
  if (defaultHost !== undefined && !chosen && accounts.length > 0)
    return providerAuth({ status: "unknown", detail: ForgejoCli.NO_DEFAULT_GT_SERVER });
  const account = chosen
    ? accounts.find((entry) => entry.host === chosen.url && entry.user === chosen.user)
    : (accounts.find((entry) => entry.active && entry.verified) ??
      accounts.find((entry) => entry.active) ??
      accounts[0]);
  return account
    ? providerAuth({
        status: account.verified
          ? "authenticated"
          : // gt prints this for a server that did not answer, never for a rejected token.
            account.error?.startsWith("cannot reach")
            ? "unknown"
            : "unauthenticated",
        account: account.user,
        host: ForgejoCli.parseForgejoRemote(account.host)?.host,
        detail: account.error ?? undefined,
      })
    : providerAuth({
        status: "unauthenticated",
        detail: "Run `gt auth login` to authenticate a Forgejo or Gitea server.",
      });
}

export const discovery = {
  type: "cli",
  kind: SourceControlProviderKind.make("forgejo"),
  label: "Forgejo / Gitea",
  executable: "gt",
  // Graphite's CLI is also `gt`; it answers `--version` but rejects the `version` command.
  versionArgs: ["version"],
  rejectedVersionMeansMissing: true,
  authArgs: [
    "auth",
    "status",
    "--verify",
    "--json",
    `${ForgejoCli.GT_ACCOUNT_FIELDS},verified,error`,
  ],
  remoteRefinementArgs: () => ["auth", "status", "--json", ForgejoCli.GT_ACCOUNT_FIELDS],
  parseAuth: (input) => gtAuth(input),
  refineUnknownRemote: (input) => {
    const remote = ForgejoCli.parseForgejoRemote(input.context.remoteUrl);
    const login =
      remote &&
      ForgejoCli.matchForgejoLogin(
        ForgejoCli.parseForgejoLogins(input.auth.stdout),
        remote,
        input.context.requestedHost,
      );
    return login
      ? {
          kind: SourceControlProviderKind.make("forgejo"),
          name: "Forgejo / Gitea",
          baseUrl: login.url,
        }
      : null;
  },
  installHint:
    "Install `fj` 0.6 or later from https://codeberg.org/forgejo-contrib/forgejo-cli and run `fj --host <server-url> auth add-token`, or install `gt` 2.0 or later from https://gitea.com/gitea/cli and run `gt auth login --host <server-url>` for each Forgejo or Gitea server.",
} satisfies SourceControlCliDiscoverySpec;

export const makeDiscovery = Effect.gen(function* () {
  const cli = yield* ForgejoCli.ForgejoCli;
  const { process } = yield* SourceControlHost.SourceControlHost;
  const listLogins = cli.listLogins;
  if (!listLogins) return discovery;
  return {
    type: "managed-cli",
    kind: SourceControlProviderKind.make("forgejo"),
    label: discovery.label,
    installHint: discovery.installHint,
    probe: Effect.fn("ForgejoSourceControlProvider.discovery")(function* (cwd: string) {
      const remoteUrl = yield* process
        .run({
          operation: "source-control.discovery.remote",
          command: "git",
          args: ["remote", "get-url", "origin"],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 8_000,
        })
        .pipe(
          Effect.map((result) => result.stdout.trim()),
          Effect.orElseSucceed(() => ""),
        );
      const credentials = yield* Effect.result(listLogins({ cwd, command: "fj", remoteUrl }));
      const logins = Result.isSuccess(credentials) ? credentials.success : [];
      const remote = ForgejoCli.parseForgejoRemote(remoteUrl);
      const login =
        (remote && ForgejoCli.matchForgejoLogin(logins, remote)) ||
        logins.find((entry) => entry.default === "true") ||
        logins[0];
      const fj = yield* probeSourceControlProvider({
        // fj reads the cwd repository even with --host and fails on an unborn branch.
        cwd: yield* HostProcess.HomeDirectory,
        process,
        spec: {
          ...discovery,
          executable: "fj",
          versionArgs: ["version"],
          rejectedVersionMeansMissing: false,
          authArgs: login ? ["--host", login.url, "whoami"] : ["auth", "list"],
          parseAuth: (result) =>
            Result.isFailure(credentials)
              ? providerAuth({
                  status: "unknown",
                  detail: "Could not read fj authentication storage. Authenticate again with fj.",
                })
              : login && result.exitCode === 0
                ? providerAuth({
                    status: "authenticated",
                    account: login.user,
                    host: ForgejoCli.parseForgejoRemote(login.url)?.host,
                  })
                : // fj prints this for transport failures (TLS, connect, DNS), never for a rejected token.
                  login && result.stderr.includes("error sending request for url")
                  ? providerAuth({
                      status: "unknown",
                      detail: `Could not reach ${login.url} to verify the fj login.`,
                      host: ForgejoCli.parseForgejoRemote(login.url)?.host,
                    })
                  : providerAuth({
                      status: "unauthenticated",
                      detail:
                        "Authenticate this server with `fj --host <server-url> auth add-token`. For a server under a URL subpath, such as `https://example.com/forgejo`, use `gt auth login` instead.",
                    }),
        },
      });
      if (fj.status === "available" && (login || Result.isFailure(credentials))) {
        if (login && fj.auth.status === "authenticated" && cli.getAccount) {
          const account = yield* cli.getAccount({ cwd, baseUrl: login.url }).pipe(Effect.result);
          return {
            ...fj,
            auth: Result.isSuccess(account)
              ? providerAuth({
                  status: "authenticated",
                  account: account.success,
                  host: ForgejoCli.parseForgejoRemote(login.url)?.host,
                })
              : providerAuth({
                  status: "unknown",
                  detail: account.failure.detail,
                  host: ForgejoCli.parseForgejoRemote(login.url)?.host,
                }),
          };
        }
        return fj;
      }
      let accounts: SourceControlAuthProbeInput | undefined;
      const gt = yield* probeSourceControlProvider({
        cwd,
        process,
        spec: {
          ...discovery,
          parseAuth: (input) => {
            accounts = input;
            return gtAuth(input);
          },
        },
      });
      // Discovery keeps the install hint only for an absent executable; a slow or broken fj
      // explains itself better than gt's install advice.
      const fjAbsent = fj.status === "missing" && fj.installHint === discovery.installHint;
      if (gt.status !== "available") return fjAbsent ? gt : fj;
      const servers = new Set(
        ForgejoCli.parseForgejoLogins(accounts?.stdout ?? "").map((login) => login.url),
      );
      if (!accounts || servers.size < 2) return gt;
      // With several servers signed in, Settings names the one a repository published without
      // a server goes to. gt is asked only now, after its version probe answered.
      const defaultHost = yield* process
        .run({
          operation: "source-control.discovery.default-host",
          command: "gt",
          args: ["config", "get", "default_host"],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 8_000,
        })
        .pipe(
          Effect.map((result) => (Number(result.exitCode) === 0 ? result.stdout.trim() : "")),
          Effect.orElseSucceed(() => ""),
        );
      return { ...gt, auth: gtAuth(accounts, defaultHost) };
    }),
    refineUnknownRemote: Effect.fn("ForgejoSourceControlProvider.refineUnknownRemote")(
      function* (input: {
        readonly cwd: string;
        readonly context: SourceControlProvider.SourceControlProviderContext;
      }) {
        const remote = ForgejoCli.parseForgejoRemote(input.context.remoteUrl);
        if (!remote) return null;
        let failure: ForgejoCli.ForgejoCliError | undefined;
        for (const command of ["fj", "gt"] as const) {
          if (!(yield* isExecutableOnPath(command))) continue;
          const logins = yield* listLogins({
            cwd: input.cwd,
            command,
            remoteUrl: input.context.remoteUrl,
          }).pipe(
            Effect.catchIf(
              // An absent CLI holds no login, and neither does another program named gt. Any
              // other failure leaves the remote unknown.
              (error) => isMissingExecutable(error.cause) || error.reason === "wrong-cli",
              () => Effect.succeed([]),
            ),
            Effect.result,
          );
          if (Result.isFailure(logins)) {
            failure ??= logins.failure;
            continue;
          }
          const login = ForgejoCli.matchForgejoLogin(
            logins.success,
            remote,
            input.context.requestedHost,
          );
          if (login)
            return {
              kind: SourceControlProviderKind.make("forgejo"),
              name: discovery.label,
              baseUrl: login.url,
            };
        }
        if (failure) return yield* failure;
        return null;
      },
    ),
  } satisfies SourceControlManagedCliDiscoverySpec;
});

export function repositoryNameFromRemoteUrl(url: string): string | null {
  const path = SourceControlProvider.repositoryPathFromRemoteUrl(url);
  return path === null || !/^https?:\/\//iu.test(url.trim())
    ? path
    : path.split("/").slice(-2).join("/");
}

// Resolve browser URLs from the serving login to handle SSH aliases and mounts.
const refineRepositoryIdentity: NonNullable<
  SourceControlProvider.SourceControlProvider["Service"]["refineRepositoryIdentity"]
> = Effect.fn("ForgejoSourceControlProvider.refineRepositoryIdentity")(function* ({
  identity,
  resolveContext,
}) {
  const remote = ForgejoCli.parseForgejoRemote(identity.locator.remoteUrl);
  const remoteHost = parseGitRemoteHost(identity.locator.remoteUrl);
  if (
    !remote ||
    !remoteHost ||
    !identity.rootPath ||
    (identity.provider !== undefined &&
      identity.provider !== "unknown" &&
      identity.provider !== "forgejo")
  )
    return identity;
  const context = yield* resolveContext({
    cwd: identity.rootPath,
    context: {
      provider: unknownRemoteProvider(remoteHost),
      remoteName: identity.locator.remoteName,
      remoteUrl: identity.locator.remoteUrl,
    },
  });
  if (context?.provider.kind !== "forgejo") return identity;
  const baseUrl = context.provider.baseUrl.replace(/\/+$/, "");
  const basePath = new URL(baseUrl).pathname.replace(/^\/+|\/+$/g, "");
  const path =
    !remote.ssh && basePath && remote.path.startsWith(`${basePath}/`)
      ? remote.path.slice(basePath.length + 1)
      : remote.path;
  return {
    ...identity,
    provider: SourceControlProviderKind.make("forgejo"),
    webUrl: `${baseUrl}/${path}`,
  };
});

// An SSH remote names an alias rather than the web server, so the login that serves it says which.
const resolveRemoteWebHost: NonNullable<
  SourceControlProvider.SourceControlProvider["Service"]["resolveRemoteWebHost"]
> = Effect.fn("ForgejoSourceControlProvider.resolveRemoteWebHost")(function* ({
  cwd,
  context,
  resolveContext,
}) {
  const remoteHost = parseGitRemoteHost(context.remoteUrl);
  if (!ForgejoCli.parseForgejoRemote(context.remoteUrl)?.ssh || !remoteHost) return null;
  const resolved = yield* resolveContext({
    cwd,
    context: { ...context, provider: unknownRemoteProvider(remoteHost) },
  });
  return resolved?.provider.kind === "forgejo"
    ? new URL(resolved.provider.baseUrl).host.toLowerCase()
    : null;
});

const RepositorySchema = Schema.Struct({
  full_name: Schema.String,
  clone_url: Schema.String,
  ssh_url: Schema.String,
  default_branch: Schema.optional(Schema.NullOr(Schema.String)),
  fork: Schema.optional(Schema.Boolean),
  parent: Schema.optional(Schema.NullOr(Schema.Struct({ full_name: Schema.String }))),
});
const cloneUrls = (raw: typeof RepositorySchema.Type) => {
  const forkOf = raw.fork === false ? null : raw.parent?.full_name.trim() || undefined;
  return {
    nameWithOwner: raw.full_name,
    url: raw.clone_url,
    sshUrl: raw.ssh_url,
    ...(forkOf === undefined ? {} : { forkOf }),
  };
};
const repositoryPath = (repository: string) =>
  `repos/${repository.split("/").map(encodeURIComponent).join("/")}`;

type ForgejoPull = typeof ForgejoPullRequestSchema.Type;
const updatedMillis = (pull: ForgejoPull) =>
  pull.updated_at?.pipe(Option.map(DateTime.toEpochMillis), Option.getOrUndefined);
// Renaming a fork or deleting a pull request moves nothing in the list, so it is re-read in full.
const UNFILTERED_PULLS_MAX_AGE_MS = 60 * 60_000;
/** Every pull request of a repository whose server ignores `head=` (Gitea, Forgejo before 16). */
interface UnfilteredPulls {
  readonly lock: Semaphore.Semaphore;
  pulls: Map<number, ForgejoPull> | undefined;
  /** The newest `updated_at` on the list's first page when it was last read. */
  newest: number | undefined;
  scannedAt: number;
}

export const make = Effect.gen(function* () {
  const cli = yield* ForgejoCli.ForgejoCli;
  const fs = yield* FileSystem.FileSystem;
  const { git, process } = yield* SourceControlHost.SourceControlHost;
  const request = <S extends Schema.Codec<unknown, unknown, never, never>>(
    input: ForgejoCli.ForgejoApiInput,
    schema: S,
  ) =>
    cli.api(input).pipe(
      Effect.flatMap((result) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(result.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new ForgejoCli.ForgejoCliError({
                command: "gt",
                cwd: input.cwd,
                detail: "Forgejo API returned an invalid response.",
                reason: "invalid-response",
                cause,
              }),
          ),
        ),
      ),
    );
  const mapError = (operation: string, cwd: string) =>
    Effect.mapError(
      (cause: unknown) =>
        new SourceControlProviderError({
          provider: SourceControlProviderKind.make("forgejo"),
          operation,
          cwd,
          ...(isForgejoCliError(cause) ? { command: cause.command } : {}),
          detail: isForgejoCliError(cause) ? cause.detail : "Forgejo operation failed.",
          cause,
        }),
    );
  const getPull = Effect.fn("ForgejoSourceControlProvider.getPull")(function* (
    input: Parameters<
      SourceControlProvider.SourceControlProvider["Service"]["getChangeRequest"]
    >[0],
  ) {
    const repo = yield* cli.resolveRepository(input);
    const number = /(?:^#?|\/pulls\/)(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/.exec(input.reference)?.[1];
    if (!number)
      return yield* new ForgejoCli.ForgejoCliError({
        command: "gt",
        cwd: input.cwd,
        detail: "Specify a pull request number or Forgejo pull request URL.",
      });
    return yield* request(
      { ...input, path: `${repositoryPath(repo.repository)}/pulls/${number}` },
      ForgejoPullRequestSchema,
    );
  });
  const unfilteredPulls = new Map<string, UnfilteredPulls>();
  // Call holding `state.lock`. The list is sorted newest update first, so after one full read
  // everything that changed since sits ahead of the first pull request older than `newest`.
  const readUnfilteredPulls = Effect.fn("ForgejoSourceControlProvider.readUnfilteredPulls")(
    function* (
      input: ForgejoCli.ForgejoRepositoryInput,
      repository: string,
      state: UnfilteredPulls,
      firstPage: ReadonlyArray<ForgejoPull> | undefined,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const since =
        state.pulls && now - state.scannedAt < UNFILTERED_PULLS_MAX_AGE_MS
          ? state.newest
          : undefined;
      const pulls =
        since !== undefined && state.pulls ? state.pulls : new Map<number, ForgejoPull>();
      let newest = since;
      for (let page = 1; ; page++) {
        const items =
          page === 1 && firstPage && !state.pulls
            ? firstPage
            : yield* request(
                {
                  ...input,
                  path: `${repositoryPath(repository)}/pulls?state=all&sort=recentupdate&limit=50&page=${page}`,
                },
                Schema.Array(ForgejoPullRequestSchema),
              );
        const updated = items.flatMap((item) => updatedMillis(item) ?? []);
        for (const item of items) pulls.set(item.number, item);
        // Later pages can hold newer updates than a first page read before them, and a mark past
        // the first page's would skip the updates that pushed them down.
        if (page === 1 && updated.length > 0) newest = Math.max(...updated);
        if (items.length === 0 || (since !== undefined && updated.some((at) => at < since))) break;
      }
      if (since === undefined) state.scannedAt = now;
      state.pulls = pulls;
      state.newest = newest;
      return pulls;
    },
  );
  return SourceControlProvider.SourceControlProvider.of({
    kind: SourceControlProviderKind.make("forgejo"),
    repositoryNameFromRemoteUrl,
    refineRepositoryIdentity,
    resolveRemoteWebHost,
    listChangeRequests: Effect.fn("ForgejoSourceControlProvider.listChangeRequests")(
      function* (input) {
        const repo = yield* cli.resolveRepository(input);
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const branch = SourceControlProvider.sourceBranch(input);
        const limit = input.limit ?? 20;
        const expectedRepository = source?.repository?.toLowerCase();
        const expectedOwner = source?.owner?.toLowerCase();
        const matching = (items: Iterable<ForgejoPull>) => {
          const results: ReturnType<typeof toForgejoChangeRequest>[] = [];
          for (const item of items) {
            const normalized = toForgejoChangeRequest(item);
            if (
              normalized.headRefName !== branch ||
              (expectedRepository &&
                item.head.repo?.full_name.toLowerCase() !== expectedRepository) ||
              (expectedOwner && item.head.repo?.owner.login.toLowerCase() !== expectedOwner)
            )
              continue;
            if (input.state === "all" || normalized.state === input.state) results.push(normalized);
          }
          return results;
        };
        const key = `${repo.baseUrl}\n${repo.repository}`;
        let unfiltered = unfilteredPulls.get(key);
        let firstPage: ReadonlyArray<ForgejoPull> | undefined;
        if (!unfiltered) {
          const results: ReturnType<typeof toForgejoChangeRequest>[] = [];
          for (let page = 1; results.length < limit; page++) {
            const items = yield* request(
              {
                ...input,
                path: `${repositoryPath(repo.repository)}/pulls?state=${input.state === "merged" ? "closed" : input.state}&head=${encodeURIComponent(branch)}&sort=recentupdate&limit=50&page=${page}`,
              },
              Schema.Array(ForgejoPullRequestSchema),
            );
            // A deleted head branch keeps its name only in `label`.
            if (items.some((item) => item.head.ref !== branch && item.head.label !== branch)) {
              unfiltered = unfilteredPulls.get(key) ?? {
                lock: Semaphore.makeUnsafe(1),
                pulls: undefined,
                newest: undefined,
                scannedAt: 0,
              };
              unfilteredPulls.set(key, unfiltered);
              if (page === 1 && input.state === "all") firstPage = items;
              break;
            }
            results.push(...matching(items));
            if (items.length === 0) break;
          }
          if (!unfiltered) return results.slice(0, limit);
        }
        const pulls = yield* unfiltered.lock.withPermits(1)(
          readUnfilteredPulls(input, repo.repository, unfiltered, firstPage),
        );
        const candidates = matching(pulls.values()).toSorted(
          (left, right) =>
            Option.getOrElse(Option.map(right.updatedAt, DateTime.toEpochMillis), () => 0) -
              Option.getOrElse(Option.map(left.updatedAt, DateTime.toEpochMillis), () => 0) ||
            right.number - left.number,
        );
        // A deleted pull request leaves the list without moving anything in it, so a remembered
        // match is read again before it is returned.
        const results: ReturnType<typeof toForgejoChangeRequest>[] = [];
        for (const candidate of candidates) {
          if (results.length >= limit) break;
          const current = yield* request(
            {
              ...input,
              path: `${repositoryPath(repo.repository)}/pulls/${candidate.number}`,
            },
            ForgejoPullRequestSchema,
          ).pipe(
            Effect.catchIf(
              (error) => isForgejoCliError(error) && error.httpStatus === 404,
              () => Effect.undefined,
            ),
          );
          if (current?.number !== candidate.number) {
            pulls.delete(candidate.number);
            continue;
          }
          // Not written back: a refresh may have stored a newer copy while this was read.
          results.push(...matching([current]));
        }
        return results;
      },
      (effect, input) => effect.pipe(mapError("listChangeRequests", input.cwd)),
    ),
    readChangeRequestTemplate: Effect.fn("ForgejoSourceControlProvider.readChangeRequestTemplate")(
      function ({ cwd, treeish }) {
        return ForgejoChangeRequestTemplate.detect(cwd, treeish, git.execute);
      },
    ),
    getChangeRequest: Effect.fn("ForgejoSourceControlProvider.getChangeRequest")(function (input) {
      return getPull(input).pipe(
        Effect.map(toForgejoChangeRequest),
        mapError("getChangeRequest", input.cwd),
      );
    }),
    createsDraftChangeRequests: true,
    createChangeRequest: Effect.fn("ForgejoSourceControlProvider.createChangeRequest")(
      function* (input) {
        const repo = yield* cli.resolveRepository(input);
        const title = input.draft === true ? addForgejoWipPrefix(input.title) : input.title;
        if (input.draft === true && exceedsForgejoTitleByteLimit(title)) {
          return yield* new ForgejoCli.ForgejoCliError({
            command: repo.command ?? "gt",
            cwd: input.cwd,
            detail: `The draft title would exceed Forgejo's ${FORGEJO_TITLE_MAX_BYTES}-byte title limit and be truncated. Shorten the pull request title first.`,
          });
        }
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const owner = source?.owner ?? source?.repository?.split("/")[0];
        const head = SourceControlProvider.sourceBranch(input);
        yield* cli.api({
          ...input,
          path: `${repositoryPath(input.target?.repository ?? repo.repository)}/pulls`,
          method: "POST",
          body: {
            base: input.target?.refName ?? input.baseRefName,
            head: owner ? `${owner}:${head}` : head,
            title,
            body: yield* fs.readFileString(input.bodyFile),
          },
        });
      },
      (effect, input) => effect.pipe(mapError("createChangeRequest", input.cwd)),
    ),
    getRepositoryCloneUrls: Effect.fn("ForgejoSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const repo = yield* cli.resolveRepository(input);
        return cloneUrls(
          yield* request(
            { ...input, path: repositoryPath(repo.repository) },
            RepositorySchema,
          ).pipe(
            Effect.mapError((error) => {
              if (error.reason !== "not-found") return error;
              return new ForgejoCli.ForgejoCliError({
                ...error,
                userFacingDetail: SourceControlProvider.repositoryNotFoundDetail(repo.repository),
              });
            }),
          ),
        );
      },
      (effect, input) => effect.pipe(mapError("getRepositoryCloneUrls", input.cwd)),
    ),
    createRepository: Effect.fn("ForgejoSourceControlProvider.createRepository")(
      function* (input) {
        const repo = yield* cli.resolveRepository(input);
        const user = yield* request(
          { ...input, path: "user" },
          Schema.Struct({ login: Schema.String }),
        );
        const [owner, name] = repo.repository.split("/");
        return cloneUrls(
          yield* request(
            {
              ...input,
              path:
                owner?.toLowerCase() === user.login.toLowerCase()
                  ? "user/repos"
                  : `orgs/${encodeURIComponent(owner ?? "")}/repos`,
              method: "POST",
              body: { name, private: input.visibility === "private", auto_init: false },
            },
            RepositorySchema,
          ),
        );
      },
      (effect, input) => effect.pipe(mapError("createRepository", input.cwd)),
    ),
    getDefaultBranch: Effect.fn("ForgejoSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const repo = yield* cli.resolveRepository(input);
        return (
          (yield* request({ ...input, path: repositoryPath(repo.repository) }, RepositorySchema))
            .default_branch ?? null
        );
      },
      (effect, input) => effect.pipe(mapError("getDefaultBranch", input.cwd)),
    ),
    checkoutChangeRequest: Effect.fn("ForgejoSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const repo = yield* cli.resolveRepository(input);
        const pull = yield* getPull(input);
        if (repo.command === "fj") {
          // fj checkout cannot target a repository outside the local remotes.
          const urls = yield* request(
            { ...input, path: repositoryPath(repo.repository) },
            RepositorySchema,
          );
          const remote = input.context?.remoteUrl;
          const useSsh = remote && ForgejoCli.parseForgejoRemote(remote)?.ssh;
          yield* process.run({
            operation: "ForgejoSourceControlProvider.checkoutChangeRequest",
            command: "git",
            cwd: input.cwd,
            args: [
              "fetch",
              "--",
              useSsh ? urls.ssh_url : urls.clone_url,
              `refs/pull/${pull.number}/head`,
            ],
          });
          const branch = `pulls/${pull.number}`;
          const existing = yield* process.run({
            operation: "ForgejoSourceControlProvider.checkoutChangeRequest",
            command: "git",
            cwd: input.cwd,
            args: ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
            allowNonZeroExit: true,
          });
          yield* process.run({
            operation: "ForgejoSourceControlProvider.checkoutChangeRequest",
            command: "git",
            cwd: input.cwd,
            args:
              existing.exitCode === 0
                ? ["checkout", branch]
                : ["checkout", "-b", branch, "FETCH_HEAD"],
          });
        } else
          yield* cli.execute({
            cwd: input.cwd,
            args: [
              "pr",
              "checkout",
              String(pull.number),
              ...ForgejoCli.gtAccountArgs(repo),
              "--repo",
              repo.repository,
            ],
          });
        if (input.force) {
          // Non-commit server input could become git options.
          if (!/^[0-9a-f]{7,64}$/i.test(pull.head.sha))
            return yield* new ForgejoCli.ForgejoCliError({
              command: repo.command ?? "gt",
              cwd: input.cwd,
              detail: "Forgejo reported a pull request head that is not a commit.",
              reason: "invalid-response",
            });
          // gt leaves PR branches stale; `--keep` updates them without discarding dirty files.
          yield* process.run({
            operation: "ForgejoSourceControlProvider.checkoutChangeRequest",
            command: "git",
            cwd: input.cwd,
            args: ["reset", "--keep", pull.head.sha],
          });
        }
      },
      (effect, input) => effect.pipe(mapError("checkoutChangeRequest", input.cwd)),
    ),
  });
});
