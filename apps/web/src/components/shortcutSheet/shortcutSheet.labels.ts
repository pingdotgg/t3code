import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { msg } from "gt-react";

import type { ShortcutSheetRow } from "./shortcutSheet.logic";

interface SheetSection {
  readonly title: string;
  readonly labels: Partial<Record<KeybindingCommand, string>>;
}

/**
 * The sheet's sections and names, in display order. Names are read under their heading, so they
 * are shorter than the ones in Settings, which also have to work alone in a search result.
 */
const SHEET_SECTIONS: ReadonlyArray<SheetSection> = [
  // What has focus comes first: these are only listed while they work.
  {
    title: msg("Terminal"),
    labels: {
      "terminal.split": msg("Split"),
      "terminal.splitVertical": msg("Split vertically"),
      "terminal.new": msg("New"),
      "terminal.close": msg("Close"),
      "terminal.previous": msg("Previous"),
      "terminal.next": msg("Next"),
    },
  },
  {
    title: msg("Preview"),
    labels: {
      "preview.refresh": msg("Refresh"),
      "preview.focusUrl": msg("Go to address"),
      "preview.zoomIn": msg("Zoom in"),
      "preview.zoomOut": msg("Zoom out"),
      "preview.resetZoom": msg("Reset zoom"),
      "preview.find": msg("Find on page"),
    },
  },
  {
    title: msg("Model picker"),
    labels: {
      "modelPicker.previousProvider": msg("Previous provider"),
      "modelPicker.nextProvider": msg("Next provider"),
      "modelPicker.jump.1": msg("Jump to model 1–9"),
    },
  },
  {
    title: msg("Usage"),
    labels: {
      "usage.cost": msg("Cost"),
      "usage.tokens": msg("Tokens"),
      "usage.limits": msg("Limits"),
      "usage.period.day": msg("Past 24h"),
      "usage.period.week": msg("7 days"),
      "usage.period.month": msg("30 days"),
      "usage.period.quarter": msg("90 days"),
    },
  },
  {
    title: msg("Get around"),
    labels: {
      "commandPalette.toggle": msg("Command palette"),
      "filePicker.toggle": msg("Find a file"),
      "projectSearch.toggle": msg("Search the project"),
      "editor.openFavorite": msg("Open in editor"),
      "navigation.back": msg("Back"),
      "navigation.forward": msg("Forward"),
      "workspace.focusNext": msg("Next area"),
      "workspace.focusPrevious": msg("Previous area"),
      "usage.open": msg("Usage"),
    },
  },
  {
    title: msg("Panels"),
    labels: {
      "sidebar.toggle": msg("Sidebar"),
      "rightPanel.toggle": msg("Right panel"),
      "rightPanel.toggleMaximized": msg("Maximize right panel"),
      "rightPanel.new": msg("New tab"),
      "rightPanel.close": msg("Close tab"),
      "view.reopenClosed": msg("Reopen closed tab"),
      "threadPanel.toggle": msg("Thread panel"),
      "terminal.toggle": msg("Terminal"),
      "diff.toggle": msg("Diff"),
      "preview.toggle": msg("Preview"),
    },
  },
  {
    title: msg("Threads"),
    labels: {
      "chat.new": msg("New thread"),
      "chat.newLocal": msg("New local thread"),
      "chat.newWithoutProject": msg("New without a project"),
      "thread.previous": msg("Previous thread"),
      "thread.next": msg("Next thread"),
      "thread.recent.next": msg("Recent threads"),
      "thread.recent.previous": msg("Recent threads, backwards"),
      "thread.jump.1": msg("Jump to thread 1–9"),
    },
  },
  {
    title: msg("This thread"),
    labels: {
      "thread.stop": msg("Stop the agent"),
      "chat.find": msg("Find in thread"),
      "chat.citeSelection": msg("Cite selection"),
      "thread.previousTurn": msg("Previous turn"),
      "thread.nextTurn": msg("Next turn"),
      "thread.settle": msg("Settle"),
      "thread.pin": msg("Pin"),
      "thread.toggleRead": msg("Mark read or unread"),
      "thread.popout": msg("Open in a new window"),
      "thread.regenerateTitle": msg("Regenerate title"),
      "thread.undo": msg("Undo"),
      "thread.copyReference": msg("Copy link"),
      "pullRequest.copyNumber": msg("Copy PR number"),
    },
  },
  {
    title: msg("Appearance"),
    labels: {
      "theme.select": msg("Pick a theme"),
      "appearance.cycle": msg("Light, dark or system"),
      "themeEditor.toggle": msg("Theme editor"),
    },
  },
  {
    title: msg("Sending"),
    labels: {
      "composer.sendBackground": msg("Start in background"),
      "composer.sendAndNewThread": msg("Send, then new thread"),
      "composer.sendAndNextThread": msg("Send, then next thread"),
      "composer.sendAlternate": msg("Swap queue and steer"),
      "thread.steerQueuedMessage": msg("Send next in queue"),
      "thread.editQueuedMessage": msg("Edit last in queue"),
      "composer.stash": msg("Stash message"),
      "composer.dictation": msg("Dictate"),
    },
  },
  {
    title: msg("Message options"),
    labels: {
      "modelPicker.toggle": msg("Model"),
      "composer.effort": msg("Effort"),
      "composer.increaseEffort": msg("More effort"),
      "composer.decreaseEffort": msg("Less effort"),
      "composer.mode": msg("Mode"),
      "composer.host": msg("Host"),
      "composer.cycleHost": msg("Next host"),
      "composer.workspace": msg("Workspace"),
      "composer.branch": msg("Branch"),
      "composer.previousWorktree": msg("Previous worktree"),
    },
  },
];

/** The numbered rows are named as a range, so a lone "1" key keeps its full name. */
const labelsOf = (section: SheetSection, row: ShortcutSheetRow) =>
  /\.jump\.\d$/.test(row.command) && !row.jumpRange ? undefined : section.labels[row.command];

/** Null for a project script or a numbered key on its own, which go by their full name. */
export function shortSheetLabel(row: ShortcutSheetRow): string | null {
  for (const section of SHEET_SECTIONS) {
    const label = labelsOf(section, row);
    if (label !== undefined) return label;
  }
  return null;
}

/** The sections that have rows, each in the order of its names. */
export function groupSheetRows(rows: ReadonlyArray<ShortcutSheetRow>) {
  const named = SHEET_SECTIONS.map((section) => {
    const order = Object.keys(section.labels);
    return {
      title: section.title,
      rows: rows
        .filter((row) => labelsOf(section, row) !== undefined)
        .toSorted((a, b) => order.indexOf(a.command) - order.indexOf(b.command)),
    };
  });
  const rest = rows.filter((row) => shortSheetLabel(row) === null);
  const isScript = (row: ShortcutSheetRow) => row.command.startsWith("script.");
  return [
    ...named,
    { title: msg("Project scripts"), rows: rest.filter(isScript) },
    { title: msg("More"), rows: rest.filter((row) => !isScript(row)) },
  ].filter((section) => section.rows.length > 0);
}
