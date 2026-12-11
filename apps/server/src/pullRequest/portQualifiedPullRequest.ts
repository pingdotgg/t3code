import type { PullRequestRef, ThreadPullRequestLink } from "@t3tools/contracts";
import { makePortQualifiedPullRequests } from "@t3tools/source-control-core/shared/portQualifiedPullRequest";
import * as Effect from "effect/Effect";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { webHostOf } from "../sourceControl/threadPullRequests.ts";
import type * as PullRequestService from "./PullRequestService.ts";

export { portQualifiedRoutes } from "@t3tools/source-control-core/shared/portQualifiedPullRequest";

export const {
  namesSamePort,
  onSameWebPort,
  keepsPort,
  portMatters,
  mayAnswerFor,
  checkoutsByPort,
  readPortQualified,
} = makePortQualifiedPullRequests(sourceControlDefinitions, { webHostOf });

/**
 * `portMatters` for a pull request about to be written to, where the answer costs a fresh read.
 * Azure DevOps has no public host, but repository keys only it uses also name its one service.
 */
export const portNeedsChecking = (
  pullRequest: Pick<ThreadPullRequestLink, "host" | "repository" | "url">,
) =>
  portMatters(pullRequest) &&
  sourceControlDefinitions.findByRepositoryKey(
    `${pullRequest.host}/${pullRequest.repository}`.toLowerCase(),
  ) === undefined;

/**
 * Whether a link's saved state predates the port check, so it may be another server's. Its address
 * may be too: older versions replaced it with the one that server reported. Nothing records the
 * address it was given, so no later read can clear this; linking the pull request again does.
 */
export const mayHoldAnotherPortsState = (
  link: Pick<ThreadPullRequestLink, "host" | "url" | "snapshot">,
) => link.snapshot !== null && link.snapshot.portChecked !== true && portMatters(link);

type Summary = PullRequestService.PullRequestService["Service"]["summary"];

export const readPortQualifiedSummary = (
  pullRequests: { readonly summary: Summary },
  reference: PullRequestRef & { readonly host: string },
  options: Parameters<Summary>[1],
) =>
  readPortQualified("summary", reference, (ref) => pullRequests.summary(ref, options)).pipe(
    Effect.map(({ result: summary, reference }) => ({ summary, reference })),
  );
