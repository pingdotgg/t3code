// @effect-diagnostics globalDate:off - Pure view helpers format host ISO times for React render, outside an Effect runtime.
import {
  KinChatError,
  KinMemoryRulesChanged,
  KinMemoryRulesPairAgain,
  KinMemoryRulesTooLarge,
  kinWhenFormat,
  type KinMemoryRules,
  type KinMemorySaveRulesInput,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { squashAtomCommandFailure, type AtomCommandResult } from "../state/runtime.ts";
import { kinFailure, kinPersonWords } from "./kinAnswers.ts";
import { KIN_DEVICE_COPY, type KinDevice } from "./kinDevice.ts";
import { kinNow } from "./kinNow.ts";

/** The host refuses a rulebook above this, in UTF-8 bytes. */
export const KIN_RULES_MAX_BYTES = 256 * 1024;

/** The owner's standing rules, the same words on web and phone. */
export const KIN_RULES_COPY = {
  title: "Standing rules",
  purpose:
    "What every agent in your company follows, in every chat and task. Only you and your co-owners see them.",
  /** Above the list while there are no rules yet. */
  empty:
    "Standing rules tell every agent how your company works. Add your first, or start from an example.",
  // Said as a hint, so an empty field never reads as one already written.
  placeholder: "For example, ask me before agreeing a price with a client.",
  add: "Add rule",
  /** The field a rule is written in. */
  field: "Rule",
  edit: (rule: string) => `Edit rule: ${rule}`,
  /** The field's ×: the edit goes, the rule stays as it was. */
  discardEdit: "Discard this edit",
  remove: "Remove rule",
  /** A rule added since the last save: its × takes it out again. */
  drop: (rule: string) => `Take out new rule: ${rule}`,
  examples: "Examples",
  addExample: (rule: string) => `Add example: ${rule}`,
  search: "Search rules",
  all: (count: number) =>
    count === 1 ? "1 rule. That's everything." : `${count} rules. That's everything.`,
  matching: (shown: number, count: number) => `${shown} of ${count} rules match`,
  noMatch: "No rule has those words.",
  loading: "Loading your standing rules",
  save: "Save rules",
  saving: "Saving…",
  unsaved: "Unsaved changes",
  saved: "Saved. Your agents follow these from their next reply.",
  /** After withdrawing every rule: there are no "these" any more. */
  savedEmpty: "Saved. Your agents follow no standing rules from their next reply.",
  changedBy: (when: string, by: string | null) =>
    by === null ? `Changed ${when}` : `Changed ${when} by ${by}`,
  tooLarge: (over: string, limit: string) =>
    `These rules are ${over} over the ${limit} limit. Shorten them to save.`,
  /** Saving empty rules withdraws every rule, so it is asked once. */
  withdraw: {
    title: "Withdraw all standing rules?",
    detail: "Your agents won't follow any standing rules from their next reply.",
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
    /** Save, once the current rules show: it replaces rules someone else just wrote. */
    replace: {
      title: "Replace the current rules with your text?",
      detail: (who: string) => `${who}. Your text takes their place.`,
      action: "Replace rules",
    },
    discard: "Use current rules",
    discardDetail: "Your text is replaced with the current rules.",
    emptyCurrent: "There are no standing rules now.",
  },
  refused:
    "Only the company's owner and co-owners can change standing rules, from their own signed-in device.",
  device: "This device isn't allowed to open standing rules.",
  /** A device paired before the host recorded how, which the host asks to be paired again. */
  pairAgain: (device: KinDevice) =>
    `This ${device} was paired before Avalon Flow recorded how, so it can't open standing rules. ${KIN_DEVICE_COPY.pairAgain}`,
  /** Rules that arrived from outside larger than Kin shows: the owner may replace them unseen. */
  replace: {
    title: "These rules are too large to show",
    detail: (over: string, limit: string) =>
      `The standing rules in your memory repository are ${over} over the ${limit} limit, so Avalon Flow can't show them. Your agents can't work until they're replaced. Write shorter rules below to replace them, or shorten them in the repository.`,
    editor: "Replacement rules",
    action: "Replace rules",
    confirmTitle: "Replace rules you can't see?",
    confirmDetail:
      "Every current standing rule is replaced with what you wrote, and Avalon Flow can't show you the current ones first.",
  },
  disabled: "Avalon Flow is turned off on this computer, so standing rules can't be changed.",
  unavailable: "Avalon Flow can't reach your memory repository right now.",
  loadFailed: "Couldn't load your standing rules.",
  saveFailed: "Couldn't save your rules. Your text is kept.",
  ownerOnly: "Only owners can open this",
  ownerOnlyDetail: "Standing rules are shown to the company's owner and co-owners.",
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

const isPairAgain = Schema.is(KinMemoryRulesPairAgain);
const isTooLarge = Schema.is(KinMemoryRulesTooLarge);

/** What a read answered: the rules, or rules too large to show, at their revision. */
export type KinRulesRead = KinMemoryRules | KinMemoryRulesTooLarge;

/** The read the page works from, or null while there is none: still loading, or failed otherwise. */
export function kinRulesRead(
  result: AsyncResult.AsyncResult<KinMemoryRules, unknown>,
): KinRulesRead | null {
  if (AsyncResult.isSuccess(result)) return result.value;
  const held = Option.getOrNull(AsyncResult.value(result));
  if (held !== null) return held;
  if (!AsyncResult.isFailure(result)) return null;
  const cause = squashAtomCommandFailure(result);
  return isTooLarge(cause) ? cause : null;
}

/** "44 KiB over the 256 KiB limit", from the host's own figures. */
const overOf = (refusal: KinMemoryRulesTooLarge) =>
  KIN_RULES_COPY.replace.detail(
    kib(Math.max(1, refusal.sizeBytes - refusal.maxBytes)),
    kib(refusal.maxBytes),
  );

/** The host's answer to a rules read or save, in the owner's words. */
export function kinRulesProblem(cause: unknown, what: string, device: KinDevice): KinRulesProblem {
  if (isPairAgain(cause))
    return {
      kind: "pair_again",
      text: kinPersonWords(cause.message.trim())
        ? cause.message.trim()
        : KIN_RULES_COPY.pairAgain(device),
      retry: false,
    };
  if (isTooLarge(cause)) return { kind: "too_large", text: overOf(cause), retry: false };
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
  readonly saved: { readonly rules: KinMemoryRules; readonly over: KinRulesRead } | null;
  /** "Saved…", until the next keystroke. */
  readonly said: boolean;
  /** The rules as they are now, when a save found them changed since the draft began. */
  readonly changed: KinMemoryRules | null;
  /** A save found the rules too large to show, shown while the page's read is still `over`. */
  readonly oversize: {
    readonly refusal: KinMemoryRulesTooLarge;
    readonly over: KinRulesRead;
  } | null;
  readonly problem: KinRulesProblem | null;
}

export const KIN_RULES_NO_EDITS: KinRulesEdits = {
  draft: null,
  saving: false,
  saved: null,
  said: false,
  changed: null,
  oversize: null,
  problem: null,
};

const encoder = new TextEncoder();
/** UTF-8 bytes above the limit, or 0. Short text skips the count: a character is at most 3 bytes per UTF-16 unit. */
function kinRulesBytesOver(text: string, max: number): number {
  if (text.length * 3 <= max) return 0;
  return Math.max(0, encoder.encode(text).length - max);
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

/**
 * Who changed the rules, as the reader says it: "you" when the host's name for the change is the
 * signed-in person's own (the host writes the person's display name); the name when it can't tell.
 */
function changedByOf(rules: KinMemoryRules, me: string | null): string | null {
  const by = rules.changedBy?.trim() || null;
  if (by === null || me === null) return by;
  return by.toLocaleLowerCase() === me.trim().toLocaleLowerCase() ? "you" : by;
}

/** "Changed today 9:41 by Asha Rao", or null when the host doesn't know. */
function changedLine(rules: KinMemoryRules, now: Date, me: string | null): string | null {
  const at = parsed(rules.changedAt);
  return at === null
    ? null
    : KIN_RULES_COPY.changedBy(changedWhen(at, now), changedByOf(rules, me));
}

export interface KinRulesView {
  /** The rules as the host holds them, as far as this screen knows. */
  readonly held: KinMemoryRules;
  /** What the editor shows. */
  readonly text: string;
  /** The rules in `text`, one per row. */
  readonly rows: ReadonlyArray<KinRuleRow>;
  /** Examples to add from, while no rule is saved; those already added are left out. */
  readonly examples: ReadonlyArray<string>;
  /** Whether the list is long enough to search. */
  readonly searchable: boolean;
  /** No rules yet: the page says what they are for. */
  readonly empty: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  /** "Changed today 9:41 by Asha Rao". */
  readonly facts: ReadonlyArray<string>;
  /** "Unsaved changes", "Saving…" or "Saved…", for the line beside Save. */
  readonly status: string | null;
  /** Set while the text is above the limit; Save waits. */
  readonly tooLarge: string | null;
  readonly canSave: boolean;
  /** The question Save asks first: replacing rules the owner can't see, withdrawing every rule, or replacing rules someone just changed. */
  readonly ask: { readonly title: string; readonly detail: string; readonly action: string } | null;
  /** The rules are too large to show: the editor writes their replacement. */
  readonly replacing: { readonly title: string; readonly detail: string } | null;
  /** The editor's name: the rules, the owner's text beside changed ones, or their replacement. */
  readonly editorLabel: string;
  readonly saveLabel: string;
  /** The current rules, beside the owner's text, after a save found them changed. */
  readonly changed: {
    readonly text: string;
    /** "Asha Rao changed them today 9:41". */
    readonly who: string;
  } | null;
  readonly problem: KinRulesProblem | null;
}

// A rulebook holding only headings ("# Rules") says nothing an agent follows: it reads as empty.
const isBlank = (text: string) => text.replace(/^#+[^\n]*$/gm, "").trim() === "";
/** What the editor shows for rules: nothing at all for an empty rulebook, so the examples show. */
const shownText = (text: string) => (isBlank(text) ? "" : text);

/** Examples offered while a company has no saved rules; one tap adds one as a new rule. */
export const KIN_RULES_EXAMPLES: ReadonlyArray<string> = [
  "Ask me before agreeing a price with a client.",
  "Reply to clients within one working day.",
  "Never pay a bill over a set amount without my confirmation.",
  "Write to clients in English, with prices in their own currency.",
];

/** Past this many rules the list gets a search; fewer read at a glance. */
export const KIN_RULES_SEARCH_FROM = 20;

/** One rule as the list shows it: one line of the rules text, without its list mark. */
export interface KinRuleRow {
  /** Its line in the rules text, which an edit or removal names. */
  readonly line: number;
  readonly text: string;
  /** Not in the saved rules: added since, so it shows a × until it is saved. */
  readonly fresh: boolean;
}

const RULE_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^\s*#/;
const ruleOf = (line: string) => line.replace(RULE_MARK, "").trim();
/** A rule is one line: what is typed or pasted across lines joins with spaces. */
export const kinRuleText = (rule: string) => rule.replace(/\s+/g, " ").trim();
const oneLine = kinRuleText;

const kinRuleTexts = (text: string) =>
  text
    .split("\n")
    .filter((line) => !HEADING.test(line))
    .map(ruleOf)
    .filter((rule) => rule !== "");

/** Every rule in the text, one per line; headings and blank lines stay in the text, not the list. */
export function kinRuleRows(text: string, saved: string): ReadonlyArray<KinRuleRow> {
  const savedRules = new Set(kinRuleTexts(saved));
  return text.split("\n").flatMap((line, index) => {
    const rule = ruleOf(line);
    return rule === "" || HEADING.test(line)
      ? []
      : [{ line: index, text: rule, fresh: !savedRules.has(rule) }];
  });
}

/** The text with the rule on `line` changed to `rule`, its list mark kept; an emptied rule goes. */
export function kinRuleSet(text: string, line: number, rule: string): string {
  const next = oneLine(rule);
  if (next === "") return kinRuleRemove(text, line);
  const lines = text.split("\n");
  const was = lines[line];
  if (was === undefined) return text;
  lines[line] = `${RULE_MARK.exec(was)?.[0] ?? ""}${next}`;
  return lines.join("\n");
}

/** The text without the rule on `line`. */
export function kinRuleRemove(text: string, line: number): string {
  const lines = text.split("\n");
  if (lines[line] === undefined) return text;
  return lines.filter((_, index) => index !== line).join("\n");
}

/** The text with `rule` after the last one, marked as the last one is; nothing for an empty rule. */
export function kinRuleAdd(text: string, rule: string): string {
  const next = oneLine(rule);
  if (next === "") return text;
  const body = text.replace(/\s+$/, "");
  const last = body.split("\n").findLast((line) => ruleOf(line) !== "" && !HEADING.test(line));
  const mark = last === undefined ? "" : (RULE_MARK.exec(last)?.[0] ?? "");
  return `${body === "" ? "" : `${body}\n`}${mark}${next}\n`;
}

/** The rules a search shows: every typed word in the rule, in any case. */
export function kinRuleSearch(
  rows: ReadonlyArray<KinRuleRow>,
  query: string,
): ReadonlyArray<KinRuleRow> {
  const words = query
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
  if (words.length === 0) return rows;
  return rows.filter((row) => {
    const rule = row.text.toLocaleLowerCase();
    return words.every((word) => rule.includes(word));
  });
}

/** The rules a replacement starts from: nothing shown, at the revision the host named. */
const unseen = (refusal: KinMemoryRulesTooLarge): KinMemoryRules => ({
  text: "",
  revision: refusal.revision,
  changedAt: null,
  changedBy: null,
  lastSyncedAt: null,
});

export function kinRulesView(
  read: KinRulesRead,
  edits: KinRulesEdits,
  options: {
    /** The screen's minute clock, so "just now" moves on while the page sits. */
    readonly now?: Date;
    /** The signed-in person's display name, so their own change reads "you"; null when unknown. */
    readonly me?: string | null;
  } = {},
): KinRulesView {
  const now = options.now ?? kinNow();
  const me = options.me ?? null;
  const latest =
    edits.saved !== null && edits.saved.over === read
      ? edits.saved.rules
      : edits.oversize !== null && edits.oversize.over === read
        ? edits.oversize.refusal
        : read;
  const replacing = isTooLarge(latest) ? latest : null;
  const held = isTooLarge(latest) ? unseen(latest) : latest;
  const { draft } = edits;
  const text = draft?.text ?? shownText(held.text);
  const changed = edits.changed;
  // Against what a save would replace: after a stale answer, the owner may put the opened text back.
  const dirty =
    draft !== null &&
    (replacing !== null
      ? draft.text !== ""
      : draft.text !== shownText((changed ?? draft.from).text));
  const max = replacing?.maxBytes ?? KIN_RULES_MAX_BYTES;
  const over = dirty ? kinRulesBytesOver(text, max) : 0;
  // Who last changed an empty rulebook tells the owner nothing they can use.
  const changedFact = isBlank(held.text) ? null : changedLine(held, now, me);
  const facts = changedFact === null ? [] : [changedFact];
  const changedAt = changed === null ? null : parsed(changed.changedAt);
  const changedBy = changed === null ? null : changedByOf(changed, me);
  const canSave = dirty && !edits.saving && over === 0;
  // Measured against the rules a save would replace: the current ones once a save found them changed.
  const withdraws = dirty && isBlank(text) && !isBlank((changed ?? draft?.from ?? held).text);
  const by = changedBy === "you" ? "You" : (changedBy ?? "Someone");
  const who =
    changedAt === null ? `${by} changed them` : `${by} changed them ${changedWhen(changedAt, now)}`;
  const rows = kinRuleRows(text, held.text);
  const added = new Set(rows.map((row) => row.text));
  return {
    held,
    text,
    rows,
    examples:
      replacing === null && changed === null && isBlank(held.text)
        ? KIN_RULES_EXAMPLES.filter((rule) => !added.has(rule))
        : [],
    searchable: rows.length > KIN_RULES_SEARCH_FROM,
    empty: replacing === null && draft === null && isBlank(held.text),
    dirty,
    saving: edits.saving,
    facts,
    status: edits.saving
      ? KIN_RULES_COPY.saving
      : dirty
        ? KIN_RULES_COPY.unsaved
        : edits.said
          ? isBlank(held.text)
            ? KIN_RULES_COPY.savedEmpty
            : KIN_RULES_COPY.saved
          : null,
    tooLarge: over > 0 ? KIN_RULES_COPY.tooLarge(kib(over), kib(max)) : null,
    canSave,
    ask:
      replacing !== null
        ? {
            title: KIN_RULES_COPY.replace.confirmTitle,
            detail: KIN_RULES_COPY.replace.confirmDetail,
            action: KIN_RULES_COPY.replace.action,
          }
        : withdraws
          ? KIN_RULES_COPY.withdraw
          : changed !== null
            ? {
                title: KIN_RULES_COPY.stale.replace.title,
                detail: KIN_RULES_COPY.stale.replace.detail(who),
                action: KIN_RULES_COPY.stale.replace.action,
              }
            : null,
    replacing:
      replacing === null
        ? null
        : { title: KIN_RULES_COPY.replace.title, detail: overOf(replacing) },
    editorLabel:
      replacing !== null
        ? KIN_RULES_COPY.replace.editor
        : changed !== null
          ? KIN_RULES_COPY.stale.yours
          : KIN_RULES_COPY.title,
    saveLabel: replacing !== null ? KIN_RULES_COPY.replace.action : KIN_RULES_COPY.save,
    changed: changed === null ? null : { text: changed.text, who },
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
     * Sends the draft over the rules it began from, the current ones once a stale save showed
     * them, or the revision the host named for rules too large to show. "ask" while `view.ask`
     * waits for the owner's yes.
     */
    save: async (
      read: KinRulesRead,
      edits: KinRulesEdits,
      confirmed = false,
    ): Promise<"ask" | "sent" | "nothing"> => {
      const view = kinRulesView(read, edits);
      const { draft } = edits;
      if (draft === null || !view.canSave) return "nothing";
      if (view.ask !== null && !confirmed) return "ask";
      const text = isBlank(draft.text) ? "" : draft.text;
      const revision = (view.replacing !== null ? view.held : (edits.changed ?? draft.from))
        .revision;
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
          oversize: null,
        }));
        options.refresh();
        return "sent";
      }
      const cause = squashAtomCommandFailure(result);
      update((now) => ({
        ...now,
        saving: false,
        // Each says what the rules are now; the owner's next Save, not this one, goes over it.
        ...(isRulesChanged(cause)
          ? { changed: cause.current, oversize: null, problem: null }
          : isTooLarge(cause)
            ? { oversize: { refusal: cause, over: read }, changed: null, problem: null }
            : { problem: kinRulesProblem(cause, KIN_RULES_COPY.saveFailed, options.device) }),
      }));
      return "sent";
    },
    /** After a stale save: the owner gives up their text for the current rules. */
    takeCurrent: (read: KinRulesRead) => {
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
