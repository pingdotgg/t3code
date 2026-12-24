import {
  formatShortcutLabel,
  isMacPlatform,
  parseKeybindingShortcut,
  shortcutConflictKey,
} from "@t3tools/shared/keybindings";
import { foldSearchText } from "@t3tools/shared/path";
import { mSource, msg, type M, type Msg } from "gt-i18n";

/** The keyboard shortcuts of the mobile apps, in the order their settings page lists them. */
const HARDWARE_SHORTCUTS = [
  { command: "commandPalette", group: "app", label: msg("Command palette"), keys: ["mod+k"] },
  { command: "focusSearch", group: "app", label: msg("Search"), keys: ["mod+f"] },
  { command: "back", group: "app", label: msg("Back"), keys: ["mod+["] },
  { command: "toggleSidebar", group: "app", label: msg("Toggle sidebar"), keys: ["mod+\\"] },
  {
    command: "toggleInspector",
    group: "app",
    label: msg("Toggle inspector"),
    keys: ["mod+alt+i"],
  },
  { command: "cycleHost", group: "app", label: msg("Next machine"), keys: ["mod+shift+h"] },
  { command: "newTask", group: "threads", label: msg("New thread"), keys: ["mod+n"] },
  { command: "files", group: "threads", label: msg("Open files"), keys: ["mod+shift+f"] },
  { command: "agents", group: "threads", label: msg("Open agents"), keys: [] },
  { command: "terminal", group: "threads", label: msg("Open terminal"), keys: ["mod+shift+t"] },
  { command: "review", group: "threads", label: msg("Review changes"), keys: ["mod+shift+r"] },
  {
    command: "copyThreadReference",
    group: "threads",
    label: msg("Copy PR link or thread"),
    keys: ["mod+shift+c"],
  },
] as const satisfies ReadonlyArray<{
  readonly command: string;
  readonly group: "app" | "threads";
  readonly label: string;
  readonly keys: ReadonlyArray<string>;
}>;

export type HardwareShortcutCommand = (typeof HARDWARE_SHORTCUTS)[number]["command"];

/**
 * The shortcuts changed on this device. A command that is missing keeps its default, and an empty
 * list leaves it without one. The command changed last comes last and wins a shared shortcut.
 */
export type HardwareShortcutOverrides = Readonly<
  Partial<Record<HardwareShortcutCommand, ReadonlyArray<string>>>
>;

const definition = (command: HardwareShortcutCommand) =>
  HARDWARE_SHORTCUTS.find((entry) => entry.command === command)!;

/** Saved overrides, without commands and shortcuts this build cannot read. */
export function readHardwareShortcutOverrides(value: unknown): HardwareShortcutOverrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([command, keys]) =>
      HARDWARE_SHORTCUTS.some((entry) => entry.command === command) && Array.isArray(keys)
        ? [[command, keys.filter((key) => typeof key === "string" && parseKeybindingShortcut(key))]]
        : [],
    ),
  );
}

const keysOf = (
  command: HardwareShortcutCommand,
  overrides: HardwareShortcutOverrides,
): ReadonlyArray<string> => overrides[command] ?? definition(command).keys;

/** Keys the apps always use: moving in the palette, and going to a thread while ⌘ shows its number. */
const FIXED_SHORTCUTS: ReadonlyArray<{
  readonly command: string;
  readonly keys: string;
  readonly label: string | Msg;
}> = [
  { command: "paletteNext", keys: "arrowdown", label: msg("Next result") },
  { command: "palettePrevious", keys: "arrowup", label: msg("Previous result") },
  { command: "paletteSubmit", keys: "enter", label: msg("Select result") },
  { command: "paletteDismiss", keys: "escape", label: msg("Close command palette") },
  ...Array.from({ length: 9 }, (_, index) => ({
    command: `thread.jump.${index + 1}`,
    keys: `mod+${index + 1}`,
    label: msg`Go to thread ${{ n: index + 1 }}`,
  })),
];

/** One shortcut as the native key capture takes it. `mod` is ⌘ on Apple devices, else Ctrl. */
export interface NativeHardwareShortcut {
  readonly command: string;
  readonly title: string;
  readonly key: string;
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

/** A terminal needs Ctrl with a letter or sign for itself; Ctrl with a number still goes to a thread. */
export function isTerminalControlKey({ key, mod, ctrl, shift, alt }: NativeHardwareShortcut) {
  return (mod || ctrl) && !shift && !alt && !/^[1-9]$/.test(key);
}

/** The enabled commands' shortcuts, each used once: the command changed last wins. */
export function nativeHardwareShortcuts(
  enabled: ReadonlyArray<string>,
  overrides: HardwareShortcutOverrides,
  platform: string,
  resolve: M = mSource,
): ReadonlyArray<NativeHardwareShortcut> {
  const enabledCommands = new Set(enabled);
  const changed = (Object.keys(overrides) as HardwareShortcutCommand[]).reverse();
  const configurable = [
    ...changed.map(definition),
    ...HARDWARE_SHORTCUTS.filter(({ command }) => overrides[command] === undefined),
  ];
  const wanted = [
    ...FIXED_SHORTCUTS.map(({ command, keys, label }) => ({
      command,
      keys,
      title: resolve(label),
    })),
    ...configurable.flatMap(({ command, label }) =>
      keysOf(command, overrides).map((keys) => ({ command, keys, title: resolve(label) })),
    ),
  ];
  const taken = new Set<string>();
  return wanted.flatMap(({ command, keys, title }) => {
    const shortcut = parseKeybindingShortcut(keys);
    if (shortcut === null || !enabledCommands.has(command)) return [];
    const chord = shortcutConflictKey(shortcut, platform);
    if (taken.has(chord)) return [];
    taken.add(chord);
    return [
      {
        command,
        title,
        key: shortcut.key,
        mod: shortcut.modKey || shortcut.metaKey,
        ctrl: shortcut.ctrlKey,
        shift: shortcut.shiftKey,
        alt: shortcut.altKey,
      },
    ];
  });
}

export interface HardwareShortcutRow {
  readonly command: HardwareShortcutCommand;
  readonly label: string;
  /** Each as saved, and as shown, such as `mod+k` and ⌘K. */
  readonly shortcuts: ReadonlyArray<{ readonly keys: string; readonly label: string }>;
  readonly changed: boolean;
  readonly defaultLabel: string | null;
  /** The other commands that share one of its shortcuts. */
  readonly conflicts: ReadonlyArray<string>;
}

const shown = (keys: string, platform: string) => {
  const shortcut = parseKeybindingShortcut(keys);
  return shortcut === null ? keys : formatShortcutLabel(shortcut, platform);
};

const chordOf = (keys: string, platform: string) => {
  const shortcut = parseKeybindingShortcut(keys);
  return shortcut === null ? keys : shortcutConflictKey(shortcut, platform);
};

/** The settings page's rows by section, narrowed to a search over names and shortcuts. */
export function hardwareShortcutSections(
  input: {
    readonly commands: ReadonlyArray<HardwareShortcutCommand>;
    readonly overrides: HardwareShortcutOverrides;
    readonly platform: string;
    readonly query: string;
  },
  resolve: M = mSource,
): ReadonlyArray<{
  readonly id: "app" | "threads";
  readonly title: string | Msg;
  readonly rows: ReadonlyArray<HardwareShortcutRow>;
}> {
  const { overrides, platform } = input;
  const listed = HARDWARE_SHORTCUTS.filter(({ command }) => input.commands.includes(command));
  const query = foldSearchText(input.query.trim());
  const row = ({ command, label, keys }: (typeof listed)[number]): HardwareShortcutRow => {
    const chords = new Set(keysOf(command, overrides).map((saved) => chordOf(saved, platform)));
    return {
      command,
      label: resolve(label),
      shortcuts: keysOf(command, overrides).map((saved) => ({
        keys: saved,
        label: shown(saved, platform),
      })),
      changed: overrides[command] !== undefined,
      defaultLabel: keys.length === 0 ? null : keys.map((key) => shown(key, platform)).join(", "),
      conflicts: listed.flatMap((other) =>
        other.command !== command &&
        keysOf(other.command, overrides).some((saved) => chords.has(chordOf(saved, platform)))
          ? [resolve(other.label)]
          : [],
      ),
    };
  };
  const matches = ({ label, shortcuts }: HardwareShortcutRow) =>
    foldSearchText(label).includes(query) ||
    shortcuts.some(
      (shortcut) => foldSearchText(shortcut.label).includes(query) || shortcut.keys.includes(query),
    );
  return (
    [
      { id: "app", title: msg("Navigation") },
      { id: "threads", title: msg("Threads") },
    ] as const
  ).flatMap(({ id, title }) => {
    const rows = listed.flatMap((entry) => (entry.group === id ? [row(entry)] : []));
    const found = query === "" ? rows : rows.filter(matches);
    return found.length === 0 ? [] : [{ id, title, rows: found }];
  });
}

/** Last, so the command changed most recently wins a shortcut it shares. */
const withKeys = (
  overrides: HardwareShortcutOverrides,
  command: HardwareShortcutCommand,
  keys: ReadonlyArray<string>,
): HardwareShortcutOverrides => {
  const { [command]: _, ...others } = overrides;
  return { ...others, [command]: keys };
};

/** Adds a shortcut, or puts it in the place of `replaces`. */
export function setHardwareShortcut(
  overrides: HardwareShortcutOverrides,
  command: HardwareShortcutCommand,
  keys: string,
  replaces: string | null,
): HardwareShortcutOverrides {
  const current = keysOf(command, overrides);
  const next =
    replaces === null ? [...current, keys] : current.map((k) => (k === replaces ? keys : k));
  return withKeys(overrides, command, [...new Set(next)]);
}

export function removeHardwareShortcut(
  overrides: HardwareShortcutOverrides,
  command: HardwareShortcutCommand,
  keys: string,
): HardwareShortcutOverrides {
  return withKeys(
    overrides,
    command,
    keysOf(command, overrides).filter((saved) => saved !== keys),
  );
}

export function resetHardwareShortcut(
  overrides: HardwareShortcutOverrides,
  command: HardwareShortcutCommand,
): HardwareShortcutOverrides {
  const { [command]: _, ...others } = overrides;
  return others;
}

/** A key pressed while the settings page records a shortcut. */
export interface RecordedKey {
  readonly key: string;
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

/** Editing text, sending, and the thread numbers would stop working if a command took these. */
const RESERVED_SHORTCUTS = [
  ..."acvxz".split("").map((key) => `mod+${key}`),
  "mod+shift+z",
  "mod+shift+v",
  ...Array.from({ length: 9 }, (_, index) => `mod+${index + 1}`),
];

export function recordedShortcut(
  { key, mod, ctrl, shift, alt }: RecordedKey,
  platform: string,
): { readonly keys: string } | { readonly cancelled: true } | { readonly problem: string | Msg } {
  if (key === "escape") return { cancelled: true };
  if (!mod && !ctrl && !alt) {
    return {
      problem: isMacPlatform(platform)
        ? msg("Include Command, Option or Control.")
        : msg("Include Ctrl or Alt."),
    };
  }
  const name = key === " " ? "space" : key === "+" ? "+" : key;
  const keys = [mod && "mod", ctrl && "ctrl", alt && "alt", shift && "shift", name]
    .filter(Boolean)
    .join("+");
  const shortcut = parseKeybindingShortcut(keys);
  if (shortcut === null || !/^(?:[^\s]| |arrow(?:up|down|left|right))$/u.test(key)) {
    return { problem: msg("This key can’t be used.") };
  }
  const chord = shortcutConflictKey(shortcut, platform);
  if (RESERVED_SHORTCUTS.some((reserved) => chordOf(reserved, platform) === chord)) {
    return { problem: msg`${{ shortcut: shown(keys, platform) }} is already used by the app.` };
  }
  return { keys };
}

/** Lets the settings page take the next keys from the app's key capture, which then runs nothing. */
export function createShortcutRecorder() {
  let onKey: ((key: RecordedKey) => void) | null = null;
  const listeners = new Set<() => void>();
  const set = (next: typeof onKey) => {
    onKey = next;
    for (const listener of listeners) listener();
  };
  return {
    start: (listener: (key: RecordedKey) => void) => {
      set(listener);
      return () => {
        if (onKey === listener) set(null);
      };
    },
    deliver: (key: RecordedKey) => onKey?.(key),
    isRecording: () => onKey !== null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type HardwareShortcutAction =
  | { readonly kind: "record"; readonly replaces: string | null }
  | { readonly kind: "remove"; readonly keys: string }
  | { readonly kind: "reset" };

/** What a row's menu offers. With one entry the row runs it right away. */
export function hardwareShortcutActions(
  row: HardwareShortcutRow,
  resolve: M = mSource,
): ReadonlyArray<{
  readonly id: string;
  readonly title: string;
  readonly destructive: boolean;
  readonly action: HardwareShortcutAction;
}> {
  return [
    ...row.shortcuts.map(({ keys, label }) => ({
      id: `change:${keys}`,
      title: resolve(msg`Change ${{ shortcut: label }}`),
      destructive: false,
      action: { kind: "record", replaces: keys } as const,
    })),
    {
      id: "add",
      title:
        row.shortcuts.length === 0
          ? resolve(msg("Set shortcut"))
          : resolve(msg("Add another shortcut")),
      destructive: false,
      action: { kind: "record", replaces: null },
    },
    ...(row.changed
      ? [
          {
            id: "reset",
            title:
              row.defaultLabel === null
                ? resolve(msg("Reset to no shortcut"))
                : resolve(msg`Reset to ${{ shortcut: row.defaultLabel }}`),
            destructive: false,
            action: { kind: "reset" } as const,
          },
        ]
      : []),
    ...row.shortcuts.map(({ keys, label }) => ({
      id: `remove:${keys}`,
      title: resolve(msg`Remove ${{ shortcut: label }}`),
      destructive: true,
      action: { kind: "remove", keys } as const,
    })),
  ];
}

/** The line under a row whose shortcut another command has too. */
export function hardwareShortcutConflictText(
  row: HardwareShortcutRow,
  resolve: M = mSource,
): string | undefined {
  return row.conflicts.length === 0
    ? undefined
    : resolve(msg`Also used by ${{ commands: row.conflicts.join(", ") }}`);
}
