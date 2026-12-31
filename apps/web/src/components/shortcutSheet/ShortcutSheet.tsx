import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { KeyboardIcon, SearchIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { cn } from "../../lib/utils";
import { registerCommands } from "../../shortcuts/dispatcher";
import {
  commandLabel,
  shortcutMatchesQuery,
  shortcutQueryTokens,
  textMatchesQuery,
} from "../settings/KeybindingsSettings.logic";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { groupSheetRows, shortSheetLabel } from "./shortcutSheet.labels";
import {
  buildShortcutSheet,
  type ShortcutPlace,
  type ShortcutSheetInput,
  type ShortcutSheetRow,
} from "./shortcutSheet.logic";
import {
  closeShortcutSheet,
  runShortcutFromSheet,
  useShortcutSheetStore,
} from "./shortcutSheetStore";

const PLACE_LABELS: Record<ShortcutPlace, string> = {
  thread: msg("In a thread"),
  draft: msg("In a new thread"),
  composer: msg("In the composer"),
  composerText: msg("With text in the composer"),
  composerEmpty: msg("With the composer empty"),
  turnRunning: msg("While the agent is working"),
  terminal: msg("In the terminal"),
  preview: msg("In the preview"),
  rightPanel: msg("With the right panel open"),
  pullRequest: msg("With a pull request open"),
  modelPicker: msg("With the model picker open"),
  usage: msg("On the Usage page"),
  outsideTerminal: msg("Outside the terminal"),
  outsidePreview: msg("Outside the preview"),
  outsideText: msg("Outside text fields"),
  other: msg("In other places"),
};

const JUMP_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** The symbols macOS menus use. Other platforms spell keys out. */
const MAC_KEY_SYMBOLS: Record<string, string> = {
  Enter: "↩",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
};

/** Plain text, not key caps: with this many rows the caps are louder than the names. */
function ShortcutKeys(props: { readonly shortcut: KeybindingShortcut; readonly range: boolean }) {
  const parts = formatShortcutKeyParts(props.shortcut);
  const key = props.range ? "1–9" : parts.at(-1)!;
  if (!isMacPlatform(navigator.platform))
    return <kbd className="font-sans">{[...parts.slice(0, -1), key].join("+")}</kbd>;
  return (
    <kbd className="inline-flex gap-0.75 font-sans">
      {parts.slice(0, -1).map((modifier) => (
        <span key={modifier}>{modifier}</span>
      ))}
      <span className="min-w-3.5 text-center">{MAC_KEY_SYMBOLS[key] ?? key}</span>
    </kbd>
  );
}

function ShortcutGroup(props: {
  readonly title: string;
  readonly rows: ReadonlyArray<ShortcutSheetRow>;
  readonly label: (row: ShortcutSheetRow) => string;
}) {
  return (
    <section className="break-inside-avoid pb-6">
      <h3 className="pb-1 font-medium text-muted-foreground text-sm">{props.title}</h3>
      <ul>
        {props.rows.map((row) => (
          <li
            key={row.command}
            // The name keeps its full width first; a second key wraps before the name does.
            className="grid min-h-7 grid-cols-[auto_minmax(min-content,1fr)] items-center gap-3 py-0.5 text-sm"
          >
            <span>{props.label(row)}</span>
            <span className="flex flex-wrap justify-end gap-x-1.5 whitespace-nowrap text-muted-foreground">
              {row.shortcuts.map((shortcut, index) => (
                <span key={formatShortcutLabel(shortcut)} className="inline-flex gap-1.5">
                  {index > 0 ? (
                    <span className="text-xs leading-5">
                      <T context="between two keyboard shortcuts that do the same thing">or</T>
                    </span>
                  ) : null}
                  <ShortcutKeys shortcut={shortcut} range={row.jumpRange !== undefined} />
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ShortcutColumns(props: { readonly input: ShortcutSheetInput; readonly query: string }) {
  const gt = useGT();
  const messages = useMessages();
  const label = (row: ShortcutSheetRow) => {
    const short = shortSheetLabel(row);
    return short === null ? commandLabel(row.command, messages) : messages(short);
  };
  const tokens = shortcutQueryTokens(props.query);
  // The full name too: it is what Settings calls the command, and it names the terminal in "Split".
  const matches = (row: ShortcutSheetRow) =>
    textMatchesQuery(`${label(row)} ${commandLabel(row.command, messages)}`, props.query) ||
    row.shortcuts.some((shortcut) =>
      (row.jumpRange ? JUMP_KEYS : [shortcut.key]).some((key) =>
        shortcutMatchesQuery({ ...shortcut, key }, tokens, navigator.platform),
      ),
    );
  const sheet = buildShortcutSheet(props.input);
  const here = groupSheetRows(sheet.here.filter(matches));
  const elsewhere = sheet.elsewhere.flatMap(({ place, rows }) => {
    const matching = groupSheetRows(rows.filter(matches)).flatMap((group) => group.rows);
    return matching.length > 0 ? [{ place, rows: matching }] : [];
  });

  if (here.length === 0 && elsewhere.length === 0) {
    return (
      <p className="flex-1 px-5 py-10 text-center text-muted-foreground text-sm">
        <T>No matching shortcuts</T>
      </p>
    );
  }
  // The columns sit inside the scrolling boxes: columns of a fixed height spill over sideways.
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain lg:flex lg:overflow-hidden">
      {here.length > 0 ? (
        <div
          role="group"
          aria-label={gt`Works here`}
          className="min-w-0 flex-1 px-5 lg:overflow-y-auto lg:overscroll-contain"
        >
          <div className="columns-[16rem] gap-x-9">
            {here.map((group) => (
              <ShortcutGroup
                key={group.title}
                title={messages(group.title)}
                rows={group.rows}
                label={label}
              />
            ))}
          </div>
        </div>
      ) : null}
      {elsewhere.length > 0 ? (
        <div
          role="group"
          aria-label={gt`Works elsewhere`}
          className={cn(
            "px-5 text-muted-foreground lg:overflow-y-auto lg:overscroll-contain",
            here.length > 0
              ? "border-foreground/10 max-lg:border-t max-lg:pt-5 lg:w-82 lg:shrink-0 lg:border-s"
              : "flex-1",
          )}
        >
          <div className="columns-[16rem] gap-x-9">
            {elsewhere.map(({ place, rows }) => (
              <ShortcutGroup
                key={place}
                title={messages(PLACE_LABELS[place])}
                rows={rows}
                label={label}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Ctrl+wheel zooms the page, and Ctrl is what holds the sheet open on Windows and Linux. */
function scrollInsteadOfZoom(node: HTMLElement | null) {
  if (!node) return;
  const onWheel = (event: WheelEvent) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    for (
      let element = event.target instanceof Element ? event.target : null;
      element && node.contains(element);
      element = element.parentElement
    ) {
      const before = element.scrollTop;
      element.scrollTop += event.deltaY;
      if (element.scrollTop !== before) return;
    }
  };
  node.addEventListener("wheel", onWheel, { passive: false });
  return () => node.removeEventListener("wheel", onWheel);
}

function SheetFooter({ mode }: { readonly mode: "held" | "kept" | "pinned" }) {
  const modifier = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  if (mode === "pinned")
    return (
      <T>
        Next time, tap <Var>{modifier}</Var>, then press it again and hold.
      </T>
    );
  return (
    <>
      <kbd className="me-1.5 font-sans">{mode === "held" ? modifier : "Esc"}</kbd>
      {mode === "held" ? <T>Release to search</T> : <T>Close</T>}
    </>
  );
}

function SheetContent({ input }: { readonly input: ShortcutSheetInput }) {
  const gt = useGT();
  const mode = useShortcutSheetStore((state) => state.mode);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus moves when the modifier is let go, a window event outside React.
  useEffect(() => {
    if (mode === "held") return;
    searchRef.current?.focus();
    return registerCommands({}, { capture: true, onKeyDown: runShortcutFromSheet });
  }, [mode]);
  return (
    <div
      ref={scrollInsteadOfZoom}
      data-shortcut-sheet={mode}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 pt-4 pb-4">
        <KeyboardIcon aria-hidden className="size-4 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <DialogTitle>{gt`Keyboard shortcuts`}</DialogTitle>
        </div>
        <InputGroup className="me-8 w-72 max-sm:order-last max-sm:me-0 max-sm:w-full">
          <InputGroupAddon>
            <SearchIcon aria-hidden className="size-3.5" />
          </InputGroupAddon>
          <InputGroupInput
            ref={searchRef}
            type="text"
            role="searchbox"
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={gt`Search keybindings`}
            aria-label={gt`Search keybindings`}
          />
        </InputGroup>
      </div>
      <ShortcutColumns input={input} query={query} />
      <p className="px-5 py-3 text-muted-foreground text-sm max-sm:hidden">
        <SheetFooter mode={mode} />
      </p>
    </div>
  );
}

export function ShortcutSheet({ input }: { readonly input: ShortcutSheetInput }) {
  const { open, mode } = useShortcutSheetStore();
  // Removed at once, without the closing animation, for the shortcut that ended the hold.
  if (!open && mode === "held") return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closeShortcutSheet();
      }}
    >
      <DialogPopup
        // While the modifier is down, focus stays put, so the key that completes a shortcut
        // reaches the place it was meant for.
        initialFocus={mode === "held" ? false : undefined}
        // A shortcut that closed the sheet may have moved focus already, so it is left alone.
        finalFocus={() => {
          const { mode: closedFrom, opener } = useShortcutSheetStore.getState();
          return closedFrom !== "held" && opener instanceof HTMLElement ? opener : false;
        }}
        // A fixed height, so the search field stays put while the list shrinks.
        className="h-[min(54rem,calc(100dvh-2rem))] max-h-full w-full max-w-7xl overflow-hidden"
        data-testid="shortcut-sheet-dialog"
      >
        <SheetContent input={input} />
      </DialogPopup>
    </Dialog>
  );
}
