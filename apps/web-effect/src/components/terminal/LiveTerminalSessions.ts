import { applyTerminalMetadataStreamEvent } from "@t3tools/client-runtime/state/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TerminalSummary } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import * as FilesApi from "../../services/FilesApi.ts";

const byTerminalId = new Intl.Collator(undefined, { numeric: true }).compare;

export class TerminalSessionsError extends Schema.TaggedError<TerminalSessionsError>()(
  "TerminalSessionsError",
  { cause: Schema.Defect() },
) {}

/**
 * The terminals the server knows for one thread, including ones the agent or another client
 * started. `snapshotId` names the terminal manager: a new one may start empty before old
 * sessions reattach, so a listing from another manager says nothing about which ones closed.
 */
export const TerminalSessions = Schema.Struct({
  terminals: Schema.Array(TerminalSummary),
  snapshotId: Schema.String,
});
export type TerminalSessions = typeof TerminalSessions.Type;

/**
 * apps/web's terminal metadata feed, for one thread. Provide it under the thread's environment:
 * it reads that environment's own client. `environmentId` only keys the cache entry.
 */
export class LiveTerminalSessions extends Query.StreamService<LiveTerminalSessions>()(
  "terminal/LiveTerminalSessions",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId), threadId: ThreadId },
    success: TerminalSessions,
    error: TerminalSessionsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return ({ threadId }) => {
        let managers = 0;
        return files.terminalMetadata.pipe(
          Stream.mapAccum(
            (): {
              readonly all: ReadonlyArray<TerminalSummary>;
              readonly snapshotId: string;
            } => ({
              all: [],
              snapshotId: "",
            }),
            (feed, event) => {
              const next = {
                all: applyTerminalMetadataStreamEvent(feed.all, event),
                snapshotId:
                  event.type === "snapshot"
                    ? (event.managerId ?? `unnamed-${(managers += 1)}`)
                    : feed.snapshotId,
              };
              return [
                next,
                [
                  {
                    terminals: next.all
                      .filter((terminal) => terminal.threadId === threadId)
                      .toSorted((a, b) => byTerminalId(a.terminalId, b.terminalId)),
                    snapshotId: next.snapshotId,
                  },
                ],
              ] as const;
            },
          ),
          Stream.mapError((cause) => new TerminalSessionsError({ cause })),
        );
      };
    }),
  );
}
