import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { SettingsDataApi } from "../services/SettingsDataApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * An environment's scheduled task titles by task id, as apps/web useScheduledTaskTitle reads
 * them: an automation's message is summed up by its task's title. A failed read leaves it empty.
 */
export class LiveScheduledTaskTitles extends Query.StreamService<LiveScheduledTaskTitles>()(
  "thread/LiveScheduledTaskTitles",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Record(Schema.String, Schema.String),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.map(SettingsDataApi, (data) =>
              data.scheduledTasks.pipe(
                Stream.map(({ tasks }) =>
                  Object.fromEntries(tasks.map((task) => [task.id, task.title])),
                ),
                Stream.catch(() => Stream.make({})),
              ),
            ),
          ),
        );
    }),
  );
}
