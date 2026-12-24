import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Story from "effect/ui/testing/Story";

import type { BackgroundWork } from "../../domain/thread/backgroundWork.ts";
import {
  BackgroundWorkLine,
  BackgroundWorkLineEvents,
  BackgroundWorkLineMessage,
  StopBackgroundWork,
} from "./ThreadNow.ts";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const work: BackgroundWork = [
  { task: { taskId: "shell-1", kind: "command" }, line: null, detail: null },
];

describe("BackgroundWorkLine", () => {
  it.effect(
    "an accepted Stop stays pending, and a failed one says why and can be pressed again",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(BackgroundWorkLine, {
          environmentId,
          threadId,
          stopDisabled: false,
          streamsOutput: false,
          appearance: "dark",
          hidden: false,
        });
        s.loaded("work", work);

        s.send(BackgroundWorkLineMessage.PressedStop()).expectExact(
          StopBackgroundWork.make({ threadId }),
        );
        s.resolve(StopBackgroundWork, BackgroundWorkLineMessage.AcceptedStop());
        assert.deepStrictEqual(s.model.stop, { taskIds: ["shell-1"], accepted: true });
        // A second press while the accepted Stop waits on the tasks does nothing.
        s.send(BackgroundWorkLineMessage.PressedStop());
        s.send(BackgroundWorkLineMessage.ElapsedStopRetry());
        assert.isNull(s.model.stop);

        s.send(BackgroundWorkLineMessage.PressedStop()).expectExact(
          StopBackgroundWork.make({ threadId }),
        );
        s.resolve(StopBackgroundWork, BackgroundWorkLineMessage.FailedStop({ message: "Offline" }));
        s.emitted(BackgroundWorkLineEvents.FailedStop({ message: "Offline" }));
        assert.isNull(s.model.stop);
      }),
  );
});
