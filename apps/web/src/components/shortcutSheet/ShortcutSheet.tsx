import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { KeyboardIcon, SearchIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { cn } from "../../lib/utils";
import {
  commandLabel,
  groupKeybindingRows,
  shortcutMatchesQuery,
  shortcutQueryTokens,
  textMatchesQuery,
} from "../settings/KeybindingsSettings.logic";
import { CommandFooter } from "../ui/command";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { DIALOG_BACKDROP_CLASS, DIALOG_SURFACE_CLASS } from "../ui/dialog-styles";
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

const SHEET_CLASS = "max-h-full w-full max-w-7xl overflow-hidden";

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

function SheetHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 pt-4 pb-4">
      <KeyboardIcon aria-hidden className="size-4 text-muted-foreground" />
      <div className="min-w-0 flex-1">{title}</div>
      {children}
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

function HeldSheet({ input }: { readonly input: ShortcutSheetInput }) {
  const gt = useGT();
  return (
    <div
      ref={scrollInsteadOfZoom}
      className="fixed inset-0 z-[130] flex items-center justify-center p-4 [-webkit-app-region:no-drag]"
      // Keeps focus where it was. The gesture closes the sheet on any press.
      onPointerDown={(event) => event.preventDefault()}
    >
      <div aria-hidden className={cn(DIALOG_BACKDROP_CLASS, "-z-1")} />
      <div
        role="region"
        aria-label={gt`Keyboard shortcuts`}
        data-testid="shortcut-sheet"
        className={cn(
          DIALOG_SURFACE_CLASS,
          SHEET_CLASS,
          "relative flex min-h-0 flex-col text-popover-foreground",
        )}
      >
        <SheetHeader
          title={<p className="font-semibold text-xl leading-snug">{gt`Keyboard shortcuts`}</p>}
        />
        <ShortcutColumns input={input} query="" />
        <CommandFooter>
          <KbdGroup>
            <Kbd>{isMacPlatform(navigator.platform) ? "⌘" : "Ctrl"}</Kbd>
            <span>
              <T>Release to close</T>
            </span>
          </KbdGroup>
        </CommandFooter>
      </div>
    </div>
  );
}

function PinnedSheet({ input }: { readonly input: ShortcutSheetInput }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  return (
    <>
      <SheetHeader title={<DialogTitle>{gt`Keyboard shortcuts`}</DialogTitle>}>
        <InputGroup className="me-8 w-72 max-sm:order-last max-sm:me-0 max-sm:w-full">
          <InputGroupAddon>
            <SearchIcon aria-hidden className="size-3.5" />
          </InputGroupAddon>
          <InputGroupInput
            autoFocus
            type="text"
            role="searchbox"
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={gt`Search keybindings`}
            aria-label={gt`Search keybindings`}
          />
        </InputGroup>
      </SheetHeader>
      <ShortcutColumns input={input} query={query} />
      <CommandFooter className="max-sm:hidden">
        <span>
          <T>
            Next time, tap{" "}
            <Var>
              <Kbd>{isMacPlatform(navigator.platform) ? "⌘" : "Ctrl"}</Kbd>
            </Var>
            , then press it again and hold.
          </T>
        </span>
      </CommandFooter>
    </>
  );
}

export function ShortcutSheet({ input }: { readonly input: ShortcutSheetInput }) {
  const { open, mode } = useShortcutSheetStore();
  return (
    <>
      {open && mode === "held" ? <HeldSheet input={input} /> : null}
      <Dialog
        open={open && mode === "pinned"}
        onOpenChange={(next) => {
          if (!next) closeShortcutSheet();
        }}
      >
        <DialogPopup
          // A fixed height, so the search field stays put while the list shrinks.
          className={cn(SHEET_CLASS, "h-[min(54rem,calc(100dvh-2rem))]")}
          data-testid="shortcut-sheet-dialog"
        >
          <PinnedSheet input={input} />
        </DialogPopup>
      </Dialog>
    </>
  );
}
