import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

/**
 * Client state that must outlive the Chromium profile, such as the board, saved as files in the
 * data folder. Only these keys, so the renderer cannot write anywhere else.
 */
const CLIENT_STATE_FILES = {
  "noeharness:kanban:v1": "kanban.json",
} as const;

const ClientStateKey = Schema.Literals(
  Object.keys(CLIENT_STATE_FILES) as Array<keyof typeof CLIENT_STATE_FILES>,
);

export class DesktopClientStateError extends Schema.TaggedError<DesktopClientStateError>()(
  "DesktopClientStateError",
  { operation: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return `Could not ${this.operation} the client state.`;
  }
}

const fileOf = Effect.fn("desktop.clientState.fileOf")(function* (
  key: keyof typeof CLIENT_STATE_FILES,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  return path.join(environment.stateDir, "client-state", CLIENT_STATE_FILES[key]);
});

export const getClientState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CLIENT_STATE_CHANNEL,
  payload: ClientStateKey,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.clientState.get")(
    function* (key) {
      const fileSystem = yield* FileSystem.FileSystem;
      const file = yield* fileOf(key);
      if (!(yield* fileSystem.exists(file))) return null;
      return yield* fileSystem.readFileString(file);
    },
    Effect.mapError((cause) => new DesktopClientStateError({ operation: "read", cause })),
  ),
});

export const setClientState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CLIENT_STATE_CHANNEL,
  payload: Schema.Struct({ key: ClientStateKey, value: Schema.String }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clientState.set")(
    function* (input) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = yield* fileOf(input.key);
      yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
      // Written whole then renamed, so a crash mid-write keeps the previous board.
      const temporary = `${file}.${yield* Clock.currentTimeMillis}.tmp`;
      yield* fileSystem.writeFileString(temporary, input.value);
      yield* fileSystem.rename(temporary, file);
    },
    Effect.mapError((cause) => new DesktopClientStateError({ operation: "save", cause })),
  ),
});
