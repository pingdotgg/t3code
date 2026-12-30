import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { contextEpoch } from "../../../desktopControl/ContextEpoch.ts";
import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as TandemMemory from "../../../desktopControl/TandemMemory.ts";
import * as TandemSession from "../../../desktopControl/TandemSession.ts";
import * as TandemTaskLedger from "../../../desktopControl/TandemTaskLedger.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DesktopSteps from "../../../desktopControl/Steps.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  DesktopActToolkit,
  DesktopObserveToolkit,
  DesktopStepToolkit,
  TandemTaskToolkit,
} from "./tools.ts";

const caller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope): DesktopControl.Caller => ({ threadId: scope.thread?.threadId })),
);

// Whichever desktop call comes first carries the note: `open "App"` needs no look first.
const withMemory = Effect.fn("desktopControl.withMemory")(function* <A extends object>(
  result: A,
  threadId: ThreadId | undefined,
) {
  const epoch =
    threadId === undefined
      ? ""
      : yield* contextEpoch(yield* ThreadManagementService.ThreadManagementService, threadId);
  const memory = yield* (yield* TandemMemory.TandemMemory).forThread(threadId, epoch);
  return memory === undefined ? result : { ...result, memory };
});

export const layerObserve = McpToolAccess.toLayer(DesktopObserveToolkit, {
  desktop_observe: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      const seen = yield* (yield* DesktopControl.DesktopControl).observe(input, from);
      return yield* withMemory(seen, from.threadId);
    }),
  ),
});

export const layerAct = McpToolAccess.toLayer(DesktopActToolkit, {
  desktop_act: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      const done = yield* (yield* DesktopControl.DesktopControl).act(input, from);
      return yield* withMemory(done, from.threadId);
    }),
  ),
  tandem_speak_reply: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      return yield* (yield* DesktopControl.DesktopControl).speakReply(input, from);
    }),
  ),
  tandem_listening: McpToolAccess.actsAsCaller(({ on, sleeping }) =>
    Effect.gen(function* () {
      const from = yield* caller;
      return yield* (yield* DesktopControl.DesktopControl).setListening(on, from, sleeping);
    }),
  ),
  tandem_voice: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(DesktopControl.DesktopControl, (desktop) => desktop.voice(input)).pipe(
      Effect.tap((state) =>
        Effect.logInfo("tandem_voice", {
          action: input.action,
          enabled: state.enabled,
          engine: state.engine,
          voice: state.voice,
        }),
      ),
    ),
  ),
  tandem_use_thread: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      return yield* (yield* DesktopControl.DesktopControl).useThread(
        input.threadId ?? from.threadId,
      );
    }),
  ),
  tandem_promote: McpToolAccess.actsAsCaller(({ bubbleId }) =>
    Effect.gen(function* () {
      const { threadId } = yield* caller;
      const session = yield* Effect.serviceOption(TandemSession.TandemSession);
      return yield* TandemSession.fromOption(session, ({ promote }) =>
        bubbleId !== undefined
          ? promote({ bubbleId })
          : threadId === undefined
            ? Effect.succeed(false)
            : promote({ threadId }),
      ).pipe(Effect.map((promoted) => ({ promoted })));
    }),
  ),
  desktop_remember: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(TandemMemory.TandemMemory, (memory) => memory.remember(input)),
  ),
});

export const layerStep = McpToolAccess.toLayer(DesktopStepToolkit, {
  desktop_step: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      const done = yield* DesktopSteps.run(input, from);
      return yield* withMemory(done, from.threadId);
    }),
  ),
});

export const layerTandemTasks = McpToolAccess.toLayer(TandemTaskToolkit, {
  tandem_list_tasks: McpToolAccess.readsAsCaller((input) =>
    Effect.flatMap(TandemTaskLedger.TandemTaskLedger, (ledger) => ledger.list(input)),
  ),
  tandem_create_task: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(TandemTaskLedger.TandemTaskLedger, (ledger) => ledger.add(input)),
  ),
  tandem_update_task: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(TandemTaskLedger.TandemTaskLedger, (ledger) => ledger.update(input)),
  ),
  tandem_show_answer: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const from = yield* caller;
      return yield* (yield* DesktopControl.DesktopControl).show(input, from);
    }),
  ),
});
