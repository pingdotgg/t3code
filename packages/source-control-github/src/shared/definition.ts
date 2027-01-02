import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  hostCredentialSettingsFields,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseIssuePath,
  parseCommitPath,
  repositoryUrlFromPagePath,
  projectChangeRequestHost,
  remoteWebOrigin,
  type SourceControlAppSignIn,
} from "@t3tools/source-control-core/shared/definition";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";

import { gitHubMediaUrl, gitHubRawFileUrl } from "./gitHubMedia.ts";
import { icon } from "./icon.ts";
import { gitHubReferenceAutolinks } from "./referenceAutolinks.ts";

const CHECKOUT_COMMAND = /^gh\s+(?:pr\s+(?:checkout|co)|co)\s+(.+)$/i;

function checkoutCommandArgument(input: string) {
  const args = tokenizeCliArgs(CHECKOUT_COMMAND.exec(input)?.[1]).values();
  let reference: string | null = null;
  for (const arg of args) {
    if (arg === "-f" || arg === "--force" || arg === "--detach" || arg === "--recurse-submodules")
      continue;
    if (arg === "-b" || arg === "--branch" || arg === "--worktree") {
      const value = args.next().value;
      if (!value || value.startsWith("-")) return null;
      continue;
    }
    if (arg.startsWith("--branch=") || arg.startsWith("--worktree=")) continue;
    // Never drop a repository override and resolve its number against the current project.
    if (arg.startsWith("-") || reference !== null) return null;
    reference = arg;
  }
  return reference;
}

const CHANGE_REQUEST_REFERENCE =
  /^https?:\/\/[^/?#\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)(?:[/?#].*)?$/i;

// GitHub Enterprise Server runs on any hostname, so the `<owner>/<repo>/pull/<n>` route alone
// identifies a GitHub pull request.
const CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u;
const COMMIT_PATH =
  /^\/([^/]+\/[^/]+)\/(?:commit|pull\/\d+\/(?:commits|changes))\/([0-9a-f]+)\/?$/iu;
const ISSUE_PATH = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u;
// A repository is exactly two segments here, so its bare URL matches too and loses a `?tab=` suffix.
const REPOSITORY_PAGE_PATH =
  /^\/(?!(?:orgs|organizations|enterprises|settings|marketplace|sponsors|apps|topics|collections|users|pulls|issues)\/)([^/]+\/[^/]+)(?:\/?$|\/(?:tree|blob|blame|raw|archive|tarball|zipball|pulls?|stack|issues|commits?|compare|(?:releases|tags)(?:\.atom)?|branches|actions|runs|discussions|wiki|labels|milestones?|projects|packages|pkgs|queue|deployments|rules|settings|security|insights|pulse|graphs|network|activity|forks?|stargazers|watchers|custom-properties|attestations|edit|new|upload|delete|search|find|community|contribute|contributors|codespaces)(?:\/|$))/u;

const KIND = SourceControlProviderKind.make("github");

function isGitHubHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "github.com" || host.endsWith(".ghe.com") || host.split(".").includes("github");
}

function isRepositoryPath(repository: string): boolean {
  const segments = repository.split("/");
  return (
    segments.length === 2 &&
    // GitHub owner and repository names are only these characters, so nothing here can
    // be an encoded dot segment, query or fragment that `new URL` would reinterpret.
    segments.every((segment) => /^[\w.-]+$/u.test(segment) && segment !== "." && segment !== "..")
  );
}

/** Signing in through the T3 Code for GitHub app lifts the per-user API rate limit to the app's. */
export const APP_SIGN_IN: SourceControlAppSignIn = {
  appName: "T3 Code for GitHub",
  hosts: ["github.com"],
  installUrl: "https://github.com/apps/t3-code-for-github/installations/new",
  revokeUrl: "https://github.com/settings/apps/authorizations",
};

export const settings = makeProviderSettingsSchema(hostCredentialSettingsFields);
export type GitHubSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "GitHub",
  pickerLabel: "GitHub",
  icon,
  searchKeywords: ["ghes", "enterprise"],
  credentials: {
    cliName: "gh",
    cliLabel: "GitHub CLI",
    loginCommand: "gh auth login",
    tokenEnvVar: "GH_TOKEN",
    tokenAccess: "read and write access to pull requests and contents",
    newTokenUrl: (host) => `https://${host}/settings/personal-access-tokens/new`,
    appSignIn: APP_SIGN_IN,
    accountRules: true,
  },
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  publicHost: "github.com",
  publishDescription: "github.com",
  publishHost: () => "github.com",
  newRepositoryOwner: (account) => ({ owner: account }),
  defaultCloneTransport: "https",
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) => {
    if (!Number.isSafeInteger(number) || number < 1) return null;
    if (webUrl) return changeRequestUrlBelow(webUrl, `pull/${number}`);
    if (!isRepositoryPath(repository)) return null;
    try {
      return new URL(`/${repository}/pull/${number}`, remoteWebOrigin(host, remoteUrl)).toString();
    } catch {
      return null;
    }
  },
  commitUrl: (input) =>
    isRepositoryPath(input.repository) ? buildCommitUrl(input, "commit") : null,
  // A known project's host can be any GitHub Enterprise Server name.
  parseCommitUrl: (url, known) =>
    known || isGitHubHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null,
  parseChangeRequestUrl: (url) => parseChangeRequestPath(url, CHANGE_REQUEST_PATH),
  // `/issues/` is too generic a path to believe from a host that is not GitHub's, unless a known
  // project's host vouches for it as a GitHub Enterprise Server.
  parseIssueUrl: (url, known) =>
    known || isGitHubHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null,
  repositoryUrlFromPage: (url, known) =>
    known || isGitHubHost(url.hostname)
      ? repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH)
      : null,
  // GitHub writes every bare reference through `/issues/`, including pull requests.
  changeRequestUrlFromReferenceAutolink: (url) => {
    const match = isGitHubHost(url.hostname) ? ISSUE_PATH.exec(url.pathname) : null;
    if (match?.[1] === undefined || match[2] === undefined) return null;
    const candidate = new URL(url);
    candidate.pathname = `/${match[1]}/pull/${match[2]}`;
    return candidate.toString();
  },
  changeRequestActions: new Set([
    "merge",
    "ready",
    "draft",
    "close",
    "reopen",
    "delete-branch",
    "update-branch",
    "enable-auto-merge",
    "disable-auto-merge",
    "revert",
    "approve-workflows",
  ] as const),
  checkoutCommand: ({ number }) => `gh pr checkout ${number}`,
  changeRequestCloseCommand: /\bgh\s+(?:pr\s+(?:merge|close)|stack\s+merge)\b/u,
  // `new` is gh's alias for `create`.
  changeRequestCreateCommand: /\bgh\s+pr\s+(?:create|new)\b/u,
  // Bot accounts have no profile page; GraphQL reports their logins without the `[bot]` suffix.
  authorProfileUrl: ({ login, isBot }, repositoryUrl) =>
    isBot === true || login.endsWith("[bot]")
      ? null
      : new URL(`/${encodeURIComponent(login)}`, repositoryUrl).toString(),
  referenceAutolinks: gitHubReferenceAutolinks,
  githubEmoji: true,
  pageRelativeLinks: true,
  changeRequestChecksUrl: (changeRequestUrl) => `${changeRequestUrl.replace(/\/+$/u, "")}/checks`,
  changeRequestArtifactsUrl: (url) =>
    url.startsWith("https://github.com/") ? changeRequestUrlBelow(url, "artifacts") : null,
  // Before servers reported their actions, GitHub was the only host they acted on from a list.
  changeRequestActionsWhenUnreported: new Set(["close", "merge", "ready", "reopen"] as const),
  // One search reads every repository on the host.
  changeRequestListScope: "host",
  hardLineBreaks: true,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument,
  isChangeRequestReference: (url) => CHANGE_REQUEST_REFERENCE.test(url),
  checkoutChangeRequestHost: (identity) => projectChangeRequestHost(identity, KIND),
  changeRequestHeadRef: (number) => `refs/pull/${number}/head`,
  // `*.ghe.com` is GitHub Enterprise Cloud with data residency, one subdomain per enterprise.
  recognizeRemote: ({ host, hostname }) =>
    isGitHubHost(hostname)
      ? {
          kind: KIND,
          // GitHub.com also serves SSH on port 443 from `ssh.github.com`.
          name:
            hostname === "github.com" || hostname === "ssh.github.com"
              ? "GitHub"
              : "GitHub Self-Hosted",
          baseUrl: `https://${hostname === "ssh.github.com" ? "github.com" : host}`,
        }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
  mediaUrl: gitHubMediaUrl,
  rawFileUrl: gitHubRawFileUrl,
  settings,
});
