import type { TimelineEntry } from "../../../session-logic";

export type CommandRecordKind = "command" | "output";

export interface LocalCommandParts {
  readonly name: string;
  readonly args: string;
}

export function commandRecordOfEntry(entry: TimelineEntry): CommandRecordKind | undefined {
  if (entry.kind !== "message") return undefined;
  const item = entry.projectedItem?.item;
  return item?.type === "user_message" ? item.commandRecord : undefined;
}

export function commandNoteDisplayText(text: string): string {
  return text.replaceAll("`", "").trim();
}

const LOCAL_COMMAND_PATTERN = /^(\/[^\s/]+)(?:\s+([\s\S]*))?$/;

export function localCommandParts(text: string): LocalCommandParts | null {
  const match = LOCAL_COMMAND_PATTERN.exec(text.trim());
  if (match === null) return null;
  return { name: match[1]!, args: match[2]?.trim() ?? "" };
}
