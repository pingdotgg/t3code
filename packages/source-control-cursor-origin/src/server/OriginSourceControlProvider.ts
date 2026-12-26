import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import { CURSOR_ORIGIN_WEB_BASE_URL } from "../shared/definition.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  probeSourceControlProvider,
  providerAuth,
  type SourceControlCliDiscoverySpec,
  type SourceControlManagedCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";

import * as OriginCli from "./OriginCli.ts";
import { OriginCliError } from "./originCliError.ts";
import {
  OriginPullRequestListSchema,
  OriginPullRequestSchema,
  OriginRepositorySchema,
  pullReference,
  toOriginChangeRequest,
  type OriginRepository,
} from "./originPullRequests.ts";

const isOriginCliError = Schema.is(OriginCliError);

const discovery = {
  type: "cli",
  kind: SourceControlProviderKind.make("cursor-origin"),
  label: "Cursor Origin",
  executable: OriginCli.ORIGIN_COMMAND,
  versionArgs: ["--version"],
  authArgs: OriginCli.originAuthStatusArgs("authenticated"),
  parseAuth: (input) => {
    const status = OriginCli.parseOriginAuthStatus(input.stdout);
    if (status === null) return providerAuth({ status: "unknown" });
    return status.authenticated
      ? providerAuth({
          status: "authenticated",
          host: "origin.cursor.com",
        })
      : providerAuth({
          status: "unauthenticated",
          detail: "Run `origin auth login` to sign in to Cursor Origin.",
        });
  },
  installHint:
    "Install the Origin CLI with `curl -fsSL https://downloads.cursor.com/origin/install.sh | sh`, then run `origin auth login`.",
} satisfies SourceControlCliDiscoverySpec;

/**
 * Discovery names the account by its namespace slug, which is what owns its repositories (and so
 * what Publish fills in), rather than the email `origin auth status` reports.
 */
export const makeDiscovery = Effect.gen(function* () {
  const cli = yield* OriginCli.OriginCli;
  const { process } = yield* SourceControlHost.SourceControlHost;
  // Thread views run discovery too, and must not wait on Origin's API every time.
  const namespaces = yield* Cache.makeWith(cli.personalNamespace, {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? OriginCli.SESSION_TTL_MS : 0),
  });
  return {
    type: "managed-cli",
    kind: discovery.kind,
    label: discovery.label,
    installHint: discovery.installHint,
    probe: Effect.fn("OriginSourceControlProvider.discovery")(function* (cwd: string) {
      const item = yield* probeSourceControlProvider({ cwd, process, spec: discovery });
      if (item.status !== "available" || item.auth.status !== "authenticated") return item;
      // The status only says that a login is stored. A request shows whether it still works.
      const namespace = yield* Effect.result(Cache.get(namespaces, cwd));
      if (Result.isFailure(namespace) && namespace.failure.reason === "unauthenticated")
        return {
          ...item,
          auth: providerAuth({ status: "unauthenticated", detail: namespace.failure.detail }),
        };
      return { ...item, auth: { ...item.auth, account: Result.getSuccess(namespace) } };
    }),
    // `origin.cursor.com` is recognised from the remote alone, so there is nothing to refine.
    refineUnknownRemote: () => Effect.succeed(null),
  } satisfies SourceControlManagedCliDiscoverySpec;
});

const cloneUrls = (repository: OriginRepository, fallbackName: string) => {
  const nameWithOwner =
    repository.fullName ??
    (repository.owner ? `${repository.owner.slug}/${repository.name}` : fallbackName);
  const url = repository.cloneUrl ?? `https://origin.cursor.com/${nameWithOwner}.git`;
  // Origin documents no SSH clone URL, and `origin auth login` already configures git's HTTPS
  // credential helper, so HTTPS stands in for both.
  return { nameWithOwner, url, sshUrl: url };
};

export const make = Effect.gen(function* () {
  const cli = yield* OriginCli.OriginCli;
  const fs = yield* FileSystem.FileSystem;
  const { git } = yield* SourceControlHost.SourceControlHost;

  const mapError = (
    operation: string,
    cwd: string,
    extra?: { readonly repository?: string; readonly reference?: string },
  ) =>
    Effect.mapError(
      (cause: unknown) =>
        new SourceControlProviderError({
          provider: SourceControlProviderKind.make("cursor-origin"),
          operation,
          cwd,
          command: OriginCli.ORIGIN_COMMAND,
          ...(extra?.repository
            ? {
                repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                  extra.repository,
                ),
              }
            : {}),
          ...(extra?.reference
            ? {
                reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                  extra.reference,
                ),
              }
            : {}),
          detail: isOriginCliError(cause) ? cause.detail : "Cursor Origin operation failed.",
          cause,
        }),
    );

  const getRepository = (cwd: string, repository: string, operation: string) =>
    cli.api(
      { cwd, operation, path: OriginCli.originRepositoryPath(repository) },
      OriginRepositorySchema,
    );

  return SourceControlProvider.SourceControlProvider.of({
    kind: SourceControlProviderKind.make("cursor-origin"),

    /** Origin's browser pages live on cursor.com, not on the git host the remote names. */
    refineRepositoryIdentity: Effect.fn("OriginSourceControlProvider.refineRepositoryIdentity")(
      ({ identity }) => {
        const path = SourceControlProvider.repositoryPathFromRemoteUrl(identity.locator.remoteUrl);
        return Effect.succeed(
          identity.provider === "cursor-origin" && path
            ? { ...identity, webUrl: `${CURSOR_ORIGIN_WEB_BASE_URL}/${path}` }
            : identity,
        );
      },
    ),

    listChangeRequests: Effect.fn("OriginSourceControlProvider.listChangeRequests")(
      function* (input) {
        const repository = yield* cli.resolveRepository(input);
        const head = SourceControlProvider.sourceBranch(input);
        const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
        const query = new URLSearchParams({
          head,
          state: input.state,
          pageSize: String(limit),
          sortBy: "updated",
        });
        const page = yield* cli.api(
          {
            cwd: input.cwd,
            operation: "listChangeRequests",
            path: `${OriginCli.originRepositoryPath(repository)}/pulls?${query}`,
          },
          OriginPullRequestListSchema,
        );
        return (page.pullRequests ?? []).map(toOriginChangeRequest);
      },
      (effect, input) =>
        effect.pipe(mapError("listChangeRequests", input.cwd, { reference: input.headSelector })),
    ),

    getChangeRequest: Effect.fn("OriginSourceControlProvider.getChangeRequest")(
      function* (input) {
        const reference = pullReference(input.reference);
        const repository = reference.repository ?? (yield* cli.resolveRepository(input));
        const number = reference.number;
        if (number === null)
          return yield* new OriginCliError({
            operation: "getChangeRequest",
            cwd: input.cwd,
            reason: "not-found",
            detail: "Specify a pull request number or Cursor Origin pull request URL.",
          });
        return toOriginChangeRequest(
          yield* cli.api(
            {
              cwd: input.cwd,
              operation: "getChangeRequest",
              path: `${OriginCli.originRepositoryPath(repository)}/pulls/${number}`,
            },
            OriginPullRequestSchema,
          ),
        );
      },
      (effect, input) =>
        effect.pipe(mapError("getChangeRequest", input.cwd, { reference: input.reference })),
    ),

    createsDraftChangeRequests: true,
    createChangeRequest: Effect.fn("OriginSourceControlProvider.createChangeRequest")(
      function* (input) {
        const repository = input.target?.repository ?? (yield* cli.resolveRepository(input));
        // Origin creates drafts unless told otherwise, so `draft` is always sent.
        yield* cli.api(
          {
            cwd: input.cwd,
            operation: "createChangeRequest",
            method: "POST",
            path: `${OriginCli.originRepositoryPath(repository)}/pulls`,
            body: {
              title: input.title,
              body: yield* fs.readFileString(input.bodyFile),
              head: SourceControlProvider.sourceBranch(input),
              base: input.target?.refName ?? input.baseRefName,
              draft: input.draft === true,
            },
          },
          Schema.Unknown,
        );
      },
      (effect, input) =>
        effect.pipe(mapError("createChangeRequest", input.cwd, { reference: input.headSelector })),
    ),

    getRepositoryCloneUrls: Effect.fn("OriginSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const repositoryName = OriginCli.parseOriginRepository(input.repository);
        if (repositoryName === null) {
          const detail = "Specify an Origin repository as owner/name or a Cursor Origin URL.";
          return yield* new OriginCliError({
            operation: "getRepositoryCloneUrls",
            cwd: input.cwd,
            reason: "failed",
            detail,
            userFacingDetail: detail,
          });
        }
        const repository = yield* getRepository(
          input.cwd,
          repositoryName,
          "getRepositoryCloneUrls",
        ).pipe(
          Effect.mapError((error) =>
            error.reason === "not-found"
              ? new OriginCliError({
                  ...error,
                  userFacingDetail: SourceControlProvider.repositoryNotFoundDetail(repositoryName),
                })
              : error.httpStatus === 403
                ? new OriginCliError({
                    ...error,
                    userFacingDetail: `Your Cursor account does not have access to ${SourceControlProvider.transportSafeSourceControlErrorValue(repositoryName)} on Origin. Ask the repository owner for access and try again.`,
                  })
                : error,
          ),
        );
        return cloneUrls(repository, repositoryName);
      },
      (effect, input) =>
        effect.pipe(
          mapError("getRepositoryCloneUrls", input.cwd, { repository: input.repository }),
        ),
    ),

    createRepository: Effect.fn("OriginSourceControlProvider.createRepository")(
      function* (input) {
        if (input.visibility === "public")
          return yield* new OriginCliError({
            operation: "createRepository",
            cwd: input.cwd,
            reason: "failed",
            detail: "Cursor Origin repositories are private. Choose private visibility.",
          });
        const parts = input.repository.split("/");
        if (parts.length > 2 || parts.some((part) => part.trim().length === 0))
          return yield* new OriginCliError({
            operation: "createRepository",
            cwd: input.cwd,
            reason: "failed",
            detail: "Specify an Origin repository as owner/name or name.",
          });
        const [owner, name] =
          parts.length === 2 ? parts : [yield* cli.personalNamespace(input.cwd), input.repository];
        yield* cli.api(
          {
            cwd: input.cwd,
            operation: "createRepository",
            method: "POST",
            path: `/v1/origin/repos/${encodeURIComponent(owner ?? "")}`,
            body: { name },
          },
          OriginRepositorySchema,
        );
        // Origin creates repositories internal (visible to the whole team) and only takes a
        // visibility on update, so the repository is made private straight after.
        const madePrivate = yield* cli
          .api(
            {
              cwd: input.cwd,
              operation: "createRepository",
              method: "PATCH",
              path: OriginCli.originRepositoryPath(`${owner}/${name}`),
              body: { visibility: "private" },
            },
            OriginRepositorySchema,
          )
          .pipe(
            Effect.retry({
              times: 2,
              schedule: Schedule.spaced("1 second"),
              while: (error) =>
                error.reason !== "rate-limited" && error.reason !== "unauthenticated",
            }),
            Effect.mapError(
              (cause) =>
                new OriginCliError({
                  operation: "createRepository",
                  cwd: input.cwd,
                  reason: cause.reason,
                  ...(cause.retryAt === undefined ? {} : { retryAt: cause.retryAt }),
                  detail: `Created ${owner}/${name}, but could not make it private, so your Cursor team can still see it. Set it to private on cursor.com.`,
                  cause,
                }),
            ),
          );
        return cloneUrls(madePrivate, `${owner}/${name}`);
      },
      (effect, input) =>
        effect.pipe(mapError("createRepository", input.cwd, { repository: input.repository })),
    ),

    getDefaultBranch: Effect.fn("OriginSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const repository = yield* cli.resolveRepository(input);
        return (
          (yield* getRepository(input.cwd, repository, "getDefaultBranch")).defaultBranch ?? null
        );
      },
      (effect, input) => effect.pipe(mapError("getDefaultBranch", input.cwd)),
    ),

    checkoutChangeRequest: Effect.fn("OriginSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const repository = yield* cli.resolveRepository(input);
        const { repository: linked, number } = pullReference(input.reference);
        const reference = input.reference.trim();
        // The CLI reads a leading dash as a flag and ignores a target after `--`; no branch starts
        // with one.
        if (number === null && reference.startsWith("-"))
          return yield* new OriginCliError({
            operation: "checkoutChangeRequest",
            cwd: input.cwd,
            reason: "not-found",
            detail: "Specify a pull request number, branch, or Cursor Origin pull request URL.",
          });
        if (linked !== null && linked !== repository.toLowerCase())
          return yield* new OriginCliError({
            operation: "checkoutChangeRequest",
            cwd: input.cwd,
            reason: "not-found",
            detail: `That pull request is in ${linked}, not this checkout's ${repository}.`,
          });
        yield* cli.execute({
          cwd: input.cwd,
          operation: "checkoutChangeRequest",
          args: [
            "pr",
            "checkout",
            "-R",
            repository,
            "--remote",
            input.context?.remoteName ?? (yield* git.resolvePrimaryRemoteName(input.cwd)),
            ...(input.force ? ["--force"] : []),
            number === null ? reference : String(number),
          ],
        });
      },
      (effect, input) =>
        effect.pipe(mapError("checkoutChangeRequest", input.cwd, { reference: input.reference })),
    ),
  });
});
