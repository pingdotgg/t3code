import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { vi } from "vite-plus/test";

const snapshotText = (event: ProviderAdapter.ProviderAdapterV2Event) =>
  event.type === "message.updated"
    ? event.message.text
    : event.type === "turn_item.updated" && "text" in event.turnItem
      ? event.turnItem.text
      : undefined;

/**
 * Runs `run` and returns how many characters of `events`' snapshots it handed to a string or
 * regular expression operation. A streamed snapshot is a concatenation, which the engine copies
 * in full the first time any of these reads it, so this is the text `run` made it materialize.
 * Snapshots are told apart by length, which no shorter appended text shares.
 */
export function snapshotCharactersRead(
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  run: () => void,
): number {
  const lengths = new Set(events.map((event) => snapshotText(event)?.length ?? -1));
  const onStrings = (["indexOf", "charCodeAt", "slice", "startsWith"] as const).map((method) =>
    vi.spyOn(String.prototype, method),
  );
  const onPatterns = (["test", "exec"] as const).map((method) =>
    vi.spyOn(RegExp.prototype, method),
  );
  try {
    run();
    let read = 0;
    const count = (text: unknown) => {
      if (typeof text === "string" && lengths.has(text.length)) read += text.length;
    };
    for (const spy of onStrings) spy.mock.contexts.forEach(count);
    for (const spy of onPatterns) spy.mock.calls.forEach(([text]) => count(text));
    return read;
  } finally {
    for (const spy of [...onStrings, ...onPatterns]) spy.mockRestore();
  }
}
