/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
// The phone's Memory screen (fork/workflows/BOTS.md, "The owner's memory"), in plain functions: what it shows for the
// list as it stands, each item's labels, a page added to the last, and an item deleted from it.
import type { BotMemoryItem, BotsMemoryListResult } from "@t3tools/contracts";

/** Past this many characters or lines an item is shown collapsed, with "Show more". */
const COLLAPSED_CHARS = 480;
export const COLLAPSED_LINES = 6;
const ANY_SERVER = "*";

export type MemoryScreenState =
  | { readonly kind: "loading" }
  | { readonly kind: "offline" }
  | { readonly kind: "noAccess" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly list: BotsMemoryListResult; readonly offline: boolean };

/**
 * What the screen shows. Reading the memory needs operate access, as changing it does (it holds mail), so a client
 * without it is told so rather than shown an empty list. While disconnected the last list stays, and nothing that
 * needs the server is offered.
 */
export function memoryScreenState(input: {
  readonly list: BotsMemoryListResult | null;
  readonly error: string | null;
  readonly canOperate: boolean;
  readonly connected: boolean;
}): MemoryScreenState {
  if (!input.canOperate) return { kind: "noAccess" };
  if (input.list === null) {
    if (!input.connected) return { kind: "offline" };
    if (input.error !== null) return { kind: "error", message: input.error };
    return { kind: "loading" };
  }
  return { kind: "ready", list: input.list, offline: !input.connected };
}

const KIND_LABELS: Readonly<Record<BotMemoryItem["kind"], string>> = {
  task: "Task",
  seen: "Seen",
  fact: "Noted",
};

/** An item's labels, its date aside (the screen shows that relative to now). */
export function memoryRowLabels(item: BotMemoryItem) {
  return {
    kind: KIND_LABELS[item.kind],
    bot: `@${item.bot}`,
    project: item.project.split(/[\\/]/u).findLast((part) => part !== "") ?? item.project,
    sources: item.sources.map((source) =>
      source === ANY_SERVER
        ? {
            label: "any server",
            why: "Any server: the bot had no wall, so its task could reach every server it was given.",
          }
        : { label: source, why: null },
    ),
    redacted: item.redacted ? "secret removed" : null,
    long: item.text.length > COLLAPSED_CHARS || item.text.split("\n").length > COLLAPSED_LINES,
  };
}

export function memoryCountLabel(list: BotsMemoryListResult): string {
  const atCap = list.total >= list.cap;
  return `${list.total.toLocaleString("en-US")} of ${list.cap.toLocaleString("en-US")} kept${atCap ? ": the oldest go first" : ""}`;
}

export function memoryRecordingLine(recording: boolean): string {
  return recording
    ? "When a bot finishes a task, what it was asked and answered, what it saw through MCP servers, and the lines it chose to keep are recorded here, with any secrets removed."
    : "Recording is off: nothing new is kept, and what's here stays until you delete it.";
}

export const MEMORY_CANT_REACH =
  "Each bot run's own record (the message it was given and its answer), the task threads' transcripts until a thread is deleted, and the encrypted backups until they expire (at most 90 days).";

export function memoryEmptyCopy(recording: boolean) {
  return {
    title: "Nothing remembered yet",
    detail: `What bots are asked and answer, what they see through MCP servers and what they choose to keep will appear here. Recording is ${recording ? "on" : "off"}.`,
  };
}

/** The list with the next page after it: an item already shown (the list moved under it) appears once. */
export function withNextPage(
  list: BotsMemoryListResult,
  page: BotsMemoryListResult,
): BotsMemoryListResult {
  const shown = new Set(list.items.map((item) => item.key));
  return {
    ...page,
    recording: list.recording,
    items: [...list.items, ...page.items.filter((item) => !shown.has(item.key))],
  };
}

/** The list without a deleted item, its count less one when the server removed it. */
export function withoutItem(
  list: BotsMemoryListResult,
  key: string,
  removed: boolean,
): BotsMemoryListResult {
  return {
    ...list,
    items: list.items.filter((item) => item.key !== key),
    total: Math.max(0, list.total - (removed ? 1 : 0)),
  };
}

/** What a delete says after it: nothing, or that the database's log clears at its next checkpoint. */
export function deletedNote(walCleared: boolean): string | null {
  return walCleared
    ? null
    : "Deleted. The database's log still holds it until its next checkpoint, moments from now.";
}

/**
 * Whether the screen is drawn covered, so the app switcher's snapshot shows no item text: on iOS whenever the app isn't
 * active (it snapshots after turning inactive); never on Android, whose window is marked secure instead.
 */
export function coveredFor(platform: string, appState: string): boolean {
  return platform === "ios" && appState !== "active";
}

let secureScreenOwners = 0;

/**
 * Marks the window secure on each open on Android only (iOS is covered instead) so `FLAG_SECURE` is reasserted even if
 * an earlier activity window wasn't ready, and returns an idempotent cleanup that clears it once the last screen closes.
 */
export function secureWhileOpen(platform: string, setSecure: (on: boolean) => void): () => void {
  if (platform !== "android") return () => {};
  setSecure(true);
  secureScreenOwners += 1;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    secureScreenOwners -= 1;
    if (secureScreenOwners === 0) setSecure(false);
  };
}
