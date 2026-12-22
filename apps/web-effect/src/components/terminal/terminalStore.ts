import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// A thread's drawer in apps/web's terminal UI store (`t3code:terminal-state:v1`), which both
// apps read and write under its scoped thread key.

const SavedGroup = Schema.Struct({
  terminalIds: Schema.Array(Schema.String),
  splitDirection: Schema.optional(Schema.Literals(["horizontal", "vertical"])),
});
const SavedThread = Schema.Struct({
  terminalHeight: Schema.optional(Schema.Number),
  activeTerminalId: Schema.optional(Schema.String),
  terminalGroups: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeThreads = Schema.decodeUnknownOption(
  Schema.Struct({
    state: Schema.Struct({
      terminalUiStateByThreadKey: Schema.Record(Schema.String, Schema.Unknown),
    }),
  }),
);
const decodeThread = Schema.decodeUnknownOption(SavedThread);
const decodeGroup = Schema.decodeUnknownOption(SavedGroup);

export interface TerminalLayout {
  readonly groups: ReadonlyArray<{
    readonly terminalIds: ReadonlyArray<string>;
    readonly splitDirection: "horizontal" | "vertical";
  }>;
  readonly activeId: string;
}

/**
 * The drawer the store keeps for `threadKey`: its height when usable, its split groups and the
 * terminal in front; null when it keeps none.
 */
export const savedTerminal = (
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
): (TerminalLayout & { readonly height: number | null }) | null => {
  const thread = decodeThreads(store).pipe(
    Option.flatMap(({ state }) => decodeThread(state.terminalUiStateByThreadKey[threadKey])),
    Option.getOrNull,
  );
  if (thread === null) return null;
  const seen = new Set<string>();
  const groups = (thread.terminalGroups ?? []).flatMap((raw) =>
    Option.match(decodeGroup(raw), {
      onNone: () => [],
      onSome: (group) => {
        // apps/web's normalizeTerminalIds: trimmed, each terminal in one group only.
        const terminalIds: Array<string> = [];
        for (const id of group.terminalIds.map((raw) => raw.trim())) {
          if (id.length === 0 || seen.has(id)) continue;
          seen.add(id);
          terminalIds.push(id);
        }
        return terminalIds.length === 0
          ? []
          : [{ terminalIds, splitDirection: group.splitDirection ?? "horizontal" }];
      },
    }),
  );
  const height = thread.terminalHeight;
  return {
    height: height !== undefined && Number.isFinite(height) && height > 0 ? height : null,
    groups,
    activeId: thread.activeTerminalId ?? "",
  };
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};

/** apps/web's group ids: `group-<first terminal>`, made unique. */
const groupIds = (layout: TerminalLayout) => {
  const used = new Set<string>();
  return layout.groups.map((group) => {
    const base = `group-${group.terminalIds[0] ?? ""}`;
    let id = base;
    for (let index = 2; used.has(id); index++) id = `${base}-${index}`;
    used.add(id);
    return id;
  });
};

/** The store with `threadKey`'s drawer height or terminals changed and every other field kept. */
export function withSavedTerminal(
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
  change: { readonly height: number } | TerminalLayout,
): Readonly<Record<string, unknown>> {
  const state = recordOf(store.state);
  const byThreadKey = recordOf(state.terminalUiStateByThreadKey);
  const thread = recordOf(byThreadKey[threadKey]);
  const next = (() => {
    if ("height" in change) return { ...thread, terminalHeight: change.height };
    const ids = groupIds(change);
    const activeGroup = change.groups.findIndex((group) =>
      group.terminalIds.includes(change.activeId),
    );
    return {
      terminalOpen: false,
      terminalHeight: DEFAULT_TERMINAL_HEIGHT,
      ...thread,
      terminalIds: change.groups.flatMap((group) => group.terminalIds),
      activeTerminalId: change.activeId,
      terminalGroups: change.groups.map((group, index) => ({
        id: ids[index],
        terminalIds: group.terminalIds,
        ...(group.splitDirection === "vertical" ? { splitDirection: "vertical" } : {}),
      })),
      activeTerminalGroupId: ids[activeGroup] ?? ids[0] ?? "",
    };
  })();
  return {
    ...store,
    state: { ...state, terminalUiStateByThreadKey: { ...byThreadKey, [threadKey]: next } },
    version: store.version ?? 4,
  };
}

/** apps/web's DEFAULT_THREAD_TERMINAL_HEIGHT. */
export const DEFAULT_TERMINAL_HEIGHT = 280;
