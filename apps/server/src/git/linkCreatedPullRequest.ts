import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { GitRunStackedActionResult } from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

export interface CreatedPullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

function isLinkable(result: Pick<GitRunStackedActionResult, "pr">): result is {
  readonly pr: GitRunStackedActionResult["pr"] & { readonly number: number; readonly url: string };
} {
  const { status, number, url } = result.pr;
  return (status === "created" || status === "opened_existing") && number !== undefined && !!url;
}

export function createdPullRequestKey(
  result: Pick<GitRunStackedActionResult, "pr">,
  /** Of the repository the action ran in, which a tracked repository does not share with its project. */
  identity: RepositoryIdentity | null | undefined,
): CreatedPullRequestKey | null {
  if (!isLinkable(result)) return null;
  const { number, url } = result.pr;
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
  if (parsed !== undefined) {
    return {
      host: parsed.authority ?? parsed.host,
      repository: parsed.repository,
      number: parsed.number,
      url,
    };
  }
  const kind = identity?.provider;
  const repository = sourceControlDefinitions.repositorySelector(identity);
  if (!identity || kind === undefined || repository === null) return null;
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    repository: repository.toLowerCase(),
    number,
    url,
  };
}

/**
 * Never fails: the git action already succeeded and its result is on its way to the client, so
 * a link that cannot be made is logged and dropped.
 */
export const linkCreatedPullRequest: <E>(input: {
  readonly threadId: ThreadId;
  /** Where the action ran. */
  readonly cwd: string;
  readonly result: Pick<GitRunStackedActionResult, "pr">;
  readonly commandId: Effect.Effect<CommandId, E>;
}) => Effect.Effect<
  void,
  never,
  | Orchestrator.OrchestratorV2
  | ProjectService.ProjectService
  | RepositoryIdentityResolver.RepositoryIdentityResolver
> = Effect.fn("linkCreatedPullRequest")(
  function* <E>(input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly result: Pick<GitRunStackedActionResult, "pr">;
    readonly commandId: Effect.Effect<CommandId, E>;
  }) {
    if (!isLinkable(input.result)) return;
    const engine = yield* Orchestrator.OrchestratorV2;
    const thread = yield* engine
      .getThreadShell(input.threadId)
      .pipe(Effect.map(Option.fromNullishOr));
    if (Option.isNone(thread)) return;
    let key = createdPullRequestKey(input.result, null);
    if (key === null) {
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const projects = yield* ProjectService.ProjectService;
      const identity =
        (yield* identities.resolve(input.cwd).pipe(Effect.orElseSucceed(() => null))) ??
        Option.getOrUndefined(yield* projects.getShell(thread.value.projectId))?.repositoryIdentity;
      key = createdPullRequestKey(input.result, identity);
    }
    if (key === null) return;
    const commandId = yield* input.commandId;
    yield* engine
      .dispatch({
        type: "thread.pull-request.link",
        commandId,
        threadId: input.threadId,
        ...key,
        source: "created",
      })
      .pipe(Effect.asVoid);
  },
  (effect, input) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.logWarning("failed to link created pull request to thread", {
              threadId: input.threadId,
            }),
      ),
    ),
);
