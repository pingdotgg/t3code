import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  type HostAccountChoice,
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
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

  // A git or gh that does not answer says nothing about the login, so its last answer stands.
  const lastGit = yield* Cache.make({
    capacity: 512,
    lookup: (_cwd: string) => Effect.succeed({ remotes: "", resolved: "" }),
  });
  // By host and login. Null is an answer too: gh has no such login.
  const lastTokens = yield* Cache.make<string, Redacted.Redacted<string> | null | undefined>({
    capacity: 32,
    lookup: () => Effect.undefined,
  });
  const readHosts = sourceControlHost.settings.get.pipe(
    Effect.map((settings) => settings.sourceControlHosts[GitHubClient.definition.kind]),
    Effect.map((stored) => readSourceControlHostSettings(GitHubClient.settings, stored).hosts),
    Effect.orElseSucceed((): Readonly<Record<string, HostAccountChoice>> => ({})),
  );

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
        Effect.orElseSucceed(() => undefined),
      );

  /** The repository `gh` would act on in `cwd`: GH_REPO, then the remotes. */
  const repositoryOf = Effect.fnUntraced(function* (cwd: string) {
    const defaultHost = (environment.GH_HOST ?? "github.com").toLowerCase();
    const override = environment.GH_REPO?.trim();
    const fromEnvironment = override ? parseGitHubRepositorySelector(override, defaultHost) : null;
    if (fromEnvironment !== null) return fromEnvironment;
    const [remotes, marks] = yield* Effect.all(
      [
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 2 },
    );
    // Read after git so a timed-out lookup keeps a concurrent answer and its matching marks.
    const last = yield* Cache.get(lastGit, cwd);
    if (remotes === undefined) {
      return resolveGitHubRepository({
        remotes: last.remotes,
        resolved: last.resolved,
        hostHint: undefined,
        defaultHost,
      }).locator;
    }
    // Marks belong to the remotes they were read with.
    const resolved = marks ?? (remotes === last.remotes ? last.resolved : "");
    yield* Cache.set(lastGit, cwd, { remotes, resolved });
    return resolveGitHubRepository({ remotes, resolved, hostHint: undefined, defaultHost }).locator;
  });

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (cwd: string) {
    const hosts = yield* readHosts;
    // Runs on every turn start: don't spawn git unless a chosen login could apply.
    const mayApply = Object.entries(hosts).some(
      ([host, choice]) => GitHubCredentials.isGitHubDotCom(host) && choosesLogin(choice),
    );
    if (!mayApply) return NONE;
    const locator = yield* repositoryOf(cwd);
    if (locator === null || !GitHubCredentials.isGitHubDotCom(locator.host)) return NONE;
    const repository = `${locator.owner}/${locator.name}`;
    const chosen = hostAccountsFor(hosts[locator.host], repository);
    if (chosen.length === 0) return NONE;
    const answer = yield* credentials.get(locator.host, repository).pipe(
      Effect.map((credential) => (credential.source === "gh" ? credential : null)),
      Effect.catchTags({ GitHubNotSignedInError: () => Effect.succeed(null) }),
      Effect.catch((error) => Effect.succeed(error)),
    );
    const asked = answer && "account" in answer ? answer.account : undefined;
    const now = (yield* readHosts)[locator.host]; // It may have changed while git or gh ran.
    const current = now?.enabled === false ? [] : hostAccountsFor(now, repository);
    if (current.join() !== chosen.join()) return NONE;
    // gh is asked for the chosen logins in order, so it has none before the one it stopped at.
    // An unresolved active login on older gh without --user proves nothing about any chosen login.
    let stopped = answer !== null && "token" in answer && answer.accountUnresolved === true;
    for (const account of chosen) {
      const label = `${locator.host}/${account}`;
      stopped ||= account === asked;
      if (!stopped) yield* Cache.set(lastTokens, label, null);
      else if (answer && "token" in answer && account === asked)
        yield* Cache.set(lastTokens, label, answer.token);
      const last = yield* Cache.get(lastTokens, label);
      if (last === undefined) return NONE; // Unknown, so a later login must not stand in for it.
      if (last !== null) return { GH_TOKEN: Redacted.make(Redacted.value(last), { label }) };
    }
    return NONE;
  });
});
