import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { TaskList } from "../components/thread/details/taskList.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** The agent's latest task list for the details card's Tasks block; null while it has none. */
export class LiveThreadTaskList extends Query.StreamService<LiveThreadTaskList>()(
  "thread/LiveThreadTaskList",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: Schema.NullOr(TaskList),
    error: ClientError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.threadTaskList(threadId))),
        );
    }),
  );
}
