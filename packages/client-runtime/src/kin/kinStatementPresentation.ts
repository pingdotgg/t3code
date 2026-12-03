import { kinFailureText } from "./kinAnswers.ts";
import {
  KIN_STATEMENT_CARD_ROWS,
  KIN_STATEMENT_PASSWORD_CARD,
  KinChatError,
  KIN_STATEMENT_REVIEW_CARD,
  KinStatementPasswordCard,
  KinStatementReviewCard,
  type EnvironmentId,
  type KinOrgId,
  type KinStatementApplyInput,
  type KinStatementRereadInput,
  type KinStatementRereadResult,
  type KinStatementResult,
  type KinStatementRowChoice,
  type KinStatementRowsInput,
  type KinStatementRowsResult,
  type KinStatementSection,
  type KinStatementSelectChange,
  type KinStatementSelectInput,
  type KinStatementSelection,
  type KinStatementTarget,
  type KinStatementUndoInput,
  type KinWidget,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { KIN_SEND_FAILED_TEXT } from "./kinDeferralPresentation.ts";

/**
 * A statement's two cards. The owner's ticks and picks live on the server, keyed to the review
 * they were made on, so Confirm applies them whole, rows this device never loaded included. A
 * tap shows at once and is sent in order; the server's reply is the card from then on.
 */

export interface KinStatementReviewView {
  readonly orgId: KinOrgId;
  readonly card: KinStatementReviewCard;
}
export interface KinStatementPasswordView {
  readonly orgId: KinOrgId;
  readonly card: KinStatementPasswordCard;
}

const isKinChatError = Schema.is(KinChatError);
const decodeReview = Schema.decodeUnknownOption(KinStatementReviewCard);
const decodePassword = Schema.decodeUnknownOption(KinStatementPasswordCard);

export function kinStatementReviewView(widget: KinWidget): KinStatementReviewView | null {
  if (widget.type !== KIN_STATEMENT_REVIEW_CARD) return null;
  const card = decodeReview(widget.state);
  return Option.isSome(card) ? { orgId: widget.orgId, card: card.value } : null;
}

export function kinStatementPasswordView(widget: KinWidget): KinStatementPasswordView | null {
  if (widget.type !== KIN_STATEMENT_PASSWORD_CARD) return null;
  const card = decodePassword(widget.state);
  return Option.isSome(card) ? { orgId: widget.orgId, card: card.value } : null;
}

type ReviewCard = KinStatementReviewCard;
type MatchedRow = ReviewCard["matched"][number];
type ChooseRow = ReviewCard["choose"][number];
type UnmatchedRow = ReviewCard["unmatched"][number];
export type { KinStatementRowChoice, KinStatementSelection };

/** A card from before selections were kept on the server starts from Kin's proposal. */
export const kinStatementSelectionOf = (card: ReviewCard): KinStatementSelection =>
  card.selection ?? {
    revision: 0,
    ticked: card.heldBack === undefined ? "all" : "none",
    except: [],
    picks: [],
    suggestions: false,
    actions: [],
  };

/** The newer of two copies of one card: a reply to a tap can arrive before the card's push. */
export const kinStatementNewer = (card: ReviewCard, reply: ReviewCard | null): ReviewCard =>
  reply !== null &&
  reply.hash === card.hash &&
  kinStatementSelectionOf(reply).revision > kinStatementSelectionOf(card).revision
    ? reply
    : card;

/** What a tap does, shown before the server answers; the server's reply then replaces it. */
export function kinStatementChange(
  selection: KinStatementSelection,
  change: KinStatementSelectChange,
  suggested?: (row: number) => KinStatementRowChoice | undefined,
): KinStatementSelection {
  switch (change._tag) {
    case "tick": {
      const except = selection.except.filter((row) => row !== change.row);
      return {
        ...selection,
        except: (selection.ticked === "all") === change.ticked ? except : [...except, change.row],
      };
    }
    case "tickAll":
      return { ...selection, ticked: change.ticked ? "all" : "none", except: [] };
    case "pick": {
      const picks = selection.picks.filter((one) => one.row !== change.row);
      return {
        ...selection,
        picks:
          change.option === null ? picks : [...picks, { row: change.row, option: change.option }],
      };
    }
    case "action":
      return {
        ...selection,
        actions: [
          ...selection.actions.filter((one) => one.row !== change.row),
          { row: change.row, action: change.action },
        ],
      };
    case "suggestions":
      return {
        ...selection,
        suggestions: true,
        actions: selection.actions.filter((one) => suggested?.(one.row) === "later"),
      };
  }
}

export const kinStatementTicked = (selection: KinStatementSelection, row: number) =>
  (selection.ticked === "all") !== selection.except.includes(row);

export const kinStatementPickOf = (selection: KinStatementSelection, row: number) =>
  selection.picks.find((one) => one.row === row)?.option;

export const kinStatementActionOf = (
  selection: KinStatementSelection,
  row: UnmatchedRow,
): KinStatementRowChoice =>
  selection.actions.find((one) => one.row === row.row)?.action ??
  (selection.suggestions ? row.suggestion : "later");

/** The other row an entry is already picked for: one entry answers one row. */
export function kinStatementTakenBy(
  rows: ReadonlyArray<ChooseRow>,
  selection: KinStatementSelection,
  row: number,
  target: KinStatementTarget,
): ChooseRow | undefined {
  return rows.find((other) => {
    if (other.row === row) return false;
    const picked = other.options[kinStatementPickOf(selection, other.row) ?? -1];
    return picked?.kind === target.kind && picked.key === target.key;
  });
}

/** How many rows a section has, loaded or not. */
export const kinStatementTotal = (card: ReviewCard, section: KinStatementSection) =>
  card.counts?.[section] ?? card[section].length;

/** Unmatched rows shown where Kin suggests something other than what the card now says; never a recorded one. */
export const kinStatementOpenSuggestions = (
  rows: ReadonlyArray<UnmatchedRow>,
  selection: KinStatementSelection,
) =>
  rows.filter(
    (one) =>
      one.recorded === undefined &&
      one.suggestion !== "later" &&
      kinStatementActionOf(selection, one) !== one.suggestion,
  ).length;

/** Whether "Use Kin's suggestions" still changes anything, rows not loaded yet included. */
export const kinStatementSuggestionsLeft = (
  card: ReviewCard,
  rows: ReadonlyArray<UnmatchedRow>,
  selection: KinStatementSelection,
) =>
  kinStatementOpenSuggestions(rows, selection) > 0 ||
  (!selection.suggestions && kinStatementTotal(card, "unmatched") > rows.length);

type Loaded = {
  readonly matched: ReadonlyArray<MatchedRow>;
  readonly choose: ReadonlyArray<ChooseRow>;
  readonly unmatched: ReadonlyArray<UnmatchedRow>;
};

/** What one device holds of a review card: taps not answered yet, the last reply, more rows. */
export interface KinStatementLocal {
  readonly hash: string;
  readonly reply: ReviewCard | null;
  readonly queued: ReadonlyArray<KinStatementSelectChange>;
  readonly more: Loaded;
}

export const kinStatementLocal = (hash: string): KinStatementLocal => ({
  hash,
  reply: null,
  queued: [],
  more: { matched: [], choose: [], unmatched: [] },
});

/**
 * The card as this device shows it. Every change is absolute (tick this row, pick that), so one
 * applied both by a push and by the queue lands the same; a new read starts over.
 */
export function kinStatementShown(card: ReviewCard, held: KinStatementLocal) {
  const local = held.hash === card.hash ? held : kinStatementLocal(card.hash);
  const shown = kinStatementNewer(card, local.reply);
  const rows: Loaded = {
    matched: [...shown.matched, ...local.more.matched],
    choose: [...shown.choose, ...local.more.choose],
    unmatched: [...shown.unmatched, ...local.more.unmatched],
  };
  const suggested = (row: number) => rows.unmatched.find((one) => one.row === row)?.suggestion;
  const selection = local.queued.reduce(
    (sum, change) => kinStatementChange(sum, change, suggested),
    kinStatementSelectionOf(shown),
  );
  return { card: shown, rows, selection, sending: local.queued.length > 0 };
}

export const kinStatementQueue = (
  local: KinStatementLocal,
  hash: string,
  change: KinStatementSelectChange,
): KinStatementLocal => {
  const held = local.hash === hash ? local : kinStatementLocal(hash);
  return { ...held, queued: [...held.queued, change] };
};

/** The server answered the oldest tap: its card, or nothing when it refused. */
export const kinStatementAnswered = (
  local: KinStatementLocal,
  hash: string,
  reply: ReviewCard | null,
): KinStatementLocal =>
  local.hash !== hash
    ? local
    : {
        ...local,
        queued: local.queued.slice(1),
        reply:
          reply !== null && kinStatementNewer(reply, local.reply) === reply ? reply : local.reply,
      };

export const kinStatementLoaded = (
  local: KinStatementLocal,
  hash: string,
  page: KinStatementRowsResult,
): KinStatementLocal => {
  const held = local.hash === hash ? local : kinStatementLocal(hash);
  return {
    ...held,
    more: {
      matched: [...held.more.matched, ...page.matched],
      choose: [...held.more.choose, ...page.choose],
      unmatched: [...held.more.unmatched, ...page.unmatched],
    },
  };
};

/** The apply request for the selection as the owner last saw it. */
export const kinStatementApplyInput = (
  view: KinStatementReviewView,
  selection: KinStatementSelection,
): KinStatementApplyInput => ({
  orgId: view.orgId,
  statementId: view.card.statementId,
  hash: view.card.hash,
  revision: selection.revision,
});

/** The next page of a section, after the rows this device has. */
const kinStatementRowsInput = (
  view: KinStatementReviewView,
  section: KinStatementSection,
  offset: number,
): KinStatementRowsInput => ({
  orgId: view.orgId,
  statementId: view.card.statementId,
  hash: view.card.hash,
  section,
  offset,
  limit: KIN_STATEMENT_CARD_ROWS,
});

/**
 * How many rows Confirm records, and its label: "Confirm all 14" while every match is ticked.
 * Always the server's count: while a tap is on its way, Confirm waits rather than guess.
 */
export function kinStatementConfirm(card: ReviewCard): {
  readonly count: number;
  readonly label: string;
} {
  const selection = kinStatementSelectionOf(card);
  // A card from before counts were kept carries every row, so its own lists count it.
  const chosen = card.chosen ?? {
    matched: card.matched.filter((one) => kinStatementTicked(selection, one.row)).length,
    choose: card.choose.filter((one) => kinStatementPickOf(selection, one.row) !== undefined)
      .length,
    unmatched: card.unmatched.filter((one) => kinStatementActionOf(selection, one) !== "later")
      .length,
  };
  const count = chosen.matched + chosen.choose + chosen.unmatched;
  return {
    count,
    label:
      count === 0
        ? "Nothing to confirm"
        : kinStatementAllTicked(card, selection)
          ? `Confirm all ${count}`
          : `Confirm ${count}`,
  };
}

/** Matched rows ticked now: what "Tick all" and "Untick all" decide between. */
export const kinStatementAllTicked = (card: ReviewCard, selection: KinStatementSelection) =>
  selection.ticked === "all" &&
  selection.except.length === 0 &&
  kinStatementTotal(card, "matched") > 0;

export const KIN_STATEMENT_ACTION_LABELS: Record<KinStatementRowChoice, string> = {
  expense: "Expense",
  transfer: "Transfer",
  ignore: "Ignore",
  later: "Later",
};
/** The line under an unmatched row: what its new expense says, or what Kin suggests and why. */
export function kinStatementRowNote(
  row: KinStatementReviewCard["unmatched"][number],
  action: KinStatementRowChoice,
): string | null {
  const expense = [row.vendor, row.category].filter((part) => part !== undefined).join(", ");
  if (action === "expense") return expense === "" ? null : expense;
  if (row.suggestion !== "later" && action !== row.suggestion) {
    const what = KIN_STATEMENT_ACTION_LABELS[row.suggestion].toLowerCase();
    const detail = row.suggestion === "expense" ? expense : (row.why ?? "");
    return detail === ""
      ? `Avalon Flow suggests ${what}`
      : `Avalon Flow suggests ${what}: ${detail}`;
  }
  return row.why ?? null;
}

/** The actions a row offers: money in is never a new expense. */
export const kinStatementActionsFor = (
  row: KinStatementReviewCard["unmatched"][number],
): ReadonlyArray<KinStatementRowChoice> =>
  row.direction === "debit"
    ? ["expense", "transfer", "ignore", "later"]
    : ["transfer", "ignore", "later"];

export type KinStatementSectionId = KinStatementSection;
export const KIN_STATEMENT_SECTION_TITLES: Record<KinStatementSectionId, string> = {
  matched: "Matched",
  choose: "Pick a match",
  unmatched: "Not matched",
};
/** Rows a section shows at once; the rest arrive a page at a time, never all 300 in one render. */
export const KIN_STATEMENT_PAGE = 25;

/**
 * The sections a card shows, with what needs the owner open first. An applied or replaced card
 * shows what it says, not rows to decide again.
 */
export function kinStatementSections(card: KinStatementReviewCard): ReadonlyArray<{
  readonly id: KinStatementSectionId;
  readonly count: number;
  readonly openAtFirst: boolean;
}> {
  if (card.status === "applied" || card.status === "replaced") return [];
  const sections = (["matched", "choose", "unmatched"] as const)
    .map((id) => ({ id, count: kinStatementTotal(card, id) }))
    .filter((one) => one.count > 0);
  const total = sections.reduce((sum, one) => sum + one.count, 0);
  return sections.map((one) => ({
    ...one,
    // A short card is read whole; a long one opens only where the owner must decide.
    openAtFirst: total <= 8 || one.id === "choose",
  }));
}

export const kinStatementTargetLine = (target: KinStatementTarget, shared?: string | null) =>
  target.note === undefined || target.note === shared
    ? target.label
    : `${target.label}, ${target.note.charAt(0).toLowerCase()}${target.note.slice(1)}`;

/**
 * The note every option of a row carries, such as open invoices offered for money nothing
 * matched: said once above the options, and left off each.
 */
export function kinStatementSharedNote(options: ReadonlyArray<KinStatementTarget>): string | null {
  const note = options[0]?.note;
  return options.length > 1 && note !== undefined && options.every((one) => one.note === note)
    ? note
    : null;
}

export function kinStatementStatusLines(card: KinStatementReviewCard): ReadonlyArray<string> {
  switch (card.status) {
    case "applied":
      return card.result ?? [];
    case "undone":
      return (
        card.result ?? [
          "Undone: nothing from this statement is recorded. Confirm again when it's right.",
        ]
      );
    case "replaced":
      return ["Avalon Flow read this statement again: its newer card replaces this one."];
    case "open":
      return [];
  }
}

/** Undo for the rows this statement recorded before a fresh read, there until the next confirm. */
export const kinStatementUndoLabel = (card: KinStatementReviewCard): string | null =>
  (card.status === "open" || card.status === "undone") && (card.recordedHere ?? 0) > 0
    ? `Undo the ${card.recordedHere} row${card.recordedHere === 1 ? "" : "s"} recorded before`
    : null;

export const kinStatementPasswordLines = (
  card: KinStatementPasswordCard,
): ReadonlyArray<string> => {
  switch (card.status) {
    case "locked":
      return [
        `${card.fileName} is password-protected. The password goes to Avalon Flow only.`,
        ...(card.detail === undefined ? [] : [card.detail]),
      ];
    case "wrong":
      return ["That password didn't open it. Check it and send it again."];
    case "opened":
      return [
        `Opened ${card.fileName}. Its review card follows.`,
        ...(card.remembered === undefined
          ? []
          : [`Avalon Flow keeps the password for ${card.remembered}.`]),
      ];
    case "unreadable":
      return [card.detail ?? `Avalon Flow opened ${card.fileName} but couldn't read it.`];
    case "limit":
      return ["Too many wrong passwords for this file. Send the statement again to try once more."];
  }
};

export const kinStatementNeedsPassword = (card: KinStatementPasswordCard) =>
  card.status === "locked" || card.status === "wrong";

/** Why the server refused, in its own words, which statements write for the owner. */
/** What Read again led to, when the card itself doesn't change: a new card replaces this one. */
export const kinStatementRereadText = (status: KinStatementRereadResult["status"]): string | null =>
  status === "reading"
    ? "Your agent is reading its pages again; a fresh card follows."
    : status === "needs_password"
      ? "It's locked: its password card is in the chat."
      : status === "unreadable"
        ? "Avalon Flow couldn't read the file again. Nothing changed."
        : null;

export const kinStatementFailureText = (cause: unknown): string =>
  isKinChatError(cause) && cause.message.trim() !== ""
    ? cause.message.slice(0, 300)
    : kinFailureText(cause, KIN_SEND_FAILED_TEXT);

/** A bank statement's review card. */
export const KIN_STATEMENT_COPY = {
  undo: "Undo this statement",
  forgetPassword: "Forget the password",
  takeSuggestions: (rows?: number) =>
    rows === undefined
      ? "Use Avalon Flow's suggestions"
      : `Use Avalon Flow's suggestions for ${rows} ${rows === 1 ? "row" : "rows"}`,
  remember: "Remember for this account, so the next statement opens on its own",
  leftRows: "Rows you leave stay unexplained for later.",
} as const;

type KinStatementSend<I, A> = (value: {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}) => Promise<AsyncResult.Success<A, unknown> | AsyncResult.Failure<A, unknown>>;

export type KinStatementPending = "apply" | "undo" | "reread" | null;

/**
 * What a review card's taps do, the same on every client: each app holds the state and draws it.
 * `pending` guards one apply, undo or reread at a time; a reply for an older hash is dropped.
 */
export function kinStatementReviewActions(options: {
  readonly review: KinStatementReviewView;
  readonly environmentId: EnvironmentId;
  readonly shown: ReturnType<typeof kinStatementShown>;
  readonly pending: KinStatementPending;
  readonly commands: {
    readonly select: KinStatementSend<KinStatementSelectInput, KinStatementResult>;
    readonly rows: KinStatementSend<KinStatementRowsInput, KinStatementRowsResult>;
    readonly apply: KinStatementSend<KinStatementApplyInput, KinStatementResult>;
    readonly undo: KinStatementSend<KinStatementUndoInput, KinStatementResult>;
    readonly reread: KinStatementSend<KinStatementRereadInput, KinStatementRereadResult>;
  };
  readonly set: {
    readonly local: (update: (prev: KinStatementLocal) => KinStatementLocal) => void;
    readonly failure: (text: string | null) => void;
    readonly pending: (pending: KinStatementPending) => void;
    readonly rereadNote: (text: string | null) => void;
  };
}) {
  const { review, environmentId, shown, pending, commands, set } = options;
  const { card, selection } = shown;
  const failed = (result: { readonly cause: Cause.Cause<unknown> }) =>
    set.failure(kinStatementFailureText(Cause.squash(result.cause)));
  const target = { orgId: review.orgId, statementId: card.statementId };

  const change = async (next: KinStatementSelectChange) => {
    const hash = card.hash;
    set.failure(null);
    set.local((prev) => kinStatementQueue(prev, hash, next));
    const result = await commands.select({
      environmentId,
      input: { ...target, hash, change: next },
    });
    const reply = Option.getOrNull(AsyncResult.value(result))?.card ?? null;
    set.local((prev) => kinStatementAnswered(prev, hash, reply));
    if (AsyncResult.isFailure(result)) failed(result);
  };
  /** True when a page arrived, so the section can say whether more is left. */
  const load = async (section: KinStatementSection) => {
    const hash = card.hash;
    const result = await commands.rows({
      environmentId,
      input: kinStatementRowsInput(review, section, shown.rows[section].length),
    });
    if (AsyncResult.isFailure(result)) {
      failed(result);
      return false;
    }
    const page = Option.getOrNull(AsyncResult.value(result));
    if (page !== null) set.local((prev) => kinStatementLoaded(prev, hash, page));
    return page !== null;
  };
  const send = async (what: "apply" | "undo") => {
    if (pending !== null) return;
    set.pending(what);
    set.failure(null);
    set.rereadNote(null);
    const result =
      what === "apply"
        ? await commands.apply({ environmentId, input: kinStatementApplyInput(review, selection) })
        : await commands.undo({ environmentId, input: target });
    set.pending(null);
    if (AsyncResult.isFailure(result)) failed(result);
  };
  const readAgain = async () => {
    if (pending !== null) return;
    set.pending("reread");
    set.failure(null);
    set.rereadNote(null);
    const result = await commands.reread({ environmentId, input: target });
    set.pending(null);
    if (AsyncResult.isFailure(result)) {
      failed(result);
      return;
    }
    const answer = Option.getOrNull(AsyncResult.value(result));
    if (answer !== null) set.rereadNote(kinStatementRereadText(answer.status));
  };
  return { change, load, send, readAgain };
}
