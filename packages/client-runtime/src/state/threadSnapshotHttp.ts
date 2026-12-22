import type { OrchestrationV2ThreadDetailSnapshot, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { PreparedConnection } from "../connection/model.ts";

export type ThreadSnapshotHistoryMeta = {
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
  readonly historyGapCursor?: string;
};

export type ThreadSnapshotPage = {
  readonly _tag: "present";
  readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
  readonly history?: ThreadSnapshotHistoryMeta;
};

export type ThreadSnapshotLoadResult =
  | ThreadSnapshotPage
  | { readonly _tag: "missing" }
  | { readonly _tag: "unavailable" };

export type ThreadSnapshotLoadOptions = {
  readonly deferTurns?: boolean;
  /** Ask for `historyGapCursor`; see `TimelineHistoryGaps`. */
  readonly historyGap?: boolean;
};

export class ThreadSnapshotLoader extends Context.Service<
  ThreadSnapshotLoader,
  {
    readonly load: (
      prepared: PreparedConnection,
      threadId: ThreadId,
      options?: ThreadSnapshotLoadOptions,
    ) => Effect.Effect<ThreadSnapshotLoadResult>;
    /** The latest page of each thread the server could fit; none when the request fails. */
    readonly loadLatestPages: (
      prepared: PreparedConnection,
      threadIds: ReadonlyArray<ThreadId>,
      options?: ThreadSnapshotLoadOptions,
    ) => Effect.Effect<ReadonlyArray<ThreadSnapshotPage>>;
  }
>()("@t3tools/client-runtime/state/threadSnapshotHttp/ThreadSnapshotLoader") {}
