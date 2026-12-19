import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** apps/web's terminal drawer store, which also holds whether each thread's drawer is open. */
export const APPS_WEB_TERMINAL_KEY = "t3code:terminal-state:v1";

const AppsWebTerminalGroup = Schema.Struct({
  terminalIds: Schema.Array(Schema.String),
  splitDirection: Schema.optional(Schema.Literals(["horizontal", "vertical"])),
});
const AppsWebThreadTerminal = Schema.Struct({
  terminalHeight: Schema.optional(Schema.Number),
  activeTerminalId: Schema.optional(Schema.String),
  terminalGroups: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeThreads = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ terminalUiStateByThreadKey: Schema.Record(Schema.String, Schema.Unknown) }),
    // Builds before the store's rename.
    Schema.Struct({ terminalStateByThreadKey: Schema.Record(Schema.String, Schema.Unknown) }),
  ]),
);
const decodeThread = Schema.decodeUnknownOption(AppsWebThreadTerminal);
const decodeGroup = Schema.decodeUnknownOption(AppsWebTerminalGroup);

export interface AppsWebTerminal {
  /** The drawer's height, when apps/web saved a usable one. */
  readonly height: number | null;
  readonly groups: ReadonlyArray<{
    readonly terminalIds: ReadonlyArray<string>;
    readonly splitDirection: "horizontal" | "vertical";
  }>;
  readonly activeId: string;
}

/**
 * The terminal drawer apps/web kept for the thread `threadKey` (its scoped key): its height, its
 * split groups and the terminal in front, or null when it kept none.
 */
export const terminalFromAppsWeb = (
  state: Readonly<Record<string, unknown>> | null,
  threadKey: string,
): AppsWebTerminal | null => {
  const thread = decodeThreads(state).pipe(
    Option.flatMap((threads) =>
      decodeThread(
        ("terminalUiStateByThreadKey" in threads
          ? threads.terminalUiStateByThreadKey
          : threads.terminalStateByThreadKey
        )[threadKey],
      ),
    ),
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
