import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  type ParsedChangeRequestUrl,
  projectChangeRequestHost,
} from "@t3tools/source-control-core/shared/definition";
import { icon } from "./icon.ts";

/** Origin's git host; its browser pages live under `cursor.com/codebase` instead. */
export const CURSOR_ORIGIN_GIT_HOST = "origin.cursor.com";
export const CURSOR_ORIGIN_WEB_BASE_URL = "https://cursor.com/codebase";

const CHECKOUT_COMMAND = /^origin\s+pr\s+checkout\s+(.+)$/i;
/**
 * What follows the root of Origin's pages. The CLI prints `/origin`, which redirects to
 * `/codebase`. `pulls/inbox` is the viewer's review inbox, not a repository.
 */
const PAGE_PATH = /^\/(?:codebase|origin)\/(?!pulls\/inbox(?:\/|$))(.+)$/u;
const CHANGE_REQUEST_PAGE = /^([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u;
const REPOSITORY_PAGE = /^([^/]+\/[^/]+?)(?:\/(?:tree|blob|commits?|pulls?)(?:\/|$)|\/?$)/u;

const KIND = SourceControlProviderKind.make("cursor-origin");

function matchOriginPage(url: URL, page: RegExp) {
  if (!/^https?:$/u.test(url.protocol) || !/^(?:www\.)?cursor\.com$/u.test(url.hostname))
    return null;
  const path = PAGE_PATH.exec(url.pathname)?.[1];
  return path === undefined ? null : page.exec(path);
}

/** `owner/repo` as a repository's cursor.com page spells it. */
export const repositoryPathFromPage = (url: URL) =>
  matchOriginPage(url, REPOSITORY_PAGE)?.[1] ?? null;

/** A cursor.com page names a repository on Origin's git host, which is what projects key under. */
export function parseChangeRequestUrl(url: URL): ParsedChangeRequestUrl | null {
  const match = matchOriginPage(url, CHANGE_REQUEST_PAGE);
  const repository = match?.[1];
  const number = Number(match?.[2]);
  return repository && Number.isSafeInteger(number) && number > 0
    ? {
        host: CURSOR_ORIGIN_GIT_HOST,
        repository: repository.toLowerCase(),
        number,
        repositoryUrl: `${CURSOR_ORIGIN_WEB_BASE_URL}/${repository}`,
      }
    : null;
}

export const definition = defineSourceControl({
  kind: KIND,
  label: "Cursor Origin",
  pickerLabel: "Cursor Origin",
  icon,
  searchKeywords: ["cursor", "origin"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  publicHost: CURSOR_ORIGIN_GIT_HOST,
  publishDescription: CURSOR_ORIGIN_GIT_HOST,
  publishHost: () => CURSOR_ORIGIN_GIT_HOST,
  newRepositoryOwner: (account) => ({ owner: account }),
  defaultCloneTransport: "https",
  changeRequestUrl: ({ repository, number }) =>
    `${CURSOR_ORIGIN_WEB_BASE_URL}/${repository}/pull/${number}`,
  parseChangeRequestUrl,
  repositoryUrlFromPage: (url) => {
    const repository = repositoryPathFromPage(url);
    if (!repository || repository.split("/").some((segment) => /^\.+$/u.test(segment))) {
      return null;
    }
    return `https://${CURSOR_ORIGIN_GIT_HOST}/${repository}`;
  },
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["merge", "ready", "draft", "close", "reopen"] as const),
  checkoutCommand: ({ number }) => `origin pr checkout ${number}`,
  changeRequestCloseCommand: /\borigin\s+pr\s+(?:merge|close)\b/u,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: (input) => CHECKOUT_COMMAND.exec(input)?.[1]?.trim() ?? null,
  isChangeRequestReference: (url) => {
    try {
      return parseChangeRequestUrl(new URL(url)) !== null;
    } catch {
      return false;
    }
  },
  checkoutChangeRequestHost: (identity) => projectChangeRequestHost(identity, KIND),
  recognizeRemote: ({ hostname }) =>
    hostname === CURSOR_ORIGIN_GIT_HOST
      ? { kind: KIND, name: "Cursor Origin", baseUrl: CURSOR_ORIGIN_WEB_BASE_URL }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
});
