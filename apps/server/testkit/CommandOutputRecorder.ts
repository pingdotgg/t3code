import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import type * as EventSink from "../src/orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";

export interface RecordedCommandOutput {
  readonly chunks: number;
  readonly output: TerminalOutputState;
}

export class CommandOutputRecorder extends Context.Service<
  CommandOutputRecorder,
  { readonly snapshot: Effect.Effect<ReadonlyMap<TurnItemId, RecordedCommandOutput>> }
>()("t3/testkit/CommandOutputRecorder") {}

export const layer: Layer.Layer<
  CommandOutputHub.CommandOutputHub | CommandOutputRecorder,
  never,
  EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effectContext(
  Effect.gen(function* () {
    const hub = yield* CommandOutputHub.make;
    const recorded = new Map<TurnItemId, RecordedCommandOutput>();
    return Context.make(
      CommandOutputHub.CommandOutputHub,
      CommandOutputHub.CommandOutputHub.of({
        ...hub,
        append: Effect.fn("CommandOutputHub.append")(function (input) {
          if (input.chunk.length === 0) return hub.append(input);
          return Effect.sync(() => {
            const previous = recorded.get(input.itemId);
            recorded.set(input.itemId, {
              chunks: (previous?.chunks ?? 0) + 1,
              output: appendTerminalOutput(
                input.replace === true
                  ? EMPTY_TERMINAL_OUTPUT
                  : (previous?.output ?? EMPTY_TERMINAL_OUTPUT),
                input.chunk,
              ),
            });
          }).pipe(Effect.andThen(hub.append(input)));
        }),
      }),
    ).pipe(
      Context.add(CommandOutputRecorder, {
        snapshot: Effect.sync(() => new Map(recorded)),
      }),
    );
  }),
);
