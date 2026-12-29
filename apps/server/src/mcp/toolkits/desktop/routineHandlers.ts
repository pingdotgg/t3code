import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as TandemRoutines from "../../../desktopControl/TandemRoutines.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TandemRoutinesToolkit } from "./routineTools.ts";

// A routine can hold many waits.
const RUN_TIMEOUT = Duration.minutes(10);

const caller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope): DesktopControl.Caller => ({ threadId: scope.thread?.threadId })),
);

export const layer = McpToolAccess.toLayer(TandemRoutinesToolkit, {
  tandem_list_routines: McpToolAccess.audited(
    McpToolAccess.readsAsCaller((input) =>
      Effect.flatMap(TandemRoutines.TandemRoutines, (routines) => routines.list(input)),
    ),
  ),
  tandem_save_routine: McpToolAccess.audited(
    McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const from = yield* caller;
        return yield* (yield* TandemRoutines.TandemRoutines).save(input, from);
      }),
    ),
  ),
  tandem_run_routine: McpToolAccess.audited(
    McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const from = yield* caller;
        return yield* (yield* TandemRoutines.TandemRoutines).run(input, from);
      }),
    ),
    RUN_TIMEOUT,
  ),
  tandem_capture_media: McpToolAccess.audited(
    McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const from = yield* caller;
        return yield* (yield* TandemRoutines.TandemRoutines).capture(input, from);
      }),
    ),
  ),
});
