import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  type HostAccountChoice,
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  parseGitHubRepositorySelector,
  resolveGitHubRepository,
} from "./gitHubRepositoryResolution.ts";

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};

const choosesLogin = ({ account, owners = {}, repositories = {} }: HostAccountChoice) =>
  account !== undefined || Object.keys(owners).length > 0 || Object.keys(repositories).length > 0;

/**
 * `GH_TOKEN` for an agent in a checkout whose repository Settings read as a chosen `gh` login,
 * so the agent's own `gh` acts as that account too. Only on github.com and GHE.com: gh sends
 * `GH_TOKEN` to whatever such host a command names, while an Enterprise Server keeps gh's own
 * per-host login. A saved or environment token outranks the choice and is never handed over.
 */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const environment = yield* HostProcess.Environment;

  // A lookup that did not finish, such as Git timing out on a busy machine, repeats the last one that
  // did: a changed login replaces the agent's process, which its background work does not allow.
  const lastGitRead = yield* Cache.make({
    capacity: 512,
    lookup: (_cwd: string) => Effect.succeed({ remotes: "", resolved: "" }),
  });
  const lastCredential = yield* Cache.make({
    capacity: 32,
    lookup: (_choice: string) => Effect.succeed(Option.none<GitHubCredentials.GitHubCredential>()),
  });

  /** Null when Git did not answer. */
  const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
    sourceControlHost.process
      .run({
        operation: "GitHubAgentEnvironment.resolveRepository",
        command: "git",
        args,
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => null),
      );

  /** The repository `gh` would act on in `cwd`: GH_REPO, then the remotes. */
  const repositoryOf = Effect.fnUntraced(function* (cwd: string, gitUnavailable: boolean) {
    const defaultHost = (environment.GH_HOST ?? "github.com").toLowerCase();
    const override = environment.GH_REPO?.trim();
    const fromEnvironment = override ? parseGitHubRepositorySelector(override, defaultHost) : null;
    if (fromEnvironment !== null) return fromEnvironment;
    const [freshRemotes, freshResolved] = gitUnavailable
      ? [null, null]
      : yield* Effect.all(
          [
            gitRead(cwd, ["remote", "-v"]),
            gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
          ],
          { concurrency: 2 },
        );
    const last = yield* Cache.get(lastGitRead, cwd);
    const remotes = freshRemotes ?? last.remotes;
    // Marks name a remote, so they say nothing about a remote list that changed since.
    const resolved = freshResolved ?? (remotes === last.remotes ? last.resolved : "");
    yield* Cache.set(lastGitRead, cwd, { remotes, resolved });
    return resolveGitHubRepository({ remotes, resolved, hostHint: undefined, defaultHost }).locator;
  });

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (
    cwd: string,
    options?: { readonly gitUnavailable?: boolean },
  ) {
    const settings = yield* sourceControlHost.settings.get.pipe(Effect.option);
    if (Option.isNone(settings)) return NONE;
    const { hosts } = readSourceControlHostSettings(
      GitHubClient.settings,
      settings.value.sourceControlHosts[GitHubClient.definition.kind],
    );
    // Runs on every turn start: don't spawn git unless a chosen login could apply.
    const mayApply = Object.entries(hosts).some(
      ([host, choice]) => GitHubCredentials.isGitHubDotCom(host) && choosesLogin(choice),
    );
    if (!mayApply) return NONE;
    const locator = yield* repositoryOf(cwd, options?.gitUnavailable === true);
    if (locator === null || !GitHubCredentials.isGitHubDotCom(locator.host)) return NONE;
    const repository = `${locator.owner}/${locator.name}`;
    const chosen = hostAccountsFor(hosts[locator.host], repository);
    if (chosen.length === 0) return NONE;
    const choice = [locator.host, ...chosen].join("\u0000");
    // Only for the login whose own lookup did not finish: gh may have just said another is signed out.
    const lastFor = (error: { readonly account?: string | undefined }) =>
      Cache.get(lastCredential, choice).pipe(
        Effect.map(
          Option.filter(({ account }) => account !== undefined && account === error.account),
        ),
      );
    const credential = yield* credentials.get(locator.host, repository).pipe(
      Effect.asSome,
      Effect.catchTags({
        GitHubCliTimeoutError: lastFor,
        GitHubCliFailedError: lastFor,
      }),
      Effect.orElseSucceed(() => Option.none<GitHubCredentials.GitHubCredential>()),
    );
    yield* Cache.set(lastCredential, choice, credential);
    return Option.isSome(credential) &&
      credential.value.source === "gh" &&
      credential.value.account !== undefined &&
      chosen.includes(credential.value.account)
      ? {
          GH_TOKEN: Redacted.make(Redacted.value(credential.value.token), {
            label: `${locator.host}/${credential.value.account}`,
          }),
        }
      : NONE;
  });
});
