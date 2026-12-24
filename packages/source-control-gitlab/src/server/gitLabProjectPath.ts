import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { VcsProcessExitError } from "@t3tools/contracts/vcs";

import * as GitLabCli from "./GitLabCli.ts";

const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCommandError = Schema.is(GitLabCli.GitLabCliCommandError);
const decodeNamespaceExists = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ exists: Schema.Boolean })),
);
const decodeProject = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ path_with_namespace: Schema.String, web_url: Schema.String }),
  ),
);

export interface GitLabProjectTarget {
  readonly cwd: string;
  readonly host?: string | undefined;
  readonly repository: string;
}

// One lookup per host, run from whichever checkout asked first.
class HostLookup implements Equal.Equal {
  readonly host: string;
  readonly cwd: string;
  constructor(host: string, cwd: string) {
    this.host = host;
    this.cwd = cwd;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof HostLookup && that.host === this.host;
  }
  [Hash.symbol](): number {
    return Hash.string(this.host);
  }
}

const withoutOuterSlashes = (path: string) =>
  path
    .trim()
    .split("/")
    .filter((part) => part.length > 0)
    .join("/");

function isNotFound(error: GitLabCli.GitLabCliError): boolean {
  if (!isCommandError(error) || !isVcsProcessExitError(error.cause)) return false;
  return error.cause.failureKind === undefined
    ? /\bnot found\b/iu.test(error.cause.detail)
    : error.cause.failureKind === "not-found";
}

/**
 * Below a URL prefix (glab's `subfolder`, or a path in `api_host`) a link names a project by its
 * browser path, prefix included. Nothing says whether a path came from a link, so the prefix is
 * taken off only where no namespace is named like it: there the path as written names no project.
 */
export const make = Effect.fnUntraced(function* (
  gitlab: Pick<GitLabCli.GitLabCli["Service"], "execute">,
) {
  const configValue = (lookup: HostLookup, name: string) =>
    gitlab
      .execute({
        cwd: lookup.cwd,
        host: lookup.host,
        args: ["config", "get", name, "--host", lookup.host],
      })
      .pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.orElseSucceed(() => null),
      );

  const prefixes = yield* Cache.makeWith(
    Effect.fnUntraced(function* (lookup: HostLookup) {
      const [subfolder, apiHost] = yield* Effect.all(
        [configValue(lookup, "subfolder"), configValue(lookup, "api_host")],
        { concurrency: 2 },
      );
      // glab drops `api_host`'s own path when `subfolder` is set.
      const prefix =
        withoutOuterSlashes(subfolder ?? "") ||
        withoutOuterSlashes((apiHost ?? "").replace(/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/]*/iu, ""));
      const read = subfolder !== null && apiHost !== null;
      if (prefix.length === 0) return { prefix: null, read };
      // Unlike a project read, this also answers for namespaces the account cannot see.
      const taken = yield* gitlab
        .execute({
          cwd: lookup.cwd,
          host: lookup.host,
          args: ["api", `namespaces/${encodeURIComponent(prefix.split("/")[0]!)}/exists`],
        })
        .pipe(
          Effect.map((result) =>
            Option.match(decodeNamespaceExists(result.stdout.trim()), {
              onNone: () => null,
              onSome: (namespace) => namespace.exists,
            }),
          ),
          Effect.catch((error) => Effect.succeed(isNotFound(error) ? false : null)),
        );
      return { prefix: taken === false ? prefix : null, read: read && taken !== null };
    }),
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value.read ? "1 hour" : "1 minute"),
    },
  );

  const apiPaths = yield* Cache.makeWith(
    Effect.fnUntraced(function* (key: string) {
      const [host = "", cwd = "", repository = ""] = key.split("\n");
      const written = repository.toLowerCase();
      const view = yield* gitlab
        .execute({
          cwd,
          host,
          args: ["repo", "view", `https://${host}/${repository}`, "--output", "json"],
        })
        .pipe(Effect.result);
      if (Result.isFailure(view)) {
        // No project is served at that URL, which leaves the path as written.
        return isNotFound(view.failure) ? repository : yield* view.failure;
      }
      return Option.match(decodeProject(view.success.stdout.trim()), {
        onNone: () => repository,
        onSome: (project) =>
          URL.parse(project.web_url)?.pathname.replace(/\/$/u, "").toLowerCase() === `/${written}`
            ? project.path_with_namespace
            : repository,
      });
    }),
    { capacity: 256, timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 hour" : 0) },
  );

  const hostLookup = (target: GitLabProjectTarget) => {
    if (target.host === undefined) return null;
    const host = GitLabCli.hostOf(target.host);
    // A prefix, a namespace and a project: shorter paths cannot hold a prefix.
    return host === "gitlab.com" || target.repository.split("/").length < 3
      ? null
      : new HostLookup(host, target.cwd);
  };

  /**
   * Sends `request` for the project's API path. Only the first read on a host goes out before
   * glab's config has answered, beside it, and is repeated when the path turns out to differ.
   */
  const onProject = <A>(
    target: GitLabProjectTarget,
    request: (repository: string) => Effect.Effect<A, GitLabCli.GitLabCliError>,
    options: { readonly write: boolean },
  ): Effect.Effect<A, GitLabCli.GitLabCliError> => {
    const lookup = hostLookup(target);
    if (lookup === null) return request(target.repository);
    const written = target.repository.trim();
    const apiPath = Cache.get(prefixes, lookup).pipe(
      Effect.flatMap(({ prefix }) =>
        prefix !== null && written.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)
          ? Cache.get(apiPaths, `${lookup.host}\n${target.cwd}\n${written}`)
          : Effect.succeed(written),
      ),
    );
    return Cache.getOption(prefixes, lookup).pipe(
      Effect.flatMap((known) =>
        options.write || Option.isSome(known)
          ? apiPath.pipe(Effect.flatMap(request))
          : Effect.all([request(written).pipe(Effect.result), apiPath], { concurrency: 2 }).pipe(
              Effect.flatMap(([asWritten, path]) =>
                path === written ? Effect.fromResult(asWritten) : request(path),
              ),
            ),
      ),
    );
  };

  return { onProject };
});
