// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import {
  acceptsSonyIslandCommand,
  DesktopNotchIslandChatCommand,
  DesktopNotchIslandSelections,
  type DesktopNotchIslandSnapshot,
} from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      environmentId: Schema.optionalKey(Schema.String),
      expectedAddress: Schema.optionalKey(Schema.NullOr(Schema.String)),
      address: Schema.optionalKey(Schema.String),
      action: Schema.optionalKey(Schema.String),
      threadId: Schema.optionalKey(Schema.String),
      text: Schema.optionalKey(Schema.String),
      dispatchMode: Schema.optionalKey(Schema.String),
      steerRunId: Schema.optionalKey(Schema.String),
      decision: Schema.optionalKey(Schema.String),
      requestId: Schema.optionalKey(Schema.String),
      attemptId: Schema.optionalKey(Schema.String),
      selections: Schema.optionalKey(DesktopNotchIslandSelections),
      itemId: Schema.optionalKey(Schema.String),
      open: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
const decodeCommand = Schema.decodeUnknownOption(DesktopNotchIslandChatCommand);
export function parseIslandCommand(
  line: string,
  active: string | null,
  sony?: DesktopNotchIslandSnapshot["sony"],
) {
  const event = Option.getOrNull(decodeLine(line));
  if (!event) return null;
  if (event.type === "island-open-app" || event.type === "ready")
    return { type: event.type } as const;
  const type =
    event.type === "island-open-thread" ? "navigate" : event.type.replace(/^island-chat-/, "");
  const command = Option.getOrNull(decodeCommand({ ...event, type }));
  if (command?.type === "sony") return acceptsSonyIslandCommand(sony, command) ? command : null;
  if (
    !command ||
    command.type === "close" ||
    command.type === "open" ||
    command.type === "navigate"
  )
    return command;
  if (command.threadId !== active) return null;
  if (
    command.type === "send" &&
    ((command.dispatchMode === "steer") !== (command.steerRunId !== undefined) ||
      !command.text.trim())
  )
    return null;
  return command;
}
