import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { KeyboardIcon, SearchIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import {
  commandLabel,
  groupKeybindingRows,
  shortcutMatchesQuery,
  shortcutQueryTokens,
  textMatchesQuery,
} from "../settings/KeybindingsSettings.logic";
import { CommandFooter } from "../ui/command";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd, KbdGroup } from "../ui/kbd";
import {
  buildShortcutSheet,
  type ShortcutPlace,
  type ShortcutSheetInput,
  type ShortcutSheetRow,
} from "./shortcutSheet.logic";
import { closeShortcutSheet, useShortcutSheetStore } from "./shortcutSheetStore";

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
  modelPicker: msg("With the model picker open"),
  usage: msg("On the Usage page"),
  outsideTerminal: msg("Outside the terminal"),
  outsidePreview: msg("Outside the preview"),
  outsideText: msg("Outside text fields"),
  other: msg("In other places"),
};

const JUMP_LABELS = {
  thread: msg("Thread: Jump to 1–9"),
  model: msg("Model Picker: Jump to 1–9"),
};

const JUMP_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

function ShortcutKeys(props: { readonly shortcut: KeybindingShortcut; readonly range: boolean }) {
  const parts = formatShortcutKeyParts(props.shortcut);
  return (
    <KbdGroup className="shrink-0">
      {parts.map((part, index) => {
        const last = index === parts.length - 1;
        return <Kbd key={last ? "key" : part}>{last && props.range ? "1–9" : part}</Kbd>;
      })}
    </KbdGroup>
  );
}

function ShortcutGroup(props: {
  readonly title: string;
  readonly rows: ReadonlyArray<ShortcutSheetRow>;
  readonly label: (row: ShortcutSheetRow) => string;
}) {
  return (
    <section className="mb-4">
      <h3 className="break-after-avoid px-2 pb-1 font-medium text-muted-foreground text-xs">
        {props.title}
      </h3>
      <ul>
        {props.rows.map((row) => (
          <li
            key={row.command}
            className="flex min-h-7 break-inside-avoid items-center justify-between gap-3 px-2 py-0.5 text-sm"
          >
            <span className="min-w-0">{props.label(row)}</span>
            <span className="flex shrink-0 flex-col items-end gap-1">
              {row.shortcuts.map((shortcut) => (
                <ShortcutKeys
                  key={formatShortcutLabel(shortcut)}
                  shortcut={shortcut}
                  range={row.jumpRange !== undefined}
                />
              ))}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ShortcutColumns(props: { readonly input: ShortcutSheetInput; readonly query: string }) {
  const messages = useMessages();
  const label = (row: ShortcutSheetRow) =>
    row.jumpRange ? messages(JUMP_LABELS[row.jumpRange]) : commandLabel(row.command, messages);
  const tokens = shortcutQueryTokens(props.query);
  const matches = (row: ShortcutSheetRow) =>
    textMatchesQuery(label(row), props.query) ||
    row.shortcuts.some((shortcut) =>
      (row.jumpRange ? JUMP_KEYS : [shortcut.key]).some((key) =>
        shortcutMatchesQuery({ ...shortcut, key }, tokens, navigator.platform),
      ),
    );
  const sheet = buildShortcutSheet(props.input);
  const here = groupKeybindingRows(sheet.here.filter(matches));
  const elsewhere = sheet.elsewhere.flatMap(({ place, rows }) => {
    const matching = rows.filter(matches);
    return matching.length > 0 ? [{ place, rows: matching }] : [];
  });

  if (here.length === 0 && elsewhere.length === 0) {
    return (
      <p className="flex-1 px-5 py-10 text-center text-muted-foreground text-sm">
        <T>No matching shortcuts</T>
      </p>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain lg:flex lg:overflow-hidden">
      <div className="min-w-0 flex-1 px-3 pb-1 lg:overflow-y-auto lg:overscroll-contain">
        <h2 className="px-2 pb-3 font-semibold text-sm">
          <T>Works here</T>
        </h2>
        {here.length > 0 ? (
          <div className="columns-[17rem] gap-x-4">
            {here.map((group) => (
              <ShortcutGroup
                key={group.id}
                title={messages(group.title)}
                rows={group.rows}
                label={label}
              />
            ))}
          </div>
        ) : (
          <p className="px-2 pb-4 text-muted-foreground text-sm">
            <T>No matching shortcuts</T>
          </p>
        )}
      </div>
      {elsewhere.length > 0 ? (
        <div className="border-foreground/[0.07] px-3 pb-1 max-lg:border-t max-lg:pt-3 lg:w-80 lg:shrink-0 lg:overflow-y-auto lg:overscroll-contain lg:border-s">
          <h2 className="px-2 pb-3 font-semibold text-muted-foreground text-sm">
            <T>Works elsewhere</T>
          </h2>
          <div className="columns-[17rem] gap-x-4 text-muted-foreground">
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
  const modifier = <Kbd>{isMacPlatform(navigator.platform) ? "⌘" : "Ctrl"}</Kbd>;
  if (mode === "pinned")
    return (
      <span>
        <T>
          Next time, tap <Var>{modifier}</Var>, then press it again and hold.
        </T>
      </span>
    );
  return (
    <KbdGroup>
      {mode === "held" ? modifier : <Kbd>Esc</Kbd>}
      <span>{mode === "held" ? <T>Release to search</T> : <T>Close</T>}</span>
    </KbdGroup>
  );
}

function SheetContent({ input }: { readonly input: ShortcutSheetInput }) {
  const gt = useGT();
  const mode = useShortcutSheetStore((state) => state.mode);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus moves when the modifier is let go, a window event outside React.
  useEffect(() => {
    if (mode !== "held") searchRef.current?.focus();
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
      <CommandFooter className="max-sm:hidden">
        <SheetFooter mode={mode} />
      </CommandFooter>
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
        // A fixed height, so the search field stays put while the list shrinks.
        className="h-[min(54rem,calc(100dvh-2rem))] max-h-full w-full max-w-7xl overflow-hidden"
        data-testid="shortcut-sheet-dialog"
      >
        <SheetContent input={input} />
      </DialogPopup>
    </Dialog>
  );
}
