import { SlackUserId, WS_METHODS, WsRpcGroup } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

type SendRpc = Rpc.ExtractTag<RpcGroup.Rpcs<typeof WsRpcGroup>, typeof WS_METHODS.reviewAskSend>;

// reviewAsk.ts is not re-exported from @t3tools/contracts (its SlackPerson collides with
// slack.ts's), so its schemas are read off the RPC that carries them.
const sendRpc = WsRpcGroup.requests.get(WS_METHODS.reviewAskSend) as SendRpc;
export const ReviewAskRecord = sendRpc.successSchema;
export type ReviewAskRecord = typeof ReviewAskRecord.Type;
export const ReviewAskError = sendRpc.errorSchema.members[0];
export type ReviewAskError = InstanceType<typeof ReviewAskError>;

export interface ReviewAskData {
  readonly records: ReadonlyArray<ReviewAskRecord>;
  /** Slack workspace, GitLab host and username to the Slack user last sent an ask. */
  readonly mappings: Readonly<Record<string, SlackUserId>>;
}

const StoreFile = Schema.fromJsonString(
  Schema.Struct({
    records: Schema.Array(ReviewAskRecord),
    mappings: Schema.Record(Schema.String, SlackUserId),
  }),
);
const decodeStoreFile = Schema.decodeEffect(StoreFile);
const encodeStoreFile = Schema.encodeEffect(StoreFile);

const empty: ReviewAskData = { records: [], mappings: {} };

export class ReviewAskStore extends Context.Service<
  ReviewAskStore,
  {
    readonly read: Effect.Effect<ReviewAskData>;
    /**
     * Writes only when `change` returns new data. A failed write is logged, not raised: the Slack
     * message the change records has already gone out, and retrying would send it twice.
     */
    readonly modify: <A>(
      change: (data: ReviewAskData) => readonly [A, ReviewAskData],
    ) => Effect.Effect<A>;
  }
>()("t3/reviewAsk/ReviewAskStore") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(config.stateDir, "review-asks.json");

  const initial = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeStoreFile),
    Effect.catch((error) =>
      (error._tag === "PlatformError" && error.reason._tag === "NotFound"
        ? Effect.logDebug("No review asks are stored yet.")
        : Effect.logWarning("Review asks could not be read; starting with none.", {
            error: error._tag,
          })
      ).pipe(Effect.as(empty)),
    ),
  );
  const state = yield* Ref.make<ReviewAskData>(initial);
  const writes = yield* Semaphore.make(1);

  const write = Effect.fn("ReviewAskStore.write")(
    function* (data: ReviewAskData) {
      const temporary = `${file}.tmp`;
      yield* fs.writeFileString(temporary, yield* encodeStoreFile(data));
      yield* fs.rename(temporary, file);
    },
    Effect.catch((error) =>
      Effect.logWarning("Review asks could not be saved.", { error: error._tag }),
    ),
  );

  const modify = <A>(change: (data: ReviewAskData) => readonly [A, ReviewAskData]) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const [result, next] = change(current);
        if (next !== current) {
          yield* Ref.set(state, next);
          yield* write(next);
        }
        return result;
      }),
    );

  return ReviewAskStore.of({ read: Ref.get(state), modify });
});

export const layer = Layer.effect(ReviewAskStore, make);
