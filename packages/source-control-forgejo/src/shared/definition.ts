import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  type ChangeRequestHostIdentity,
  defineSourceControl,
  isChangeRequestAuthorityOfProject,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseIssuePath,
  parseCommitPath,
  repositoryUrlFromPagePath,
  projectChangeRequestHost,
  remoteWebOrigin,
} from "@t3tools/source-control-core/shared/definition";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { icon } from "./icon.ts";

const CHECKOUT_COMMAND = /^(?:(fj|gt)\s+pr|(tea)\s+(?:pr|pulls?))\s+(?:checkout|co)\s+(.+)$/i;

// The options of each program that only affect the local checkout. tea's `--branch` takes no value.
const CHECKOUT_OPTIONS = {
  fj: {
    skip: /^(?:-S|--ssh(?:=.+)?|--(?:branch-name|identity-file)=.+)$/,
    skipWithValue: /^(?:--branch-name|-I|--identity-file)$/,
  },
  gt: {
    skip: /^(?:-f|--force|--detach|--update|--branch=.+)$/,
    skipWithValue: /^(?:-b|--branch)$/,
  },
  tea: { skip: /^(?:-b|--branch(?:=.+)?)$/, skipWithValue: null },
};

function checkoutCommandArgument(input: string) {
  const command = CHECKOUT_COMMAND.exec(input);
  if (!command) return null;
  const program = (command[1] ?? command[2])?.toLowerCase() as keyof typeof CHECKOUT_OPTIONS;
  const options = CHECKOUT_OPTIONS[program];
  const args = tokenizeCliArgs(command[3]).values();
  let reference: string | null = null;
  for (const arg of args) {
    if (options.skip.test(arg)) continue;
    if (options.skipWithValue?.test(arg)) {
      const value = args.next().value;
      if (!value || value.startsWith("-")) return null;
      continue;
    }
    // Never drop a repository override and resolve its number against the current project.
    if (arg.startsWith("-") || reference !== null) return null;
    reference = arg;
  }
  return reference;
}

const CHANGE_REQUEST_REFERENCE =
  /^https?:\/\/[^/\s]+\/(?:[^/\s]+\/)+[^/\s]+\/pulls\/(\d+)(?:[/?#].*)?$/i;

// Forgejo and Gitea run on any hostname, possibly mounted below a path.
const CHANGE_REQUEST_PATH = /^\/([^/]+(?:\/[^/]+)+)\/pulls\/(\d+)(?:\/|$)/u;
// Forgejo reserves `-` as a repository name, and GitLab ends a project path with `/-/commit/`.
const COMMIT_PATH =
  /^\/([^/]+(?:\/[^/]+)*\/(?!-\/)[^/]+)\/(?:commit|pulls\/\d+\/commits)\/([0-9a-f]+)\/?$/iu;
const ISSUE_PATH = /^\/([^/]+(?:\/[^/]+)+)\/issues\/(\d+)(?:\/|$)/u;
const REPOSITORY_PAGE_PATH = /^\/([^/]+(?:\/[^/]+)+?)\/src\/(?:branch|tag|commit)\/[^/]/u;
// These public servers have no mount path, so a repository is exactly two segments here.
const ROOT_MOUNTED_HOSTS = new Set(["codeberg.org", "gitea.com"]);
// An owner's own boards are at `/owner/-/projects`, which names no repository.
const ROOT_MOUNTED_PAGE_PATH =
  /^\/(?!(?:org|user|-)\/)([^/]+\/(?!-\/)[^/]+)\/(?:src|raw|media|blame|find|archive|rss|atom|search|commits?|graph|issues|pulls|compare|releases|tags|branches|labels|milestones?|activity|actions|projects|packages|forks|stars|watchers|settings|wiki)(?:\/|$)/u;
// The repository's own page, which a README heading's link opens with a fragment.
const REPOSITORY_HOME_PATH =
  /^\/(?!(?:explore|notifications|org|repo|user|-)\/)([^/]+\/[^/]+)\/?$/u;

const KIND = SourceControlProviderKind.make("forgejo");

function isForgejoHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "codeberg.org" ||
    host.split(".").includes("forgejo") ||
    host.split(".").includes("gitea")
  );
}

const changeRequestHeadRef = (number: number) => `refs/pull/${number}/head`;

/**
 * The repository's browser URL the server resolved from the signed-in account, which is the
 * only place a Forgejo mounted below a path says so.
 */
function resolvedWebUrl(identity: ChangeRequestHostIdentity): URL | null {
  if (!identity?.webUrl) return null;
  try {
    const url = new URL(identity.webUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** A server's identity includes its port, which only its web URL or an HTTP remote names. */
function changeRequestHost(identity: ChangeRequestHostIdentity): string {
  const web = resolvedWebUrl(identity);
  if (web) return web.host.toLowerCase();
  try {
    const remote = new URL(identity?.locator?.remoteUrl ?? "");
    if (remote.protocol === "http:" || remote.protocol === "https:") {
      return remote.host.toLowerCase();
    }
  } catch {
    // SSH remotes do not name the web server.
  }
  return projectChangeRequestHost(identity, KIND);
}

export const definition = defineSourceControl({
  kind: KIND,
  label: "Forgejo",
  pickerLabel: "Forgejo / Gitea",
  icon,
  searchKeywords: ["gitea", "gt", "codeberg"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  // Codeberg is the public Forgejo; any other server is self-hosted.
  publicHost: "codeberg.org",
  publishDescription: "Your signed-in server",
  publishHost: (signedInHost) => signedInHost ?? "your server",
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "https",
  // The server's resolved web URL wins; otherwise an HTTP remote on the same host names the
  // origin, which may carry a port. SSH remotes say nothing about the web origin.
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `pulls/${number}`)
      : `${remoteWebOrigin(host, remoteUrl)}/${repository}/pulls/${number}`,
  // A server's identity includes its port, so the link carries it.
  parseChangeRequestUrl: (url) => {
    const link = parseChangeRequestPath(url, CHANGE_REQUEST_PATH);
    return link === null ? null : { ...link, authority: url.host.toLowerCase() };
  },
  // `/issues/` is too generic a path to believe from a host not named after Forgejo or Gitea,
  // unless a Forgejo project on that host vouches for it.
  parseIssueUrl: (url, known) =>
    known || isForgejoHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null,
  changeRequestUrlFromReferenceAutolink: () => null,
  commitUrl: (input) => buildCommitUrl(input, "commit"),
  parseCommitUrl: (url) => parseCommitPath(url, COMMIT_PATH),
  repositoryUrlFromPage: (url, known) => {
    // A mount path may itself contain `src/branch/`, so a `.git` path is always the clone URL.
    if (url.pathname.replace(/\/$/u, "").endsWith(".git")) return null;
    const route = ROOT_MOUNTED_HOSTS.has(url.hostname)
      ? ROOT_MOUNTED_PAGE_PATH
      : REPOSITORY_PAGE_PATH;
    const repositoryUrl =
      repositoryUrlFromPagePath(url, route) ??
      (known ? repositoryUrlFromPagePath(url, REPOSITORY_HOME_PATH) : null);
    // Elsewhere the same path is a GitLab project nested under groups named `src` and `branch`.
    return repositoryUrl === null || known ? repositoryUrl : url.href;
  },
  changeRequestActions: new Set([
    "merge",
    "ready",
    "draft",
    "close",
    "reopen",
    "update-branch",
    "enable-auto-merge",
    "disable-auto-merge",
  ] as const),
  // `fj` does not check out by number, so the command is one any clone can run.
  checkoutCommand: ({ number, repositoryUrl }) =>
    repositoryUrl
      ? `git fetch '${repositoryUrl.replaceAll("'", "'\\''")}' ${changeRequestHeadRef(number)} && git checkout -B pulls/${number} FETCH_HEAD`
      : null,
  // The archived tea also took `pull` for `pulls` and `m` for `merge`.
  changeRequestCloseCommand: /\b(?:tea\s+(?:pr|pulls?)|(?:fj|gt)\s+pr)\s+(?:merge|m|close)\b/u,
  // tea comments with its own top-level command, and `review-comments` only lists.
  changeRequestEditCommand:
    /\b(?:tea\s+(?:(?:pr|pulls?)\s+(?:edit|reopen|review|approve|reject|reply|resolve|unresolve)|comments?(?!\s+(?:list|ls)\b))|(?:fj|gt)\s+pr\s+(?:edit|comment|review|reopen))(?![\w-])/u,
  authorProfileUrl: () => null,
  hardLineBreaks: true,
  githubEmoji: true,
  // Forgejo refuses a change request review without a summary, even with inline comments.
  reviewSummaryRequired: (verdict) => verdict === "request-changes",
  checkoutCommandArgument,
  isChangeRequestReference: (url) => CHANGE_REQUEST_REFERENCE.test(url),
  checkoutChangeRequestHost: () => null,
  changeRequestHeadRef,
  recognizeRemote: ({ remoteUrl, host, hostname }) =>
    isForgejoHost(hostname)
      ? {
          kind: KIND,
          name: "Forgejo",
          baseUrl: /^https?:/iu.test(remoteUrl) ? new URL(remoteUrl).origin : `https://${host}`,
        }
      : null,
  changeRequestHost,
  isChangeRequestInRepository: (identity, link) => {
    if (!isChangeRequestAuthorityOfProject(identity, link)) return false;
    const web = resolvedWebUrl(identity);
    if (!web)
      return isChangeRequestInProjectRepository(changeRequestHost(identity), identity, link);
    return (
      web.host.toLowerCase() === (link.authority ?? link.host).toLowerCase() &&
      canonicalRepositoryPath(web.pathname.replace(/^\/+|\/+$/g, "")) ===
        canonicalRepositoryPath(link.repository)
    );
  },
  // A server mounted below a path serves only repositories under that mount.
  canReadChangeRequestOnHost: (identity, link) => {
    const web = resolvedWebUrl(identity);
    if (!web) return isChangeRequestOnProjectHost(changeRequestHost(identity), identity, link);
    const mount = web.pathname
      .replace(/^\/+|\/+$/g, "")
      .split("/")
      .slice(0, -2)
      .join("/");
    return (
      web.host.toLowerCase() === (link.authority ?? link.host).toLowerCase() &&
      (!mount || link.repository.toLowerCase().startsWith(`${mount.toLowerCase()}/`))
    );
  },
});
