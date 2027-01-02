import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  hostCredentialSettingsFields,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  parseIssuePath,
  projectChangeRequestHost,
  repositoryUrlFromPagePath,
  type SourceControlMediaUrl,
} from "@t3tools/source-control-core/shared/definition";

import { icon } from "./icon.ts";

export const TANSTACK_SOURCE_HOST = "source.tanstack.com";

/** Web pages name the owner with a leading `@`, as `/@TanStack/router`; clone URLs may omit it. */
const CHANGE_REQUEST_PATH = /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u;
const ISSUE_PATH = /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/commit\/([0-9a-f]+)\/?$/iu;
const RESERVED_TOP_LEVEL_PATH =
  /^\/(?:settings|api|docs|pricing|explore|login|signup|admin|new|notifications|marketplace|skills|orgs|users|auth)\//iu;
// The repository's own page matches too, so a README heading's link loses its fragment.
const REPOSITORY_PAGE_PATH =
  /^\/(@?[^/@%]+\/[^/]+)(?:\/?$|\/(?:blob|commit|raw|blame)\/[^/]|\/(?:tree|pulls?|issues|commits|releases|branches|tags|ci|actions|compare)(?:\/|$))/u;
/** `https://<host>/<owner>/<repo>/assets/<path>`; the web also spells the owner `@owner`. */
const ASSET_PATH = /^\/(?:@|%40)?([\w.-]+)\/([\w.-]+)\/assets\/([^?#]*[^/])$/u;
const PINNED_VERSION = /^\d+$/u;
const CHECKOUT_COMMAND = /^src\s+pr\s+checkout\s+(.+)$/iu;

const KIND = SourceControlProviderKind.make("tanstack-source");

const isTanStackSourceHost = (hostname: string) => hostname.toLowerCase() === TANSTACK_SOURCE_HOST;

/**
 * A private pull request's branch lives in the companion `<owner>/<name>.private`, but the pull
 * request itself, its number and its page belong to `<owner>/<name>`; the companion has none.
 */
export const pullRequestRepository = (repository: string) => repository.replace(/\.private$/iu, "");

function parseChangeRequestUrl(url: URL) {
  const link = isTanStackSourceHost(url.hostname)
    ? parseChangeRequestPath(url, CHANGE_REQUEST_PATH)
    : null;
  return link === null
    ? null
    : {
        ...link,
        repository: pullRequestRepository(link.repository),
        repositoryUrl: `${url.origin}/@${pullRequestRepository(CHANGE_REQUEST_PATH.exec(url.pathname)![1]!)}`,
      };
}

/**
 * `owner/name` as the API names it. The web spells it `@owner/name`, and a client without this
 * definition percent-encodes that as `%40owner/name`.
 */
export const withoutOwnerMark = (repository: string) => repository.replace(/^(?:@|%40)/iu, "");

/**
 * Links stored with the web's spelling, or naming the private companion, compare equal to the
 * project's own key.
 */
function canonicalRepositoryKey(key: string): string | null {
  const slash = key.indexOf("/");
  return slash > 0 && isTanStackSourceHost(key.slice(0, slash))
    ? `${TANSTACK_SOURCE_HOST}/${pullRequestRepository(withoutOwnerMark(key.slice(slash + 1)))}`
    : null;
}

function sameRepository(left: string, right: string): boolean {
  const key = (value: string) => {
    const path = canonicalRepositoryPath(value);
    return canonicalRepositoryKey(path) ?? path;
  };
  return key(left) === key(right);
}

/** Keys drop the owner's `@`, so a project's repository is `owner/name` as the API names it. */
function repositoryKeyFromRemote(key: string): string | null {
  // Remote parsing spells the `@` percent-encoded.
  const match = /^source\.tanstack\.com\/(?:@|%40)([^/@%]+\/[^/]+)$/u.exec(key);
  return match?.[1] === undefined
    ? null
    : `${TANSTACK_SOURCE_HOST}/${match[1].replace(/\.git$/u, "")}`;
}

/**
 * Assets of a private repository answer 404 to a request without the reader's token, so every
 * asset goes through the server, which also loads public ones without a sign-in.
 */
function tanStackSourceMediaUrl(url: URL): SourceControlMediaUrl | null {
  if (url.protocol !== "https:" || url.port !== "" || !isTanStackSourceHost(url.hostname)) {
    return null;
  }
  const match = ASSET_PATH.exec(url.pathname);
  const [, owner, name, path] = match ?? [];
  if (owner === undefined || name === undefined || path === undefined) return null;
  if ([owner, name].some((segment) => segment === "." || segment === "..")) return null;
  const version = url.searchParams.get("v");
  const pinned = version !== null && PINNED_VERSION.test(version);
  const fetchUrl = `https://${TANSTACK_SOURCE_HOST}/${owner}/${name}/assets/${path}${pinned ? `?v=${version}` : ""}`;
  let fileName: string;
  try {
    fileName = decodeURIComponent(path.split("/").pop() ?? "");
  } catch {
    fileName = path.split("/").pop() ?? "";
  }
  fileName = fileName.replace(/[\p{Cc}\\/]/gu, "");
  // Not `immutable`, even when pinned: a private asset must not outlive the reader's access in
  // a persistent client cache.
  return { fetchUrl, fileName: fileName.length > 0 ? fileName : "source-asset" };
}

export const settings = makeProviderSettingsSchema(hostCredentialSettingsFields);
export type TanStackSourceSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "TanStack Source",
  pickerLabel: "TanStack Source",
  icon,
  searchKeywords: ["tanstack", "src"],
  credentials: {
    cliName: "src",
    cliLabel: "TanStack Source CLI",
    loginCommand: "src auth login --web",
    tokenEnvVar: "SRC_TOKEN",
    tokenAccess: "read and write access to repositories, issues and pull requests",
    newTokenUrl: (host) => `https://${host}/settings/tokens`,
  },
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  publicHost: TANSTACK_SOURCE_HOST,
  publishDescription: TANSTACK_SOURCE_HOST,
  publishHost: () => TANSTACK_SOURCE_HOST,
  newRepositoryOwner: (account) => ({ owner: account }),
  defaultCloneTransport: "https",
  changeRequestUrl: ({ host, repository, number, webUrl }) =>
    !Number.isSafeInteger(number) || number < 1
      ? null
      : webUrl
        ? changeRequestUrlBelow(
            pullRequestRepository(webUrl.replace(/\/+$/u, "")),
            `pull/${number}`,
          )
        : `https://${host}/@${pullRequestRepository(withoutOwnerMark(repository))}/pull/${number}`,
  parseChangeRequestUrl,
  commitUrl: (input) =>
    buildCommitUrl(
      input.webUrl
        ? input
        : { ...input, webUrl: `https://${input.host}/@${withoutOwnerMark(input.repository)}` },
      "commit",
    ),
  parseIssueUrl: (url) =>
    isTanStackSourceHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null,
  parseCommitUrl: (url) =>
    isTanStackSourceHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null,
  repositoryUrlFromPage: (url) => {
    if (!isTanStackSourceHost(url.hostname)) return null;
    const page = new URL(url);
    page.pathname = page.pathname.replace(/^\/%40/iu, "/@");
    if (RESERVED_TOP_LEVEL_PATH.test(page.pathname)) return null;
    return repositoryUrlFromPagePath(page, REPOSITORY_PAGE_PATH);
  },
  changeRequestUrlFromReferenceAutolink: () => null,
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
  ] as const),
  checkoutCommand: ({ number }) => `src pr checkout ${number}`,
  changeRequestCloseCommand: /\bsrc\s+pr\s+(?:merge|close)\b/u,
  changeRequestCreateCommand: /\bsrc\s+pr\s+(?:create|new)\b/u,
  changeRequestEditCommand:
    /\bsrc\s+pr\s+(?:edit|comment|review|ready|reopen|lock|unlock|update-branch)(?![\w-])/u,
  authorProfileUrl: ({ login }) =>
    login.endsWith("[bot]")
      ? null
      : `https://${TANSTACK_SOURCE_HOST}/@${encodeURIComponent(login)}`,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: (input) => CHECKOUT_COMMAND.exec(input)?.[1]?.trim() ?? null,
  isChangeRequestReference: (url) => parsePullRequestUrl(url) !== null,
  checkoutChangeRequestHost: () => null,
  changeRequestHeadRef: (number) => `refs/pull/${number}/head`,
  repositoryKeyFromRemote,
  canonicalRepositoryKey,
  mediaUrl: tanStackSourceMediaUrl,
  recognizeRemote: ({ hostname }) =>
    isTanStackSourceHost(hostname)
      ? { kind: KIND, name: "TanStack Source", baseUrl: `https://${TANSTACK_SOURCE_HOST}` }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link) &&
    sameRepository(identity.canonicalKey, `${link.host}/${link.repository}`),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
  settings,
});

export function parsePullRequestUrl(value: string) {
  try {
    return parseChangeRequestUrl(new URL(value));
  } catch {
    return null;
  }
}
