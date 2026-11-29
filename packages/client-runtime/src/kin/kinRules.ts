// @effect-diagnostics globalDate:off - Pure view helpers format host ISO times for React render, outside an Effect runtime.
import {
  KinChatError,
  KinMemoryRulesChanged,
  kinWhenFormat,
  type KinMemoryRules,
  type KinMemorySaveRulesInput,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { squashAtomCommandFailure, type AtomCommandResult } from "../state/runtime.ts";
import { kinFailure } from "./kinAnswers.ts";
import { KIN_DEVICE_COPY, type KinDevice } from "./kinDevice.ts";
import { kinAgo } from "./kinGitHub.ts";
import { kinNow } from "./kinNow.ts";

/** The host refuses a rulebook above this, in UTF-8 bytes. */
export const KIN_RULES_MAX_BYTES = 256 * 1024;

/** The owner's standing rules, the same words on web and phone. */
export const KIN_RULES_COPY = {
  title: "Standing rules",
  purpose: "What every agent in your company follows, in every chat and task. Only you see them.",
  /** Above the editor while there are no rules yet. */
  empty:
    "Standing rules tell every agent how your company works. Write the first ones below, in plain words.",
  placeholder: "For example: Ask me before agreeing a price with a client.",
  loading: "Loading your standing rules",
  save: "Save rules",
  saving: "Saving…",
  unsaved: "Unsaved changes",
  saved: "Saved. Your agents follow these from their next turn.",
  changedBy: (when: string, by: string | null) =>
    by === null ? `Changed ${when}` : `Changed ${when} by ${by}`,
  checked: (ago: string) => `Kin checked your memory repository ${ago}`,
  tooLarge: (over: string) =>
    `These rules are ${over} over the 256 KiB limit. Shorten them to save.`,
  /** Saving empty rules withdraws every rule, so it is asked once. */
  withdraw: {
    title: "Withdraw all standing rules?",
    detail: "Your agents won't follow any standing rules from their next turn.",
    action: "Withdraw rules",
  },
  /** A save found the rules changed since the owner opened them. */
  stale: {
    title: "These rules changed since you opened them",
    detail: (who: string) =>
      `${who}. Your text is kept below: copy what you need, then save to replace these with yours.`,
    /** The editor's heading while the current rules show above it. */
    yours: "Your text",
    current: "Current rules",
    copy: "Copy current rules",
    copied: "Copied",
    discard: "Use current rules",
    discardDetail: "Your text is replaced with the current rules.",
    emptyCurrent: "There are no standing rules now.",
  },
  refused: "Only the company's owner can change standing rules, from their own signed-in device.",
  device: "This device isn't allowed to open standing rules.",
  /** A device paired before the host recorded how, which the host asks to be paired again. */
  pairAgain: (device: KinDevice) =>
    `This ${device} was paired before Kin recorded how, so it can't open standing rules. ${KIN_DEVICE_COPY.pairAgain}`,
  /** Rules that arrived from outside larger than Kin shows. */
  tooLargeToShow: (over: string) =>
    `The standing rules in your memory repository are ${over} over the 256 KiB limit, so Kin can't show them. Shorten them in the repository, then open them here again.`,
  disabled: "Kin is turned off on this computer, so standing rules can't be changed.",
  unavailable: "Kin can't reach your memory repository right now.",
  loadFailed: "Couldn't load your standing rules.",
  saveFailed: "Couldn't save your rules. Your text is kept.",
  ownerOnly: "Only the owner can open this",
  ownerOnlyDetail: "Standing rules are shown to the person who owns this company.",
} as const;

/** Why the rules couldn't be read or saved, and whether another go could help. */
export interface KinRulesProblem {
  readonly kind:
    | "refused"
    | "pair_again"
    | "too_large"
    | "disabled"
    | "unavailable"
    | "invalid"
    | "offline";
  readonly text: string;
  readonly retry: boolean;
}

const isChatError = Schema.is(KinChatError);
const isRulesChanged = Schema.is(KinMemoryRulesChanged);

/**
 * PLACEHOLDER for the two typed refusals the server's fix round adds (a device to pair again, and
 * rules from outside too large to show, with their size and bound in bytes). The dispatcher swaps
 * these for the contract's schemas at the join; nothing else in the clients reads them.
 */
const KIN_RULES_PENDING_REFUSAL = {
  pairAgain: "KinMemoryRulesPairAgain",
  tooLargeToShow: "KinMemoryRulesTooLarge",
} as const;
const pendingRefusal = (cause: unknown) => {
  if (typeof cause !== "object" || cause === null || !("_tag" in cause)) return null;
  if (cause._tag === KIN_RULES_PENDING_REFUSAL.pairAgain) return { _tag: "pairAgain" } as const;
  if (cause._tag !== KIN_RULES_PENDING_REFUSAL.tooLargeToShow) return null;
  const { size, bound } = cause as { readonly size?: unknown; readonly bound?: unknown };
  return {
    _tag: "tooLargeToShow",
    over: typeof size === "number" && typeof bound === "number" ? Math.max(1, size - bound) : null,
  } as const;
};

/** The host's answer to a rules read or save, in the owner's words. */
export function kinRulesProblem(cause: unknown, what: string, device: KinDevice): KinRulesProblem {
  const pending = pendingRefusal(cause);
  if (pending?._tag === "pairAgain")
    return { kind: "pair_again", text: KIN_RULES_COPY.pairAgain(device), retry: false };
  if (pending?._tag === "tooLargeToShow")
    return {
      kind: "too_large",
      text: KIN_RULES_COPY.tooLargeToShow(pending.over === null ? "some" : kib(pending.over)),
      retry: false,
    };
  if (isChatError(cause) && cause.reason === "disabled")
    return { kind: "disabled", text: KIN_RULES_COPY.disabled, retry: false };
  if (isChatError(cause) && cause.reason === "unavailable")
    return { kind: "unavailable", text: KIN_RULES_COPY.unavailable, retry: true };
  const failure = kinFailure(cause, what, {
    refused: KIN_RULES_COPY.refused,
    device: KIN_RULES_COPY.device,
  });
  return {
    kind:
      isChatError(cause) && cause.reason === "limit"
        ? "too_large"
        : failure.kind === "refused"
          ? "refused"
          : failure.kind === "offline"
            ? "offline"
            : failure.kind === "busy"
              ? "unavailable"
              : "invalid",
    text: failure.text,
    retry: failure.retry,
  };
}

/** The owner's work on the rules over what the host last said they are. */
export interface KinRulesEdits {
  /** The owner's text and the rules it was started from; null while nothing is typed. */
  readonly draft: { readonly text: string; readonly from: KinMemoryRules } | null;
  readonly saving: boolean;
  /** The host's answer to the last save, shown until a read after it arrives. */
  readonly saved: { readonly rules: KinMemoryRules; readonly over: KinMemoryRules } | null;
  /** "Saved…", until the next keystroke. */
  readonly said: boolean;
  /** The rules as they are now, when a save found them changed since the draft began. */
  readonly changed: KinMemoryRules | null;
  readonly problem: KinRulesProblem | null;
}

export const KIN_RULES_NO_EDITS: KinRulesEdits = {
  draft: null,
  saving: false,
  saved: null,
  said: false,
  changed: null,
  problem: null,
};

const encoder = new TextEncoder();
/** UTF-8 bytes above the limit, or 0. Short text skips the count: a character is at most 3 bytes per UTF-16 unit. */
function kinRulesBytesOver(text: string): number {
  if (text.length * 3 <= KIN_RULES_MAX_BYTES) return 0;
  return Math.max(0, encoder.encode(text).length - KIN_RULES_MAX_BYTES);
}

const kib = (bytes: number) => {
  const value = bytes / 1024;
  return value < 10
    ? `${Math.max(0.1, Math.ceil(value * 10) / 10)} KiB`
    : `${Math.ceil(value)} KiB`;
};

const clockFormat = kinWhenFormat("time");
const dayFormat = kinWhenFormat("date");
const dayYearFormat = kinWhenFormat("dateYear");
const DAY_MS = 86_400_000;
const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** "today 9:41", "yesterday 18:02", "9 Nov": as Docs says when a doc changed. */
function changedWhen(at: Date, now: Date): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  if (days === 0) return `today ${clockFormat.format(at)}`;
  if (days === -1) return `yesterday ${clockFormat.format(at)}`;
  return at.getFullYear() === now.getFullYear() ? dayFormat.format(at) : dayYearFormat.format(at);
}

const parsed = (iso: string | null) => {
  if (iso === null) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at;
};

/** "Changed today 9:41 by Asha Rao", or null when the host doesn't know. */
function changedLine(rules: KinMemoryRules, now: Date): string | null {
  const at = parsed(rules.changedAt);
  const by = rules.changedBy?.trim() || null;
  return at === null ? null : KIN_RULES_COPY.changedBy(changedWhen(at, now), by);
}

export interface KinRulesView {
  /** The rules as the host holds them, as far as this screen knows. */
  readonly held: KinMemoryRules;
  /** What the editor shows. */
  readonly text: string;
  /** No rules yet: the page says what they are for. */
  readonly empty: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  /** "Changed today 9:41 by Asha Rao", "Kin checked your memory repository 2 min ago". */
  readonly facts: ReadonlyArray<string>;
  /** "Unsaved changes", "Saving…" or "Saved…", for the line beside Save. */
  readonly status: string | null;
  /** Set while the text is above the limit; Save waits. */
  readonly tooLarge: string | null;
  readonly canSave: boolean;
  /** Saving this text withdraws every rule: ask first. */
  readonly withdraws: boolean;
  /** The current rules, beside the owner's text, after a save found them changed. */
  readonly changed: {
    readonly text: string;
    /** "Asha Rao changed them today 9:41". */
    readonly who: string;
  } | null;
  readonly problem: KinRulesProblem | null;
}

const isBlank = (text: string) => text.trim() === "";

export function kinRulesView(
  read: KinMemoryRules,
  edits: KinRulesEdits,
  now: Date = kinNow(),
): KinRulesView {
  const held = edits.saved !== null && edits.saved.over === read ? edits.saved.rules : read;
  const { draft } = edits;
  const text = draft?.text ?? held.text;
  const dirty = draft !== null && draft.text !== draft.from.text;
  const over = dirty ? kinRulesBytesOver(text) : 0;
  const synced = parsed(held.lastSyncedAt);
  const facts = [
    changedLine(held, now),
    synced === null ? null : KIN_RULES_COPY.checked(kinAgo(synced.getTime(), now.getTime())),
  ].filter((line) => line !== null);
  const changed = edits.changed;
  const changedAt = changed === null ? null : parsed(changed.changedAt);
  const changedBy = changed?.changedBy?.trim() || null;
  return {
    held,
    text,
    empty: draft === null && isBlank(held.text),
    dirty,
    saving: edits.saving,
    facts,
    status: edits.saving
      ? KIN_RULES_COPY.saving
      : dirty
        ? KIN_RULES_COPY.unsaved
        : edits.said
          ? KIN_RULES_COPY.saved
          : null,
    tooLarge: over > 0 ? KIN_RULES_COPY.tooLarge(kib(over)) : null,
    canSave: dirty && !edits.saving && over === 0,
    // Measured against the rules a save would replace: the current ones once a save found them changed.
    withdraws: dirty && isBlank(text) && !isBlank((changed ?? draft?.from ?? held).text),
    changed:
      changed === null
        ? null
        : {
            text: changed.text,
            who:
              changedAt === null
                ? changedBy === null
                  ? "Someone changed them"
                  : `${changedBy} changed them`
                : `${changedBy ?? "Someone"} changed them ${changedWhen(changedAt, now)}`,
          },
    problem: edits.problem,
  };
}

type Sent<A> = Promise<AtomCommandResult<A, unknown>>;

/**
 * Typing and saving the owner's rules. A draft is kept through every refresh, failure and stale
 * save; a stale save shows the current rules beside it, and only the owner's own Save sends again.
 */
export function createKinRulesEditor(options: {
  readonly orgId: KinOrgId;
  /** What this client runs on, for a refusal that names it. */
  readonly device: KinDevice;
  readonly save: (input: KinMemorySaveRulesInput) => Sent<KinMemoryRules>;
  readonly update: (change: (edits: KinRulesEdits) => KinRulesEdits) => void;
  readonly refresh: () => void;
}) {
  const { orgId, update } = options;
  return {
    /** A keystroke: the draft starts from the rules on screen and keeps that start. */
    type: (shown: KinMemoryRules, text: string) =>
      update((edits) => ({
        ...edits,
        draft: { text, from: edits.draft?.from ?? shown },
        said: false,
      })),
    /**
     * Sends the draft over the rules it began from, or over the current ones once a stale save
     * showed them. "ask" when the text withdraws every rule and the owner hasn't said yes.
     */
    save: async (
      read: KinMemoryRules,
      edits: KinRulesEdits,
      confirmed = false,
    ): Promise<"ask" | "sent" | "nothing"> => {
      const view = kinRulesView(read, edits);
      const { draft } = edits;
      if (draft === null || !view.canSave) return "nothing";
      if (view.withdraws && !confirmed) return "ask";
      const text = isBlank(draft.text) ? "" : draft.text;
      const revision = (edits.changed ?? draft.from).revision;
      update((now) => ({ ...now, saving: true, problem: null }));
      const result = await options.save({ orgId, text, revision });
      if (AsyncResult.isSuccess(result)) {
        update((now) => ({
          ...now,
          // Typing during the save stays a draft, now over what was saved.
          draft:
            now.draft === null || now.draft.text === draft.text
              ? null
              : { text: now.draft.text, from: result.value },
          saving: false,
          saved: { rules: result.value, over: read },
          said: true,
          changed: null,
        }));
        options.refresh();
        return "sent";
      }
      const cause = squashAtomCommandFailure(result);
      update((now) => ({
        ...now,
        saving: false,
        ...(isRulesChanged(cause)
          ? { changed: cause.current, problem: null }
          : { problem: kinRulesProblem(cause, KIN_RULES_COPY.saveFailed, options.device) }),
      }));
      return "sent";
    },
    /** After a stale save: the owner gives up their text for the current rules. */
    takeCurrent: (read: KinMemoryRules) => {
      update((edits) =>
        edits.changed === null
          ? edits
          : {
              ...edits,
              draft: null,
              saved: { rules: edits.changed, over: read },
              said: false,
              changed: null,
              problem: null,
            },
      );
      options.refresh();
    },
    dismissProblem: () => update((edits) => ({ ...edits, problem: null })),
  };
}

export type KinRulesEditor = ReturnType<typeof createKinRulesEditor>;
