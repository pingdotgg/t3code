import type { PullRequestAction, PullRequestMergeMethod } from "@t3tools/contracts";
import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import type { ProviderChangeRequestSummary } from "@t3tools/source-control-core/server/PullRequestProvider";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";

import { decodeMergeRequestDetailJson } from "./gitLabMergeRequestJson.ts";

const DRAFT_PREFIX_PATTERN = /^\s*(?:\[draft\]|\(draft\)|draft:|wip:)\s*/iu;
const HAS_DRAFT_MARKER_PATTERN = /^\s*(?:\[draft\]|\(draft\)|draft:)/iu;
const MAX_REBASE_POLL_ATTEMPTS = 20;
const REBASE_POLL_INTERVAL = Duration.millis(500);

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeRebaseStatus = decodeJsonResult(
  Schema.Struct({ rebase_in_progress: Schema.optional(Schema.Boolean) }),
);

export interface MergeRequestHttpActionDeps<E> {
  readonly api: (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly path: string;
    readonly method?: string;
    readonly stdin?: string;
  }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, E>;
  readonly getDiffRefs: (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) => Effect.Effect<{ readonly headSha: string }, E>;
  readonly getMergeMessages: (input: {
    readonly cwd: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) => Effect.Effect<
    {
      readonly title: string | null;
      readonly merge: string | null;
      readonly squash: string | null;
      readonly squashOnMerge: boolean;
    },
    E
  >;
  readonly makeRefusedError: (reasons: ReadonlyArray<string>) => E;
  readonly makeReadError: (operation: string, cause: unknown) => E;
}

export interface MergeRequestCliActionDeps<E> extends MergeRequestHttpActionDeps<E> {
  readonly executeMr: (
    subcommand: string,
    ...flags: ReadonlyArray<string>
  ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, E>;
}

export interface MergeRequestHttpActionInput {
  readonly cwd: string;
  readonly host?: string | undefined;
  readonly repository: string;
  readonly number: number;
  readonly action: PullRequestAction;
  readonly mergeMethod?: PullRequestMergeMethod | undefined;
  readonly mergeTrainsEnabled?: boolean | undefined;
  readonly removeAgentCreditsOnMerge?: boolean | undefined;
  readonly expectedHeadSha?: string | undefined;
}

function toSummaryIfPresent(raw: string): ProviderChangeRequestSummary | void {
  const decoded = decodeMergeRequestDetailJson(raw.trim());
  if (Result.isFailure(decoded)) return;
  const { additions: _a, deletions: _d, changedFiles: _c, ...summary } = decoded.success;
  return summary;
}

function withDraftTitle(title: string, draft: boolean): string {
  if (draft) {
    return HAS_DRAFT_MARKER_PATTERN.test(title) ? title : `Draft: ${title}`;
  }
  const stripped = title
    .replace(new RegExp(`(?:${DRAFT_PREFIX_PATTERN.source})+`, "iu"), "")
    .trim();
  return stripped.length > 0 ? stripped : title;
}

const resolveCleanedMergeMessages = Effect.fn("GitLabPullRequestCli.resolveCleanedMergeMessages")(
  function* <E>(
    deps: MergeRequestHttpActionDeps<E>,
    input: MergeRequestHttpActionInput,
    squashRequested: boolean,
  ) {
    const messages = yield* deps.getMergeMessages(input);
    const clean = (message: string) => {
      const cleaned = removeAgentCredits(message);
      return cleaned.trim() === "" ? (messages.title ?? message) : cleaned;
    };
    const cleanedMerge = messages.merge === null ? null : clean(messages.merge);
    const mergeMessage =
      cleanedMerge !== null && cleanedMerge !== messages.merge ? cleanedMerge : undefined;
    const squashes = squashRequested || messages.squashOnMerge;
    const cleanedSquash = messages.squash === null || !squashes ? null : clean(messages.squash);
    const squashMessage =
      cleanedSquash !== null && cleanedSquash !== messages.squash ? cleanedSquash : undefined;
    return { mergeMessage, squashMessage, squash: squashRequested || squashMessage !== undefined };
  },
);

function actionArgs(
  action: PullRequestAction,
  mergeMethod: PullRequestMergeMethod | undefined,
  mergeTrainsEnabled = false,
): ReadonlyArray<string> {
  switch (action) {
    case "merge":
      return [
        "merge",
        // Merge trains only enqueue through auto-merge; an immediate merge is refused or skips the train.
        mergeTrainsEnabled ? "--auto-merge=true" : "--auto-merge=false",
        "--yes",
        ...(mergeMethod === "squash" ? ["--squash"] : []),
      ];
    case "enable-auto-merge":
      return [
        "merge",
        "--auto-merge=true",
        "--yes",
        ...(mergeMethod === "squash" ? ["--squash"] : []),
      ];
    case "disable-auto-merge":
      return [];
    case "ready":
      return ["update", "--ready"];
    case "draft":
      return ["update", "--draft"];
    case "close":
      return ["close"];
    case "update-branch":
      return ["rebase"];
    case "reopen":
      return ["reopen"];
    case "revert":
      return [];
    case "approve-workflows":
    case "delete-branch":
      throw new Error(`GitLab merge request action ${action} is unsupported`);
  }
}

export const runMergeRequestCliAction = Effect.fn("GitLabPullRequestCli.runMergeRequestCliAction")(
  function* <E>(
    deps: MergeRequestCliActionDeps<E>,
    input: MergeRequestHttpActionInput,
  ): Effect.fn.Return<void, E> {
    const [subcommand, ...flags] = actionArgs(
      input.action,
      input.mergeMethod,
      input.mergeTrainsEnabled,
    );
    if (input.action === "merge" || input.action === "enable-auto-merge") {
      if (input.mergeMethod === "rebase") {
        if (input.expectedHeadSha !== undefined) {
          const current = yield* deps.getDiffRefs(input);
          if (current.headSha !== input.expectedHeadSha) {
            return yield* Effect.fail(
              deps.makeRefusedError([
                `the head is now ${current.headSha}, not ${input.expectedHeadSha}`,
              ]),
            );
          }
        }
        yield* deps.executeMr("rebase");
      }
      const refs = yield* deps.getDiffRefs(input);
      flags.push(
        "--sha",
        input.mergeMethod === "rebase" ? refs.headSha : (input.expectedHeadSha ?? refs.headSha),
      );
      if (input.removeAgentCreditsOnMerge === true) {
        const cleaned = yield* resolveCleanedMergeMessages(
          deps,
          input,
          input.mergeMethod === "squash",
        );
        if (cleaned.mergeMessage !== undefined) flags.push("--message", cleaned.mergeMessage);
        if (cleaned.squashMessage !== undefined) {
          if (!flags.includes("--squash")) flags.push("--squash");
          flags.push("--squash-message", cleaned.squashMessage);
        }
      }
    }
    yield* deps.executeMr(subcommand!, ...flags);
  },
);

export function runMergeRequestHttpAction<E>(
  deps: MergeRequestHttpActionDeps<E>,
  input: MergeRequestHttpActionInput,
): Effect.Effect<ProviderChangeRequestSummary | void, E> {
  const project = encodeURIComponent(input.repository.trim());
  const mrPath = `projects/${project}/merge_requests/${input.number}`;

  const putMergeRequest = (body: Record<string, unknown>) =>
    deps
      .api({
        cwd: input.cwd,
        host: input.host,
        path: mrPath,
        method: "PUT",
        stdin: encodeBody(body),
      })
      .pipe(Effect.map((result) => toSummaryIfPresent(result.stdout)));

  const triggerRebaseAndWait = Effect.gen(function* () {
    yield* deps.api({
      cwd: input.cwd,
      host: input.host,
      path: `${mrPath}/rebase`,
      method: "PUT",
    });
    for (let attempt = 0; attempt < MAX_REBASE_POLL_ATTEMPTS; attempt++) {
      const statusRes = yield* deps.api({ cwd: input.cwd, host: input.host, path: mrPath });
      const parsed = decodeRebaseStatus(statusRes.stdout.trim());
      if (Result.isFailure(parsed) || parsed.success.rebase_in_progress !== true) return;
      yield* Effect.sleep(REBASE_POLL_INTERVAL);
    }
  });

  return Effect.gen(function* () {
    switch (input.action) {
      case "close":
        return yield* putMergeRequest({ state_event: "close" });
      case "reopen":
        return yield* putMergeRequest({ state_event: "reopen" });
      case "draft":
      case "ready": {
        const current = yield* deps.api({ cwd: input.cwd, host: input.host, path: mrPath });
        const decoded = decodeMergeRequestDetailJson(current.stdout.trim());
        if (Result.isFailure(decoded)) {
          return yield* Effect.fail(deps.makeReadError("runMergeRequestAction", decoded.failure));
        }
        return yield* putMergeRequest({
          title: withDraftTitle(decoded.success.title, input.action === "draft"),
        });
      }
      case "update-branch":
        yield* triggerRebaseAndWait;
        return;
      case "merge":
      case "enable-auto-merge": {
        if (input.mergeMethod === "rebase") {
          if (input.expectedHeadSha !== undefined) {
            const current = yield* deps.getDiffRefs(input);
            if (current.headSha !== input.expectedHeadSha) {
              return yield* Effect.fail(
                deps.makeRefusedError([
                  `the head is now ${current.headSha}, not ${input.expectedHeadSha}`,
                ]),
              );
            }
          }
          yield* triggerRebaseAndWait;
        }
        const refs = yield* deps.getDiffRefs(input);
        const sha =
          input.mergeMethod === "rebase" ? refs.headSha : (input.expectedHeadSha ?? refs.headSha);
        let mergeMessage: string | undefined;
        let squashMessage: string | undefined;
        let squash = input.mergeMethod === "squash";
        if (input.removeAgentCreditsOnMerge === true) {
          const cleaned = yield* resolveCleanedMergeMessages(deps, input, squash);
          mergeMessage = cleaned.mergeMessage;
          squashMessage = cleaned.squashMessage;
          squash = cleaned.squash;
        }
        const mergeBody: Record<string, unknown> = {
          sha,
          ...(input.action === "enable-auto-merge" || input.mergeTrainsEnabled === true
            ? { merge_when_pipeline_succeeds: true }
            : {}),
          ...(squash ? { squash: true } : {}),
          ...(mergeMessage !== undefined ? { merge_commit_message: mergeMessage } : {}),
          ...(squashMessage !== undefined ? { squash_commit_message: squashMessage } : {}),
        };
        const res = yield* deps.api({
          cwd: input.cwd,
          host: input.host,
          path: `${mrPath}/merge`,
          method: "PUT",
          stdin: encodeBody(mergeBody),
        });
        return toSummaryIfPresent(res.stdout);
      }
      case "disable-auto-merge":
      case "delete-branch":
      case "revert":
      case "approve-workflows":
        throw new Error(`Unexpected action ${input.action} routed to HTTP MR action helper`);
    }
  });
}
