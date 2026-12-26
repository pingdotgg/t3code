import * as Jira from "@t3tools/issue-tracker-jira/shared/issueUrl";
import * as Linear from "@t3tools/issue-tracker-linear/shared/issueUrl";
import * as AzureDevOps from "@t3tools/source-control-azure-devops/shared/definition";
import * as Bitbucket from "@t3tools/source-control-bitbucket/shared/definition";
import * as BitbucketDataCenter from "@t3tools/source-control-bitbucket-data-center/shared/definition";
import { makeSourceControlDefinitionRegistry } from "@t3tools/source-control-core/shared/definition";
import * as CursorOrigin from "@t3tools/source-control-cursor-origin/shared/definition";
import * as Forgejo from "@t3tools/source-control-forgejo/shared/definition";
import * as GitCafe from "@t3tools/source-control-gitcafe/shared/definition";
import * as GitHub from "@t3tools/source-control-github/shared/definition";
import * as GitLab from "@t3tools/source-control-gitlab/shared/definition";
import * as TanStackSource from "@t3tools/source-control-tanstack-source/shared/definition";

export { canonicalizePullRequestUrl as canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-gitcafe/shared/definition";

/**
 * GitHub comes first as the client default for unknown hosts. GitCafe, TanStack Source and Origin
 * claim URLs first: GitHub and Forgejo accept the same routes on any hostname. GitLab's `/-/` routes
 * claim before GitHub's, which a nested project path can also match. TanStack Source is a
 * private beta: every reader knows its URLs, and only a server with its flag on offers the forge.
 */
export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry(
  [
    GitHub.definition,
    CursorOrigin.definition,
    GitLab.definition,
    GitCafe.definition,
    TanStackSource.definition,
    Forgejo.definition,
    Bitbucket.definition,
    BitbucketDataCenter.definition,
    AzureDevOps.definition,
  ],
  {
    claimChangeRequestUrlsFirst: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      AzureDevOps.definition.kind,
      GitLab.definition.kind,
    ],
    recognizeRemotesIn: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      Forgejo.definition.kind,
      GitHub.definition.kind,
      GitLab.definition.kind,
      AzureDevOps.definition.kind,
      // Bitbucket Cloud also claims self-hosted names, for a server too old to tell them apart.
      BitbucketDataCenter.definition.kind,
      Bitbucket.definition.kind,
    ],
  },
);

/** The standalone trackers whose issue links clients open beside a thread. */
export const builtInStandaloneIssueLinkDefinitions = [
  Linear.issueLinkDefinition,
  Jira.issueLinkDefinition,
];
