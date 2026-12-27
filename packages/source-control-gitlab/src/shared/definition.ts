import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  buildCommitUrl,
  type ChangeRequestProjectIdentity,
  changeRequestUrlBelow,
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseIssuePath,
  parseCommitPath,
  repositoryUrlFromPagePath,
  projectChangeRequestHost,
  remoteWebOrigin,
} from "@t3tools/source-control-core/shared/definition";
import { gitLabMediaUrl, isGitLabProjectRelativePath } from "./gitLabMedia.ts";
import { icon } from "./icon.ts";
import { gitLabReferenceAutolinks } from "./referenceAutolinks.ts";

const CHECKOUT_COMMAND = /^glab\s+mr\s+checkout\s+(.+)$/i;
const CHANGE_REQUEST_REFERENCE =
  /^https?:\/\/[^/?#\s]+\/(?!groups\/)[^/?#\s]+(?:\/[^/?#\s]+)+\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i;

// Self-managed GitLab runs on any hostname and nests projects in groups.
const CHANGE_REQUEST_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+)\/-\/commit\/([0-9a-f]+)\/?$/iu;
// An incident is an issue that GitLab also serves at `/-/issues/incident/<iid>`. No project is
// below `/groups/`: a work item there is the group's own, such as an epic.
const ISSUE_PATH =
  /^\/(?!groups\/)([^/]+(?:\/[^/]+)+)\/-\/(?:issues(?:\/incident)?|work_items)\/(\d+)(?:\/|$)/u;
// Every GitLab page inside a project sits below its first `/-/`.
const REPOSITORY_PAGE_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+?)\/-\//u;
// The repository's own page, which a README heading's link opens with a fragment.
const REPOSITORY_HOME_PATH = /^\/(?!groups\/)((?:(?!-\/)[^/]+\/)+[^/]+)\/?$/u;

// `+` after the number shows the title, and `+s` the title with assignees and milestone.
const REFERENCE_FORMAT =
  /^((?:https?:)?\/\/[^?#]+\/-\/(?:issues(?:\/incident)?|work_items|epics|merge_requests)\/\d+)\+s?(?=$|[/?#])/u;

const KIND = SourceControlProviderKind.make("gitlab");

// GitLab.com also serves SSH on port 443 from this host but names every project on `gitlab.com`.
const ALT_SSH_HOST_KEY = /^altssh\.gitlab\.com\/(.+)$/u;

function canonicalRepositoryKey(key: string): string | null {
  const repository = ALT_SSH_HOST_KEY.exec(key)?.[1];
  return repository === undefined ? null : `gitlab.com/${repository}`;
}

function repositoryKeyFromRemote(key: string): string | null {
  return canonicalRepositoryKey(key)?.replace(/\.git$/u, "") ?? null;
}

// Saved identities reach the predicates as written, so a key from before this mapping still matches.
function withCanonicalKey<Identity extends { readonly canonicalKey: string }>(
  identity: Identity,
): Identity {
  const canonicalKey = canonicalRepositoryKey(identity.canonicalKey);
  return canonicalKey === null ? identity : { ...identity, canonicalKey };
}

/**
 * The path a GitLab is mounted below, `gitlab` for `https://host/gitlab/team/app`, where the
 * project's web address has it and its remote does not: an SSH remote names only `team/app`.
 */
function serverPathOf(identity: ChangeRequestProjectIdentity): string | null {
  const { canonicalKey, webUrl } = identity;
  const remoteName = canonicalKey.slice(canonicalKey.indexOf("/") + 1).toLowerCase();
  const webName = URL.parse(webUrl ?? "")
    ?.pathname.replace(/^\/+|\/+$/gu, "")
    .toLowerCase();
  return webName?.endsWith(`/${remoteName}`) ? webName.slice(0, -remoteName.length - 1) : null;
}

function webHost(host: string): string {
  return host === "altssh.gitlab.com" ? "gitlab.com" : host;
}

export const definition = defineSourceControl({
  kind: KIND,
  label: "GitLab",
  pickerLabel: "GitLab",
  icon,
  changeRequest: {
    shortLabel: "MR",
    shortLabelWithArticle: "an MR",
    singular: "merge request",
    plural: "merge requests",
  },
  repositoryPathHint: "group/project",
  publicHost: "gitlab.com",
  publishDescription: "gitlab.com",
  publishHost: () => null,
  newRepositoryOwner: (account) => ({ owner: account }),
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `-/merge_requests/${number}`)
      : `${remoteWebOrigin(webHost(host), remoteUrl)}/${repository}/-/merge_requests/${number}`,
  parseChangeRequestUrl: (url) => parseChangeRequestPath(url, CHANGE_REQUEST_PATH),
  parseIssueUrl: (url) => parseIssuePath(url, ISSUE_PATH),
  commitUrl: (input) => buildCommitUrl({ ...input, host: webHost(input.host) }, "-/commit"),
  parseCommitUrl: (url) => parseCommitPath(url, COMMIT_PATH),
  repositoryUrlFromPage: (url, known) =>
    repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH) ??
    (known ? repositoryUrlFromPagePath(url, REPOSITORY_HOME_PATH) : null),
  // `!12` already links the merge request itself; `#12` is always an issue.
  changeRequestUrlFromReferenceAutolink: (url) =>
    CHANGE_REQUEST_PATH.test(url.pathname) ? url.toString() : null,
  changeRequestActions: new Set([
    "merge",
    "ready",
    "draft",
    "close",
    "reopen",
    "update-branch",
    "enable-auto-merge",
    "disable-auto-merge",
    "revert",
    "delete-branch",
  ] as const),
  checkoutCommand: ({ number }) => `glab mr checkout ${number}`,
  // `accept` is glab's alias for `merge`.
  changeRequestCloseCommand: /\bglab\s+mr\s+(?:merge|accept|close)\b/u,
  // `new` is glab's alias for `create`.
  changeRequestCreateCommand: /\bglab\s+mr\s+(?:create|new)\b/u,
  // Bot users, unlike GitHub's, have real profile pages.
  authorProfileUrl: ({ login }, repositoryUrl) =>
    new URL(`/${encodeURIComponent(login)}`, repositoryUrl).toString(),
  referenceAutolinks: gitLabReferenceAutolinks,
  githubEmoji: true,
  referenceFormat: REFERENCE_FORMAT,
  reviewSummaryRequired: () => false,
  // Activity can lack the viewer’s approval note, so the header cannot infer whether to offer approval.
  omitsReviewVerdicts: true,
  checkoutCommandArgument: (input) => CHECKOUT_COMMAND.exec(input)?.[1]?.trim() ?? null,
  isChangeRequestReference: (url) => CHANGE_REQUEST_REFERENCE.test(url),
  checkoutChangeRequestHost: () => null,
  changeRequestHeadRef: (number) => `refs/merge-requests/${number}/head`,
  recognizeRemote: ({ host, hostname }) =>
    hostname === "altssh.gitlab.com"
      ? { kind: KIND, name: "GitLab", baseUrl: "https://gitlab.com" }
      : hostname === "gitlab.com" || hostname.split(".").includes("gitlab")
        ? {
            kind: KIND,
            name: hostname === "gitlab.com" ? "GitLab" : "GitLab Self-Hosted",
            baseUrl: `https://${host}`,
          }
        : null,
  repositoryKeyFromRemote,
  canonicalRepositoryKey,
  isChangeRequestInRepository: (saved, link) => {
    const identity = withCanonicalKey(saved);
    const host = projectChangeRequestHost(identity, KIND);
    const serverPath = serverPathOf(identity);
    if (serverPath === null) return isChangeRequestInProjectRepository(host, identity, link);
    const repository = link.repository.toLowerCase();
    const remoteName = identity.canonicalKey.slice(identity.canonicalKey.indexOf("/") + 1);
    if (!isChangeRequestOnProjectHost(host, identity, link)) return false;
    if (repository === `${serverPath}/${remoteName}`.toLowerCase()) return true;
    // A remote named `gitlab/team/app` below `/gitlab` is also the web address of `team/app`,
    // which is what a link means. Which of the two a bare name means cannot be told.
    const isWebNameOfAnother =
      repository.startsWith(`${serverPath}/`) &&
      repository.slice(serverPath.length + 1).includes("/");
    return repository === remoteName.toLowerCase() && !isWebNameOfAnother;
  },
  // Every web address on the project's server starts with the path it is mounted below.
  apiRepositoryOfLink: (saved, link) => {
    const serverPath = serverPathOf(withCanonicalKey(saved));
    if (serverPath === null || !link.repository.toLowerCase().startsWith(`${serverPath}/`)) {
      return link.repository;
    }
    const name = link.repository.slice(serverPath.length + 1);
    return name.includes("/") ? name : link.repository;
  },
  canReadChangeRequestOnHost: (saved, link) => {
    const identity = withCanonicalKey(saved);
    return isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link);
  },
  isRepositoryRelativePath: isGitLabProjectRelativePath,
  mediaUrl: gitLabMediaUrl,
});
