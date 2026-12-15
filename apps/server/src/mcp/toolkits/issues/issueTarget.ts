import type { IssueDetail, IssueRef, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as IssueService from "../../../issue/IssueService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  IssueProjectNotFoundError,
  IssueProjectRequiredError,
  IssueTargetIncompleteError,
  type IssueTargetInput,
} from "./tools.ts";

/** A resolved reference, with the host the link stores and whether it may be written. */
export interface ResolvedIssueTarget extends IssueRef {
  readonly host: string;
  readonly url: string | null;
  readonly writable: boolean;
  /** Present when resolving the URL already read the issue. */
  readonly issue?: IssueDetail;
}

/** Where a key-only reference is read: the named project's tracker, or the caller's thread's. */
export const requireIssueProjectScope = Effect.fn("IssuesToolkit.requireProjectScope")(function* <
  E,
  R,
>(
  requested: ProjectId | undefined,
  callerProjectId: Effect.Effect<ProjectId | undefined, E, R>,
  select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
) {
  // A named project skips the caller's thread, so the capability is checked here too.
  yield* McpInvocationContext.requireMcpCapability("issues");
  const projectId = requested ?? (yield* callerProjectId);
  if (projectId === undefined) return yield* new IssueProjectRequiredError();
  const issues = yield* IssueService.IssueService;
  return yield* issues.projectScope(projectId, select).pipe(
    Effect.catchTags({
      IssueUnavailableError: () => Effect.fail(new IssueProjectNotFoundError({ projectId })),
    }),
  );
});

/**
 * Turns whichever shape the agent passed into one reference. A URL resolves through whichever
 * project here is a checkout of its repository; a key is completed with the named project's
 * binding, or the caller's thread's project.
 */
export const resolveIssueTarget = Effect.fn("IssuesToolkit.resolveTarget")(function* <E, R>(
  input: IssueTargetInput,
  callerProjectId: Effect.Effect<ProjectId | undefined, E, R>,
) {
  yield* McpInvocationContext.requireMcpCapability("issues");
  if (input.url !== undefined) {
    const preferred = input.projectId ?? (yield* callerProjectId);
    const issues = yield* IssueService.IssueService;
    const resolved = yield* issues.resolveUrl(input.url, preferred);
    return { ...resolved, url: input.url } satisfies ResolvedIssueTarget;
  }
  if (input.key === undefined) return yield* new IssueTargetIncompleteError();
  const scope = yield* requireIssueProjectScope(input.projectId, callerProjectId, {
    key: input.key,
  });
  return {
    ...scope,
    key: input.key,
    url: null,
    writable: true,
  } satisfies ResolvedIssueTarget;
});
