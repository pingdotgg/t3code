import { TrimmedString } from "@t3tools/contracts/baseSchemas";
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
  repositoryUrlFromPagePath,
  projectChangeRequestHost,
} from "@t3tools/source-control-core/shared/definition";
import { parseUrl } from "@t3tools/shared/url";
import { icon } from "./icon.ts";

const safeShellArgument = /^[A-Za-z0-9._/@+=,-]+$/;
const repositoryName = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const CHANGE_REQUEST_PATH = /^\/([^/]+\/[^/]+)\/pull-requests\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/([^/]+\/[^/]+)\/(?:commits|pull-requests\/\d+\/commits)\/([0-9a-f]+)\/?$/iu;
const REPOSITORY_PAGE_PATH = /^\/([^/]+\/[^/]+)\/(?:src|pull-requests|commits)\/[^/]/u;
// Cloud has no context path, so a repository is two segments; a workspace lists its own pull requests.
const CLOUD_PAGE_PATH =
  /^\/(?![^/]+\/workspace\/pull-requests\/?$)([^/]+\/[^/]+)\/(?:(?:src|raw|get|annotate|history-node|diff|pull-requests|commits|branch|branches|pipelines|deployments|jira|admin)(?:\/|$)|(?:addon\/pipelines\/home|downloads)\/?$)/u;
// The repository's own page, which a README heading's link opens with a fragment.
const CLOUD_REPOSITORY_HOME_PATH =
  /^\/(?!(?:account|dashboard|product|repo|site|socialauth)\/)([^/]+\/[^/]+)\/?$/u;

const KIND = SourceControlProviderKind.make("bitbucket");

// Bitbucket Cloud clones over SSH from these hosts but names every repository on `bitbucket.org`.
const CLOUD_SSH_HOST_KEY = /^(?:alt)?ssh\.bitbucket\.org\/([^/]+\/[^/]+)$/u;

function canonicalRepositoryKey(key: string): string | null {
  const repository = CLOUD_SSH_HOST_KEY.exec(key)?.[1];
  return repository === undefined ? null : `bitbucket.org/${repository}`;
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

function isBitbucketHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "bitbucket.org" ||
    host.endsWith(".bitbucket.org") ||
    host.split(".").includes("bitbucket")
  );
}

const apiTokenScopes = [
  "read:user:bitbucket",
  "read:workspace:bitbucket",
  "read:repository:bitbucket",
  "write:repository:bitbucket",
  "admin:repository:bitbucket",
  "read:pullrequest:bitbucket",
  "write:pullrequest:bitbucket",
  "read:pipeline:bitbucket",
  "write:pipeline:bitbucket",
];

const apiTokenCreationUrl = `https://id.atlassian.com/manage-profile/security/api-tokens?${new URLSearchParams(
  {
    autofillToken: "",
    appId: "bitbucket",
    selectedScopes: JSON.stringify(apiTokenScopes),
    expiryDays: "30",
  },
)}`;

const text = (annotations: Schema.Annotations.Key<string>) =>
  TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey(annotations),
  );

const secret = (annotations: Schema.Annotations.Key<SettingsSecretValue>) =>
  SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      ...annotations,
      providerSettingsForm: { ...annotations.providerSettingsForm, control: "password" },
    }),
  );

export const settings = makeProviderSettingsSchema(
  {
    accessToken: secret({
      title: "Access token",
      description:
        "Scoped to one repository, project, or workspace. Create it in that item's Bitbucket settings.",
    }),
    email: text({
      title: "Atlassian account email",
      description: "With an API token instead of an access token.",
      providerSettingsForm: { placeholder: "you@example.com" },
    }),
    apiToken: secret({
      title: "API token",
      description: "Reaches every repository your Atlassian account can.",
      providerSettingsForm: {
        descriptionLink: { label: "Create an API token", href: apiTokenCreationUrl },
      },
    }),
  },
  { order: ["accessToken", "email", "apiToken"] },
);
export type BitbucketSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "Bitbucket",
  pickerLabel: "Bitbucket Cloud",
  edition: "Cloud",
  icon,
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "workspace/repository",
  publicHost: "bitbucket.org",
  readsPublicHostWithoutCheckout: true,
  publishDescription: "bitbucket.org",
  publishHost: () => "bitbucket.org",
  // The signed-in account does not identify a workspace.
  newRepositoryOwner: () => null,
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ host, repository, number, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `pull-requests/${number}`)
      : `https://${host}/${repository}/pull-requests/${number}`,
  parseChangeRequestUrl: (url) =>
    isBitbucketHost(url.hostname) ? parseChangeRequestPath(url, CHANGE_REQUEST_PATH) : null,
  commitUrl: (input) => buildCommitUrl(input, "commits"),
  parseCommitUrl: (url) =>
    isBitbucketHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null,
  repositoryUrlFromPage: (url) => {
    if (url.hostname === "bitbucket.org") {
      return (
        repositoryUrlFromPagePath(url, CLOUD_PAGE_PATH) ??
        repositoryUrlFromPagePath(url, CLOUD_REPOSITORY_HOME_PATH)
      );
    }
    return isBitbucketHost(url.hostname)
      ? repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH)
      : null;
  },
  changeRequestUrlFromReferenceAutolink: () => null,
  // No endpoint reopens a declined pull request, and nothing documented moves one in or out of
  // draft, so neither is offered rather than failing when pressed.
  changeRequestActions: new Set(["merge", "close"] as const),
  // Bitbucket has no checkout CLI.
  checkoutCommand: ({ number, headBranch, headRepositoryNameWithOwner }) =>
    headRepositoryNameWithOwner &&
    repositoryName.test(headRepositoryNameWithOwner) &&
    safeShellArgument.test(headBranch)
      ? `git clone --single-branch --branch ${headBranch} https://bitbucket.org/${headRepositoryNameWithOwner}.git t3code-pr-${number}`
      : null,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (reference) => {
    const url = parseUrl(reference);
    return (
      url !== null &&
      isBitbucketHost(url.hostname) &&
      parseChangeRequestPath(url, CHANGE_REQUEST_PATH) !== null
    );
  },
  checkoutChangeRequestHost: () => null,
  // Cloud also clones from `ssh.bitbucket.org` and `altssh.bitbucket.org`.
  recognizeRemote: ({ host, hostname }) =>
    hostname === "bitbucket.org" || hostname.endsWith(".bitbucket.org")
      ? { kind: KIND, name: "Bitbucket", baseUrl: "https://bitbucket.org" }
      : hostname.split(".").includes("bitbucket")
        ? { kind: KIND, name: "Bitbucket Self-Hosted", baseUrl: `https://${host}` }
        : null,
  repositoryKeyFromRemote,
  canonicalRepositoryKey,
  isChangeRequestInRepository: (saved, link) => {
    const identity = withCanonicalKey(saved);
    return isChangeRequestInProjectRepository(
      projectChangeRequestHost(identity, KIND),
      identity,
      link,
    );
  },
  canReadChangeRequestOnHost: (saved, link) => {
    const identity = withCanonicalKey(saved);
    return isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link);
  },
  settings,
});
