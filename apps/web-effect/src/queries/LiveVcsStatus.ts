import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { VcsStatusResult } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Query from "effect/ui/Query";

import { RpcUnavailableError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A folder's git status on one environment, local first and then with its remote and pull
 * request. `ThreadApi.refreshVcsStatus` asks the server to read it again; the answer lands here.
 */
export class LiveVcsStatus extends Query.StreamService<LiveVcsStatus>()("vcs/LiveVcsStatus", {
  args: {
    environmentId: EnvironmentId,
    cwd: Schema.String,
    withFiles: Schema.optional(Schema.Boolean),
    /** False reads the remote and pull request only from the server's cache, as apps/web's Diff. */
    includeRemote: Schema.optional(Schema.Boolean),
    /** A new attempt reads again after a failure. */
    attempt: Schema.optional(Schema.Number),
  },
  success: VcsStatusResult,
  error: RpcUnavailableError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, cwd, withFiles, includeRemote }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.map(ThreadApi, (api) =>
              api.vcsStatus(cwd, {
                ...(withFiles === true ? { withFiles } : {}),
                ...(includeRemote === false ? { includeRemote } : {}),
              }),
            ),
          ),
        );
    }),
  );
}

/**
 * apps/web's commit dialog status: the one listing the working tree's files once it arrives,
 * the folder's own status until then. `files` is null while they load, and `error` says why
 * they could not be read; a listing from another branch waits for the current one.
 */
export const commitDialogStatus = (
  entries: ReadonlyArray<{
    readonly result: AsyncResult.AsyncResult<VcsStatusResult, RpcUnavailableError>;
  }>,
  current: VcsStatusResult | null,
) => {
  const result = entries[0]?.result;
  const full =
    result !== undefined &&
    AsyncResult.isSuccess(result) &&
    result.value.workingTree.filesOmitted !== true
      ? result.value
      : null;
  const fresh = full !== null && (current === null || full.refName === current.refName);
  const error =
    result !== undefined && AsyncResult.isFailure(result)
      ? Option.match(AsyncResult.error(result), { onNone: () => "", onSome: (e) => e.message })
      : null;
  return {
    status: fresh ? full : current,
    files: fresh ? full.workingTree.files : null,
    error: fresh ? null : error,
  };
};
