import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  parseIssuePath,
  projectChangeRequestHost,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";
import { icon } from "./icon.ts";

/** GitCafe has no self-hosted installs: production and staging are its only hosts. */
const GITCAFE_HOSTS = new Set(["git.cafe", "staging.git.cafe"]);

/** GitCafe serves pull requests at `/pull/<n>` and redirects the older `/pulls/<n>` there. */
const CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pulls?\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/([^/]+\/[^/]+)\/commit\/([0-9a-f]+)\/?$/iu;
const ISSUE_PATH = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u;
const RESERVED_TOP_LEVEL_PATH =
  /^\/(?:settings|api|docs|pricing|admin|new|orgs|users|auth|login|signup)\//iu;
// The repository's own page matches too, so a README heading's link loses its fragment.
const REPOSITORY_PAGE_PATH =
  /^\/([^/]+\/[^/]+)(?:\/?$|\/(?:tree|blob|pull)\/[^/]|\/(?:pulls|issues|commits|releases|branches|tags|ci|actions|stacks)(?:\/|$))/u;
const CHECKOUT_COMMAND = /^cafe\s+pr\s+checkout\s+(\S.*)$/iu;

function parseChangeRequestUrl(url: URL) {
  return GITCAFE_HOSTS.has(url.hostname.toLowerCase())
    ? parseChangeRequestPath(url, CHANGE_REQUEST_PATH)
    : null;
}

const KIND = SourceControlProviderKind.make("gitcafe");

export function decodeGitCafePath(path: string): string | null {
  try {
    const segments = path.split("/").map(decodeURIComponent);
    return segments.some((segment) => /[\s/]/u.test(segment)) ? null : segments.join("/");
  } catch {
    return null;
  }
}

export const settings = makeProviderSettingsSchema({
  token: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Token",
      description:
        "A git.cafe token, used before CAFE_TOKEN and the cafe login, so GitCafe works without the CLI signed in.",
      providerSettingsForm: { control: "password" },
    }),
  ),
});
export type GitCafeSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "GitCafe",
  pickerLabel: "GitCafe",
  icon,
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  // Escaped and plain spellings of one remote must select, and list, the same repository.
  repositorySelector: ({ displayName, owner, name }) => {
    const path = displayName || (owner && name ? `${owner}/${name}` : "");
    return decodeGitCafePath(path)?.replace(/\.git$/u, "") || null;
  },
  publicHost: "git.cafe",
  publishDescription: "git.cafe",
  publishHost: () => "git.cafe",
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ host, repository, number, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `pulls/${number}`)
      : `https://${host}/${repository}/pulls/${number}`,
  // `/pull/` and `/pulls/` are GitHub's and Forgejo's shapes too, so only GitCafe's own hosts
  // claim them.
  parseChangeRequestUrl,
  parseIssueUrl: (url) => {
    const link = GITCAFE_HOSTS.has(url.hostname.toLowerCase())
      ? parseIssuePath(url, ISSUE_PATH)
      : null;
    const scope = link && decodeGitCafePath(link.scope)?.toLowerCase();
    return link && scope ? { ...link, scope } : null;
  },
  commitUrl: (input) => buildCommitUrl(input, "commit"),
  parseCommitUrl: (url) =>
    GITCAFE_HOSTS.has(url.hostname.toLowerCase()) ? parseCommitPath(url, COMMIT_PATH) : null,
  repositoryUrlFromPage: (url) => {
    if (!GITCAFE_HOSTS.has(url.hostname.toLowerCase())) return null;
    if (RESERVED_TOP_LEVEL_PATH.test(url.pathname)) return null;
    // Prompt links also use this fallback, so only a full-SHA commit page names a repository.
    if (parseCommitPath(url, COMMIT_PATH)) return repositoryUrlFromPagePath(url, COMMIT_PATH);
    return repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH);
  },
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set([
    "ready",
    "draft",
    "close",
    "reopen",
    "merge",
    "update-branch",
  ] as const),
  checkoutCommand: ({ number }) => `cafe pr checkout ${number}`,
  changeRequestCloseCommand: /\bcafe\s+(?:pr|stack)\s+(?:merge|close)\b/u,
  // `review-view` only shows a review.
  changeRequestEditCommand:
    /\bcafe\s+(?:pr\s+(?:edit|draft|undraft|review|review-dismiss|comment|comment-edit|comment-delete|resolve|unresolve|lock|unlock)|stack\s+(?:draft|undraft))(?![\w-])/u,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: (input) => CHECKOUT_COMMAND.exec(input)?.[1]?.trim() ?? null,
  isChangeRequestReference: (url) => parsePullRequestUrl(url) !== null,
  checkoutChangeRequestHost: () => null,
  recognizeRemote: ({ hostname }) =>
    GITCAFE_HOSTS.has(hostname)
      ? { kind: KIND, name: "GitCafe", baseUrl: `https://${hostname}` }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
  // A private repository's attachments answer 404 to a request without the viewer's token.
  mediaUrl: ({ protocol, host, pathname }) => {
    const id = /^\/api\/attachments\/([\w-]+)$/u.exec(pathname)?.[1];
    return id && protocol === "https:" && GITCAFE_HOSTS.has(host)
      ? { fetchUrl: `https://${host}${pathname}`, fileName: id }
      : null;
  },
  settings,
});

export function parsePullRequestUrl(value: string) {
  try {
    return parseChangeRequestUrl(new URL(value));
  } catch {
    return null;
  }
}

export function canonicalizePullRequestUrl(value: string): string {
  const link = parsePullRequestUrl(value);
  return link === null ? value : definition.changeRequestUrl(link);
}
