import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";

/** Deletes a side chat that has no message or run; the server keeps one that has. */
export const discardUnusedSideChat = Effect.fn("SideChat.discardUnused")(function* (
  threadId: ThreadId,
) {
  const rpc = yield* T3Rpc.T3Rpc;
  const client = yield* rpc.client;
  yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
    type: "thread.delete",
    // The client mints its command ids.
    commandId: CommandId.make(`cmd-${SecureRandom.uuidV4Unsafe()}`),
    threadId: threadId,
    onlyIfUnused: true,
  });
});

/** Whether the server can fork side chats; an older one would fork a listed thread. */
export const sideChatsSupported = Stream.unwrap(
  Effect.map(ServerConfig.ServerConfig, (config) =>
    config.config.pipe(
      ServerConfig.selectConfig(
        ["environment"],
        (value) => value.environment.capabilities.sideChats === true,
      ),
      Stream.changes,
    ),
  ),
);
