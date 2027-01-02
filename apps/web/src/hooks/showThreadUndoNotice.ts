import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { getMessages, mSource, msg, plural, part, type Msg } from "gt-react";
import { create } from "zustand";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { MessageResolver } from "../i18n/messages";
import { shortcutLabelForCommand } from "../keybindings";
import { announce, cancelAnnouncement } from "../lib/announce";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../state/server";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";

type UndoResult =
  | AtomCommandResult<unknown, unknown>
  | { readonly _tag: "Refused"; readonly message: string };

type UndoOptions = {
  action:
    | "Settled"
    | "Snoozed"
    | "Unpinned"
    | "Archived"
    | "Discarded"
    | "MovedToCaptain"
    | "RemovedFromCaptain";
  undo: () => Promise<UndoResult>;
  failureTitle: string;
  claim: ReturnType<typeof ThreadUndo.begin>;
  commit?: () => void;
};

type UndoNotice = {
  action: UndoOptions["action"];
  count: number;
  /** When the newest of its actions started. */
  sequence: number;
  undo: () => Promise<void>;
};

export const useThreadUndoNotice = create<{ notice: UndoNotice | null }>(() => ({ notice: null }));

const SUMMARY = {
  Settled: ({ count }: { count: number }) =>
    msg`Settled ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Snoozed: ({ count }: { count: number }) =>
    msg`Snoozed ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Unpinned: ({ count }: { count: number }) =>
    msg`Unpinned ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Archived: ({ count }: { count: number }) =>
    msg`Archived ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  MovedToCaptain: ({ count }: { count: number }) =>
    msg`Moved ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )} to the captain`,
  RemovedFromCaptain: ({ count }: { count: number }) =>
    msg`Removed ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )} from the captain`,
  Discarded: ({ count }: { count: number }) =>
    msg`Discarded ${plural(
      { count },
      {
        one: part`${{ count }} draft`,
        other: part`${{ count }} drafts`,
      },
    )}`,
} satisfies Record<UndoOptions["action"], (values: { count: number }) => string | Msg>;

const UNDONE = {
  Settled: ({ count }: { count: number }) =>
    msg`Undid settle of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Snoozed: ({ count }: { count: number }) =>
    msg`Undid snooze of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Unpinned: ({ count }: { count: number }) =>
    msg`Undid unpin of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  Archived: ({ count }: { count: number }) =>
    msg`Undid archive of ${plural(
      { count },
      {
        one: part`${{ count }} thread`,
        other: part`${{ count }} threads`,
      },
    )}`,
  // Moving back is a move of its own.
  MovedToCaptain: SUMMARY.RemovedFromCaptain,
  RemovedFromCaptain: SUMMARY.MovedToCaptain,
  Discarded: ({ count }: { count: number }) =>
    msg`Undid discard of ${plural(
      { count },
      {
        one: part`${{ count }} draft`,
        other: part`${{ count }} drafts`,
      },
    )}`,
} satisfies Record<UndoOptions["action"], (values: { count: number }) => string | Msg>;

function threadUndoNoticeSummary(
  notice: Pick<UndoNotice, "action" | "count">,
  m: MessageResolver,
): string {
  return m(SUMMARY[notice.action]({ count: notice.count }));
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function threadUndoLabel(
  keybindings: Parameters<typeof shortcutLabelForCommand>[0],
  resolve: MessageResolver = mSource,
) {
  const shortcut = shortcutLabelForCommand(keybindings, "thread.undo");
  return shortcut ? resolve(msg`${{ shortcut }} to undo`) : resolve(msg("Undo"));
}

let announcedSummary: string | null = null;

// A live region that mounts already filled is skipped by screen readers, and settling
// usually moves focus to the next thread at the same moment, so the notice is announced
// separately from the alert that shows it.
function setNotice(notice: UndoNotice | null) {
  useThreadUndoNotice.setState({ notice });
  if (!notice) {
    announcedSummary = null;
    cancelAnnouncement("thread-undo-notice");
    return;
  }
  void getMessages().then((m) => {
    if (useThreadUndoNotice.getState().notice !== notice) return;
    const summary = threadUndoNoticeSummary(notice, m);
    if (summary === announcedSummary) return;
    announcedSummary = summary;
    const label = threadUndoLabel(appAtomRegistry.get(primaryServerKeybindingsAtom), m);
    announce(m(msg`${{ summary }}, ${{ label }}`), "thread-undo-notice");
  });
}

let liveUndos: UndoOptions[] = [];
let expiry: ReturnType<typeof setTimeout> | undefined;
// A new notice owns mod+z even inside a text field, until the user presses
// another key or edits text. After that, mod+z is the field's own undo again.
let shortcutClaimed = false;
// The claim normally needs the notice on screen. Actions that started before a command closed the
// sidebar sheet keep it; a later action ran with the sidebar already hidden.
let sheetClosedAt = 0;

function scheduleExpiry() {
  clearTimeout(expiry);
  expiry = setTimeout(() => {
    const expired = liveUndos;
    liveUndos = [];
    for (const { claim, commit } of expired) {
      claim.finish();
      commit?.();
    }
    refreshNotice();
  }, 5_000);
}

function refreshNotice() {
  const stale = liveUndos.filter(({ claim }) => !claim.isCurrent());
  liveUndos = liveUndos.filter((entry) => !stale.includes(entry));
  for (const entry of stale) entry.commit?.();
  liveUndos.sort((a, b) => a.claim.sequence - b.claim.sequence);
  const latest = liveUndos.at(-1);
  if (!latest) {
    clearTimeout(expiry);
    setNotice(null);
    return;
  }
  const group: UndoOptions[] = [];
  for (let index = liveUndos.length - 1; index >= 0; index--) {
    const entry = liveUndos[index]!;
    if (entry.action !== latest.action) break;
    group.push(entry);
  }
  setNotice({
    action: latest.action,
    count: group.length,
    sequence: Math.max(...group.map(({ claim }) => claim.sequence)),
    undo: async () => {
      const current = group.filter((entry) => liveUndos.includes(entry) && entry.claim.isCurrent());
      if (current.length === 0) return;
      // Remove before awaiting to prevent repeated actions restoring a group twice.
      liveUndos = liveUndos.filter((entry) => !group.includes(entry));
      refreshNotice();
      let undone = 0;
      const refused: UndoOptions[] = [];
      await Promise.all(
        current.map(async (entry) => {
          const { undo, failureTitle, claim } = entry;
          const m = await getMessages();
          const reportFailure = (error: unknown) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: m(failureTitle),
                description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
              }),
            );
          };
          try {
            const result = await undo();
            if (result._tag === "Refused") {
              reportFailure(new Error(result.message));
              if (claim.isCurrent()) {
                refused.push(entry);
              } else {
                entry.commit?.();
              }
              return;
            }
            claim.finish();
            if (result._tag === "Success") undone++;
            else if (!isAtomCommandInterrupted(result)) {
              reportFailure(squashAtomCommandFailure(result));
            }
          } catch (error) {
            claim.finish();
            reportFailure(error);
          }
        }),
      );
      if (refused.length > 0) {
        const stillCurrent: UndoOptions[] = [];
        for (const entry of refused) {
          if (entry.claim.isCurrent()) {
            stillCurrent.push(entry);
          } else {
            entry.commit?.();
          }
        }
        if (stillCurrent.length > 0) {
          stillCurrent.reverse();
          liveUndos.push(...stillCurrent);
          refreshNotice();
          scheduleExpiry();
        }
      }
      // Failures already raise a toast, so only what was actually restored is spoken.
      if (undone > 0) {
        announce((await getMessages())(UNDONE[latest.action]({ count: undone })));
      }
    },
  });
}

ThreadUndo.subscribe(refreshNotice);

export function undoLatestThreadAction(): boolean {
  const notice = useThreadUndoNotice.getState().notice;
  if (!notice) return false;
  void notice.undo();
  return true;
}

/** Whether mod+z should undo the notice's actions even while a text field is focused. */
export function threadUndoClaimsShortcut(sidebarVisible: boolean): boolean {
  const notice = useThreadUndoNotice.getState().notice;
  return shortcutClaimed && notice !== null && (sidebarVisible || notice.sequence < sheetClosedAt);
}

/** Called when a command closes the sidebar sheet, and the notice with it. */
export function keepThreadUndoShortcut() {
  sheetClosedAt = ThreadUndo.nextSequence();
}

/** Called on any other keypress or text edit; hands mod+z back to text fields. */
export function releaseThreadUndoShortcut() {
  shortcutClaimed = false;
  sheetClosedAt = 0;
}

/** Shows one compact confirmation for the currently undoable thread actions. */
export function showThreadUndoNotice(options: UndoOptions) {
  if (!options.claim.isCurrent()) return;
  liveUndos.push(options);
  shortcutClaimed = true;
  refreshNotice();
  scheduleExpiry();
}
