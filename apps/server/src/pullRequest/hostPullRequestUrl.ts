import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as PullRequestService from "./PullRequestService.ts";
import type { ResolvedTarget } from "./pullRequestTarget.ts";

const READ_TIMEOUT = "10 seconds";

/** Whether the host may serve `target` at another address than one built from its number. */
export function builtUrlIsUncertain(target: ResolvedTarget): boolean {
  const definition = sourceControlDefinitions.findByChangeRequestUrl(target.url);
  return definition?.changeRequestUrlVariesOn?.(target.host) ?? false;
}

/** `target` at the address its host gives, unless that names another change request. */
export function withHostUrl<Target extends ResolvedTarget>(target: Target, url: string): Target {
  return sourceControlDefinitions.parseChangeRequestUrl(url)?.link.number === target.number
    ? { ...target, url }
    : target;
}

/**
 * Replaces a URL built from a number with the host's own address where the two can differ. An
 * unreadable host keeps the built one, which a later sync corrects.
 */
export const readHostUrl = Effect.fn("PullRequestTarget.readHostUrl")(function* <
  Target extends ResolvedTarget,
>(projectId: ProjectId, target: Target) {
  if (!builtUrlIsUncertain(target)) return target;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const summary = yield* pullRequests
    .summary({
      projectId,
      host: target.host,
      repository: target.repository,
      number: target.number,
    })
    .pipe(Effect.timeout(READ_TIMEOUT), Effect.option);
  return Option.isSome(summary) ? withHostUrl(target, summary.value.url) : target;
});
