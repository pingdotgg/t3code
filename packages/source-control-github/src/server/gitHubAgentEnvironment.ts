import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  type HostAccountChoice,
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  parseGitHubRepositorySelector,
  resolveGitHubRepository,
} from "./gitHubRepositoryResolution.ts";

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};
const UNANSWERED = "unanswered";
const REMEMBERED_CHECKOUTS = 512;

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
    const [remotes, resolved] = yield* Effect.all(
      [
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 2 },
    );
    if (remotes === undefined) return UNANSWERED;
    return resolveGitHubRepository({
      remotes,
      resolved: resolved ?? "",
      hostHint: undefined,
      defaultHost,
    }).locator;
  });

  // A git or gh that did not answer says nothing about the login, so the checkout's last one is
  // named again with an empty value: its running agents are kept, and no token is remembered.
  const lastLogin = new Map<
    string,
    { host: string; repository: string; account: string; chosen: string }
  >();

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (
    cwd: string,
    options?: { readonly repositoryUnread?: boolean },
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
    const last = lastLogin.get(cwd);
    const forget = () => {
      lastLogin.delete(cwd);
      return NONE;
    };
    const unanswered = (host: string, repository: string) =>
      last?.host === host &&
      last.repository === repository &&
      hosts[host]?.enabled !== false &&
      // The same logins in the same order: a newly preferred one must not run as the old.
      hostAccountsFor(hosts[host], repository).join("\n") === last.chosen
        ? { GH_TOKEN: Redacted.make("", { label: `${host}/${last.account}` }) }
        : forget();
    if (!mayApply) return forget();
    const locator = options?.repositoryUnread ? UNANSWERED : yield* repositoryOf(cwd);
    if (locator === UNANSWERED) {
      return last === undefined ? NONE : unanswered(last.host, last.repository);
    }
    if (locator === null || !GitHubCredentials.isGitHubDotCom(locator.host)) return forget();
    const repository = `${locator.owner}/${locator.name}`;
    const chosen = hostAccountsFor(hosts[locator.host], repository);
    if (chosen.length === 0) return forget();
    const credential = yield* credentials.get(locator.host, repository).pipe(Effect.result);
    if (Result.isFailure(credential)) {
      const { _tag } = credential.failure;
      return _tag === "GitHubCliTimeoutError" || _tag === "GitHubCliFailedError"
        ? unanswered(locator.host, repository)
        : forget();
    }
    const { account, source, token } = credential.success;
    if (source !== "gh" || account === undefined || !chosen.includes(account)) return forget();
    lastLogin.delete(cwd);
    lastLogin.set(cwd, { host: locator.host, repository, account, chosen: chosen.join("\n") });
    if (lastLogin.size > REMEMBERED_CHECKOUTS) lastLogin.delete(lastLogin.keys().next().value!);
    return {
      GH_TOKEN: Redacted.make(Redacted.value(token), { label: `${locator.host}/${account}` }),
    };
  });
});
