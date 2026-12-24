import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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

export interface GitLabProjectTarget {
  readonly cwd: string;
  readonly host?: string | undefined;
  readonly repository: string;
}

interface Installation {
  readonly prefix: string;
  /** No namespace has the prefix's name, so no project path can start with it. */
  readonly certain: boolean;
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

const trimSlashes = (path: string) => path.trim().replace(/^\/+|\/+$/gu, "");

/** GitLab answered that the project, or something in it, does not exist. */
export function isNotFound(error: unknown): boolean {
  if (!isCommandError(error) || !isVcsProcessExitError(error.cause)) {
    return false;
  }
  return error.cause.failureKind === undefined
    ? /\bnot found\b/iu.test(error.cause.detail)
    : error.cause.failureKind === "not-found";
}

/**
 * A link copied from a GitLab installed below a URL prefix (glab's `subfolder`, or a path in
 * `api_host`) names its project by browser path, prefix included, which the API does not know.
 * Nothing is looked up until GitLab misses the path as written.
 */
export const make = Effect.fnUntraced(function* (
  execute: GitLabCli.GitLabCli["Service"]["execute"],
) {
  const configValue = (lookup: HostLookup, name: string) =>
    execute({
      cwd: lookup.cwd,
      host: lookup.host,
      args: ["config", "get", name, "--host", lookup.host],
    }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );

  const installations = yield* Cache.makeWith(
    Effect.fnUntraced(function* (lookup: HostLookup) {
      const [subfolder, apiHost] = yield* Effect.all(
        [configValue(lookup, "subfolder"), configValue(lookup, "api_host")],
        { concurrency: 2 },
      );
      // glab drops `api_host`'s own path when `subfolder` is set.
      const prefix =
        trimSlashes(subfolder) ||
        trimSlashes(apiHost.replace(/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/]*/iu, ""));
      if (prefix.length === 0) return null;
      // A group or user may share the prefix's name. This endpoint also answers for namespaces
      // the account cannot see, unlike a project read, which says 404 for both.
      const certain = yield* execute({
        cwd: lookup.cwd,
        host: lookup.host,
        args: ["api", `namespaces/${encodeURIComponent(prefix.split("/")[0]!)}/exists`],
      }).pipe(
        Effect.map((result) =>
          Option.exists(decodeNamespaceExists(result.stdout.trim()), (name) => !name.exists),
        ),
        Effect.orElseSucceed(() => false),
      );
      return { prefix, certain } satisfies Installation;
    }),
    { capacity: 64, timeToLive: () => "5 minutes" },
  );

  const hostLookup = (target: GitLabProjectTarget) => {
    if (target.host === undefined) return null;
    const host = GitLabCli.hostOf(target.host);
    // A prefix, a namespace and a project: shorter paths cannot hold a prefix.
    return host === "gitlab.com" || target.repository.split("/").length < 3
      ? null
      : new HostLookup(host, target.cwd);
  };

  const belowPrefix = (installation: Installation | null, repository: string) => {
    if (installation === null) return null;
    const path = repository.trim();
    if (!path.startsWith(`${installation.prefix}/`)) return null;
    const below = path.slice(installation.prefix.length + 1);
    return below.includes("/") ? below : null;
  };

  /**
   * Sends `request` for the project's path as written, and for the path below the installation
   * prefix once GitLab misses that. A write only follows a prefix no namespace is named like:
   * otherwise the path as written may be a real project this account cannot reach.
   */
  const onProject = <A, E>(
    target: GitLabProjectTarget,
    request: (repository: string) => Effect.Effect<A, E>,
    options: {
      readonly write: boolean;
      readonly missed: (result: Result.Result<A, E>) => boolean;
    },
  ): Effect.Effect<A, E> => {
    const lookup = hostLookup(target);
    if (lookup === null) return request(target.repository);
    const resolve = (installation: Installation | null) =>
      installation !== null && (installation.certain || !options.write)
        ? belowPrefix(installation, target.repository)
        : null;
    return Cache.getOption(installations, lookup).pipe(
      Effect.flatMap((known) => {
        const settled =
          Option.isSome(known) && known.value?.certain === true ? resolve(known.value) : null;
        if (settled !== null) return request(settled);
        return request(target.repository).pipe(
          Effect.result,
          Effect.flatMap((result) =>
            options.missed(result)
              ? Cache.get(installations, lookup).pipe(
                  Effect.flatMap((installation) => {
                    const path = resolve(installation);
                    return path === null ? Effect.fromResult(result) : request(path);
                  }),
                )
              : Effect.fromResult(result),
          ),
        );
      }),
    );
  };

  /**
   * False when reads of this project may have been answered by the project below a prefix that
   * could also be a group, so a write by an id taken from them needs the path as written checked.
   */
  const readsAreCertain = (target: GitLabProjectTarget): Effect.Effect<boolean> => {
    const lookup = hostLookup(target);
    return lookup === null
      ? Effect.succeed(true)
      : Cache.get(installations, lookup).pipe(
          Effect.map(
            (installation) =>
              installation === null ||
              installation.certain ||
              belowPrefix(installation, target.repository) === null,
          ),
        );
  };

  return { onProject, readsAreCertain };
});
