import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  parseGitRemoteHost,
  projectChangeRequestHost,
  defineSourceControl,
  type GitRemoteHost,
} from "@t3tools/source-control-core/shared/definition";

import { icon } from "./icon.ts";

const KIND = SourceControlProviderKind.make("aws-codecommit");
const HOST_PATTERN = /^git-codecommit(?:-fips)?\.([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com$/iu;
const REMOTE_PATH = /^\/v1\/repos\/([a-zA-Z0-9_.-]+)\/?$/u;
const CHANGE_REQUEST_PATH =
  /^\/codesuite\/codecommit\/repositories\/([a-zA-Z0-9_.-]+)\/pull-requests\/(\d+)(?:\/|$)/u;
const COMMIT_PATH =
  /^\/codesuite\/codecommit\/repositories\/([a-zA-Z0-9_.-]+)\/commit\/([0-9a-f]{7,64})(?:\/|$)/iu;
const REPOSITORY_PAGE_PATH = /^\/codesuite\/codecommit\/repositories\/([a-zA-Z0-9_.-]+)(?:\/|$)/u;

export const settings = makeProviderSettingsSchema(
  {
    profile: TrimmedString.check(Schema.isPattern(/^(?!-)[^\x00-\x1f]*$/u)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "AWS profile",
        description:
          "AWS CLI profile used for CodeCommit. Leave empty to use AWS_PROFILE or default.",
        providerSettingsForm: { placeholder: "default", clearWhenEmpty: "omit" },
      }),
    ),
    region: TrimmedString.check(Schema.isPattern(/^(?:[a-z]{2}(?:-[a-z]+)+-\d+)?$/u)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "AWS region",
        description:
          "Default region for new repositories. CodeCommit remotes provide the region automatically.",
        providerSettingsForm: { placeholder: "us-east-1", clearWhenEmpty: "omit" },
      }),
    ),
  },
  { order: ["profile", "region"] },
);
export type AwsCodeCommitSettings = typeof settings.Type;

function parseRemote(remote: GitRemoteHost) {
  const hostMatch = HOST_PATTERN.exec(remote.hostname);
  if (!hostMatch) return null;
  const url = remote.remoteUrl;
  const path = url.includes("://")
    ? (URL.parse(url)?.pathname ?? "")
    : url.slice(url.indexOf(":") + 1);
  const repository = REMOTE_PATH.exec(path.startsWith("/") ? path : `/${path}`)?.[1];
  if (!repository || repository === "." || repository === "..") return null;
  return { region: hostMatch[1]!.toLowerCase(), repository };
}

export function remoteTarget(url: string) {
  const remote = parseGitRemoteHost(url);
  return remote && parseRemote(remote);
}
export function regionOf(host: string) {
  return HOST_PATTERN.exec(host)?.[1]?.toLowerCase();
}
export function gitHost(region: string) {
  return `git-codecommit.${region}.amazonaws.com`;
}
export function repositoryName(path: string) {
  const name = path.replace(/^v1\/repos\//u, "");
  return name !== "." && name !== ".." && /^[\w.-]+$/u.test(name) ? name : null;
}
function keyOf(key: string) {
  const slash = key.indexOf("/");
  if (slash < 0) return null;
  const region = regionOf(key.slice(0, slash));
  const name = region && repositoryName(key.slice(slash + 1));
  return region && name ? gitHost(region) + "/v1/repos/" + name.toLowerCase() : null;
}

function linkTarget(host: string, path: string, remoteUrl?: string) {
  const region = regionOf(host);
  const name = repositoryName(path);
  if (!region || !name) return null;
  const remote = remoteUrl && remoteTarget(remoteUrl);
  return {
    region,
    name:
      remote && remote.region === region && remote.repository.toLowerCase() === name.toLowerCase()
        ? remote.repository
        : name,
  };
}
function consoleRegion(url: URL) {
  if (url.protocol !== "https:" || url.port) return null;
  const match = /^(?:([a-z]{2}(?:-[a-z]+)+-\d+)\.)?console\.aws\.amazon\.com$/u.exec(url.hostname);
  if (!match) return null;
  const region = url.searchParams.get("region")?.toLowerCase() ?? match[1];
  return region && (!match[1] || region === match[1]) && regionOf(gitHost(region)) ? region : null;
}
function parsePull(url: URL) {
  const region = consoleRegion(url);
  const match = CHANGE_REQUEST_PATH.exec(url.pathname);
  const number = Number(match?.[2]);
  const repository = match?.[1];
  if (
    !region ||
    !repository ||
    !repositoryName(repository) ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return null;
  return {
    host: gitHost(region),
    repository,
    number,
    repositoryUrl: consoleUrl(region, repository),
  };
}
export function consoleUrl(region: string, repository: string, route?: string): string {
  const suffix = route === undefined ? "" : `/${route}`;
  return `https://${region}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(repository)}${suffix}?region=${encodeURIComponent(region)}`;
}

export const definition = defineSourceControl({
  kind: KIND,
  label: "AWS CodeCommit",
  pickerLabel: "AWS CodeCommit",
  icon,
  searchKeywords: ["aws", "amazon", "codecommit"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "repository-name",
  publicHost: null,
  publishDescription: "AWS CodeCommit",
  publishHost: (signedInHost) => signedInHost,
  newRepositoryOwner: () => null,
  defaultCloneTransport: "https",
  repositorySelector: ({ displayName, name }) => {
    const value = displayName || name || "";
    return repositoryName(value);
  },
  changeRequestUrl: ({ host, repository, number, remoteUrl }) => {
    const target = linkTarget(host, repository, remoteUrl);
    return target && Number.isSafeInteger(number) && number > 0
      ? consoleUrl(target.region, target.name, `pull-requests/${number}/details`)
      : null;
  },
  commitUrl: ({ host, repository, sha, remoteUrl }) => {
    const target = linkTarget(host, repository, remoteUrl);
    return target ? consoleUrl(target.region, target.name, `commit/${sha}`) : null;
  },
  parseCommitUrl: (url) => {
    const region = consoleRegion(url);
    const match = COMMIT_PATH.exec(url.pathname);
    return region && match?.[1] && match[2]
      ? { host: gitHost(region), repository: match[1], sha: match[2].toLowerCase() }
      : null;
  },
  parseChangeRequestUrl: parsePull,
  repositoryUrlFromPage: (url) => {
    const region = consoleRegion(url);
    const name = REPOSITORY_PAGE_PATH.exec(url.pathname)?.[1];
    return region && name && repositoryName(name)
      ? `https://${gitHost(region)}/v1/repos/${name}`
      : null;
  },
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["close", "merge"] as const),
  checkoutCommand: () => null,
  changeRequestCloseCommand:
    /\baws(?:[ \t]+--(?:profile|region|output)(?:=|[ \t]+)\S+|[ \t]+--no-cli-pager)*[ \t]+codecommit[ \t]+(?:merge-pull-request-by-(?:fast-forward|squash|three-way)\b|update-pull-request-status\b(?=[^;&|\n]*--pull-request-status(?:=|\s+)["']?CLOSED\b))/u,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (value) => {
    const url = URL.parse(value);
    return !!url && !!parsePull(url);
  },
  isChangeRequestInRepository: (identity, link) =>
    keyOf(identity.canonicalKey ?? "") !== null &&
    keyOf(identity.canonicalKey ?? "") === keyOf(link.host + "/" + link.repository),
  canReadChangeRequestOnHost: () => false,
  checkoutChangeRequestHost: () => null,
  recognizeRemote: (remote) => {
    const parsed = parseRemote(remote);
    return parsed
      ? {
          kind: KIND,
          name: "AWS CodeCommit",
          baseUrl: `https://git-codecommit.${parsed.region}.amazonaws.com`,
        }
      : null;
  },
  changeRequestHost: (identity) => projectChangeRequestHost(identity, KIND),
  repositoryKeyFromRemote: (key) => (key.includes("/v1/repos/") ? keyOf(key) : null),
  canonicalRepositoryKey: keyOf,
  settings,
});
export { KIND };
