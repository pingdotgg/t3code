import {
  makeProviderSettingsSchema,
  SettingsSecretValue,
  SourceControlProviderKind,
  TrimmedString,
} from "@t3tools/contracts";
import { canonicalRepositoryPath, parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  isChangeRequestAuthorityOfProject,
  parseChangeRequestPath,
  parseIssuePath,
  parseCommitPath,
  remoteWebOrigin,
} from "@t3tools/source-control-core/shared/definition";
import { icon } from "./icon.ts";

// Azure DevOps Server runs on any hostname; its `_git` route identifies it.
const CHANGE_REQUEST_PATH = /^\/((?:[^/]+\/)*_git\/[^/]+)\/pullrequest\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/((?:[^/]+\/)*_git\/[^/]+)\/commit\/([0-9a-f]+)\/?$/iu;
// Work items belong to the project: /{organization}/{project}/_workitems/edit/{id}.
const WORK_ITEM_PATH = /^\/([^/]+\/[^/]+)\/_workitems\/edit\/(\d+)(?:\/|$)/u;
// A legacy organization is its hostname: https://{organization}.visualstudio.com/{project}/...
const LEGACY_WORK_ITEM_PATH = /^\/([^/]+)\/_workitems\/edit\/(\d+)(?:\/|$)/u;
const CHECKOUT_COMMAND = /^az\s+repos\s+pr\s+checkout\s+(.+)$/i;
const SERVER_REPOSITORY_PATH = /(?:^|\/)_git\/[^/]+$/u;
// A server that takes SSH on `ssh.{host}` or `ssh-{host}` names its repositories on `{host}`,
// as Azure does with `ssh.dev.azure.com`.
const SERVER_SSH_REPOSITORY_KEY = /^ssh[.-]([^/]+\/(?:[^/]+\/)*_git\/[^/]+)$/u;

function isSshRemoteUrl(remoteUrl: string | undefined): boolean {
  if (remoteUrl === undefined) return false;
  const trimmed = remoteUrl.trim();
  return /^ssh:\/\//i.test(trimmed) || !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
}

function isServerRemote(remoteUrl: string): boolean {
  const parsed = parseGitRemoteRepository(remoteUrl, { keepGitSuffix: true });
  return parsed !== null && SERVER_REPOSITORY_PATH.test(parsed.path);
}

// `ssh.dev.azure.com` is the default SSH clone host (git@ssh.dev.azure.com:v3/org/project/repo),
// so any `*.dev.azure.com` subdomain is Azure. Legacy hosts stay under `.visualstudio.com`,
// including `vs-ssh.visualstudio.com`.
function isAzureHostname(hostname: string): boolean {
  return (
    hostname === "dev.azure.com" ||
    hostname.endsWith(".dev.azure.com") ||
    hostname.endsWith(".visualstudio.com")
  );
}

/**
 * Azure alone addresses one repository under two names that share no part: `ssh.dev.azure.com` and
 * `v3/{org}/{project}/{repo}` over SSH, against `dev.azure.com` and `{org}/{project}/_git/{repo}`
 * everywhere a person sees it. A project cloned over SSH would otherwise be a different repository
 * to every comparison made against a pull request URL, which arrives in the web spelling.
 */
function repositoryKeyFromRemote(key: string, remoteUrl?: string): string | null {
  const match =
    /^(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)\/v3\/([^/]+)\/([^/]+)\/([^/]+)$/u.exec(key);
  if (match === null) {
    // Cloud Azure takes a name as written, so its keys keep the `.git` other hosts drop.
    if (isAzureHostname(key.split("/", 1)[0]!)) return key;
    if (!isSshRemoteUrl(remoteUrl)) return null;
    // Match `normalizeGitRemoteUrl`'s `.git` stripping so SSH aliases agree with stored HTTPS keys.
    const normalized = SERVER_SSH_REPOSITORY_KEY.exec(key)?.[1];
    return normalized === undefined ? null : normalized.replace(/\.git$/iu, "");
  }
  const [, host, organization, project, repository] = match;
  return host === "ssh.dev.azure.com"
    ? `dev.azure.com/${organization}/${project}/_git/${repository}`
    : `${organization}.visualstudio.com/${project}/_git/${repository}`;
}

/** Every spelling of an Azure DevOps Services repository, on `dev.azure.com`. */
function canonicalRepositoryKey(key: string): string | null {
  const canonical = key
    .replace(
      /^(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)\/v3\/([^/]+)\/([^/]+)\/([^/]+)$/u,
      "dev.azure.com/$1/$2/_git/$3",
    )
    .replace(
      /^([^./]+)\.visualstudio\.com\/(?:defaultcollection\/)?((?:[^/]+\/)?_git\/[^/]+)$/u,
      "dev.azure.com/$1/$2",
    )
    // Shorthand URLs omit a project named like its repository; DefaultCollection is reserved.
    .replace(/^(dev\.azure\.com\/[^/]+)\/(?:defaultcollection\/)?_git\/([^/]+)$/u, "$1/$2/_git/$2");
  return canonical.startsWith("dev.azure.com/") ? canonical : null;
}

function decodeUrlPathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function checkoutCommandId(args: string): string | null {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    if (part === "--id" || part === "-i") return parts[index + 1] ?? null;
    if (part.startsWith("--id=")) return part.slice("--id=".length) || null;
  }
  return parts.find((part) => !part.startsWith("-")) ?? null;
}

const KIND = SourceControlProviderKind.make("azure-devops");

const text = (fallback: string, annotations: Schema.Annotations.Key<string>) =>
  TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed(fallback)),
    Schema.annotateKey(annotations),
  );

/** A server reached over REST with an access token, where `az` cannot sign in. */
export const settings = makeProviderSettingsSchema(
  {
    url: text("", {
      title: "Server URL",
      description:
        "Web address of an Azure DevOps Server. Its repositories are read with the access token instead of `az`.",
      providerSettingsForm: { placeholder: "https://ado.example.com/tfs" },
    }),
    apiUrl: text("", {
      title: "API URL",
      description: "Only when the server takes access tokens on another address.",
      providerSettingsForm: { placeholder: "https://pat-ado.example.com/tfs" },
    }),
    accessToken: SettingsSecretValue.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Access token",
        description: "A personal access token that can read and write code and pull requests.",
        providerSettingsForm: { control: "password" },
      }),
    ),
    apiVersion: text("7.1", {
      title: "API version",
      description: "Azure DevOps Server 2020 takes 6.0.",
      providerSettingsForm: { placeholder: "7.1" },
    }),
  },
  { order: ["url", "apiUrl", "accessToken", "apiVersion"] },
);
export type AzureDevOpsSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "Azure DevOps",
  pickerLabel: "Azure DevOps",
  icon,
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "project/repository",
  // `az repos` reads need the checkout's organization and project, so a bare hostname names no
  // repository this client can act on.
  publicHost: null,
  publishDescription: "dev.azure.com",
  publishHost: () => "dev.azure.com",
  newRepositoryOwner: () => null,
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) => {
    if (webUrl) return changeRequestUrlBelow(webUrl, `pullrequest/${number}`);
    const key = `${host}/${repository}`.toLowerCase();
    const [canonicalHost = host, ...path] = (canonicalRepositoryKey(key) ?? key).split("/");
    return `${remoteWebOrigin(canonicalHost, remoteUrl)}/${path.join("/")}/pullrequest/${number}`;
  },
  commitUrl: (input) => {
    const key = `${input.host}/${input.repository}`.toLowerCase();
    const [host = input.host, ...path] = (canonicalRepositoryKey(key) ?? key).split("/");
    return buildCommitUrl({ ...input, host, repository: path.join("/") }, "commit");
  },
  parseCommitUrl: (url) => parseCommitPath(url, COMMIT_PATH),
  // Servers on different ports are different servers, so a port stays in the link.
  parseChangeRequestUrl: (url) => {
    const link = parseChangeRequestPath(url, CHANGE_REQUEST_PATH);
    return link === null || url.port === "" ? link : { ...link, authority: url.host.toLowerCase() };
  },
  // A project named with spaces arrives percent-encoded; the binding it is matched against is not.
  parseIssueUrl: (url) => {
    const legacy = url.hostname.toLowerCase().endsWith(".visualstudio.com");
    const link =
      parseIssuePath(url, WORK_ITEM_PATH) ??
      (legacy ? parseIssuePath(url, LEGACY_WORK_ITEM_PATH) : null);
    if (link === null) return null;
    const scope = link.scope.split("/").map(decodeUrlPathSegment).join("/").toLowerCase();
    if (!legacy) return { ...link, scope };
    // On legacy hosts the default collection is optional in a work item URL.
    const scopeAlias =
      /^defaultcollection\/([^/]+)$/u.exec(scope)?.[1] ??
      (scope.includes("/") ? undefined : `defaultcollection/${scope}`);
    return { ...link, scope, ...(scopeAlias === undefined ? {} : { scopeAlias }) };
  },
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set([
    "merge",
    "ready",
    "draft",
    "close",
    "reopen",
    "enable-auto-merge",
    "disable-auto-merge",
  ] as const),
  checkoutCommand: ({ number }) => `az repos pr checkout --id ${number}`,
  // Completing or abandoning is a status change, the same `update` this package runs.
  changeRequestCloseCommand:
    /\baz\s+repos\s+pr\s+update\b[^;&|]*--status[\s=]+["']?(?:completed|abandoned)\b/u,
  authorProfileUrl: () => null,
  hardLineBreaks: true,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: (input) => {
    const args = CHECKOUT_COMMAND.exec(input)?.[1];
    return args ? checkoutCommandId(args) : null;
  },
  // A project or repository named with spaces is pasted as written; its URL encodes them.
  isChangeRequestReference: (url) => {
    try {
      return parseChangeRequestPath(new URL(url), CHANGE_REQUEST_PATH) !== null;
    } catch {
      return false;
    }
  },
  checkoutChangeRequestHost: () => null,
  recognizeRemote: ({ remoteUrl, host, hostname }) =>
    isAzureHostname(hostname)
      ? { kind: KIND, name: "Azure DevOps", baseUrl: `https://${host}` }
      : isServerRemote(remoteUrl)
        ? { kind: KIND, name: "Azure DevOps Server", baseUrl: `https://${host}` }
        : null,
  /**
   * `az repos pr list --repository` takes a name; organisation and project come from checkout.
   * Decode the remote URL's name segment: `az` treats escapes literally and returns 404.
   */
  repositorySelector: (identity) => {
    const segments = (identity.displayName ?? "").split("/").filter((part) => part !== "_git");
    const name = identity.name || segments.at(-1);
    return name ? decodeUrlPathSegment(name) : null;
  },
  // Work items belong to the project: `organization/project` out of the remote's
  // `organization/project/_git/repository`. A shorter path depends on the host: `acme/_git/web`
  // is a project named after its repository on dev.azure.com and a bare project on a legacy host.
  issueScope: (identity) => {
    const segments = (identity.displayName ?? "")
      .split("/")
      .filter((part) => part !== "")
      .map(decodeUrlPathSegment);
    const at = segments.indexOf("_git");
    if (at === 2) return segments.slice(0, at).join("/");
    const repository = segments[at + 1];
    if ((at !== 0 && at !== 1) || repository === undefined) return null;
    const host = identity.canonicalKey?.split("/", 1)[0]?.toLowerCase() ?? "";
    const legacy = host.endsWith(".visualstudio.com");
    const [first = ""] = segments;
    if (at === 0) return legacy ? repository : null;
    if (host === "dev.azure.com") return `${first}/${repository}`;
    if (!legacy) return null;
    // Work item URLs on a legacy host leave the collection out.
    return first.toLowerCase() === "defaultcollection" ? repository : first;
  },
  repositoryKeyFromRemote,
  canonicalRepositoryKey,
  isChangeRequestInRepository: (identity, link) => {
    if (!isChangeRequestAuthorityOfProject(identity, link)) return false;
    const projectKey = canonicalRepositoryPath(identity.canonicalKey);
    const linkKey = canonicalRepositoryPath(`${link.host}/${link.repository}`);
    return (
      (canonicalRepositoryKey(projectKey) ?? projectKey) ===
      (canonicalRepositoryKey(linkKey) ?? linkKey)
    );
  },
  canReadChangeRequestOnHost: () => false,
  settings,
});
