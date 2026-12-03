import { EnvironmentId, VcsStatusResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { RpcUnavailableError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A folder's git status on one environment, local first and then with its remote and pull
 * request. `ThreadApi.refreshVcsStatus` asks the server to read it again; the answer lands here.
 */
export class LiveVcsStatus extends Query.StreamService<LiveVcsStatus>()("vcs/LiveVcsStatus", {
  args: { environmentId: EnvironmentId, cwd: Schema.String },
  success: VcsStatusResult,
  error: RpcUnavailableError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, cwd }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.vcsStatus(cwd))),
        );
    }),
  );
}
