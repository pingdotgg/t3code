import {
  decodeKinAskBlocks,
  formatKinWhen,
  KIN_ASK_BLOCKS_VERSION,
  KIN_ASK_SUBMIT_ACTION,
  kinOwnerLevel,
  type KinAskBlock,
  type KinAskButton,
  type KinAskSubmit,
  type KinAsksGetRpc,
  type KinChatError,
  type KinChoiceCardState,
  type KinMessage,
  type KinPersonAccess,
  type KinPersonId,
  type KinWidget,
  type KinWidgetsActInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { kinChoiceActInput, kinChoiceCardState } from "./kinChoicePresentation.ts";

/** Who looks at the card, as the session knows them; the host decides at the tap. */
export interface KinAskViewer {
  readonly personId: KinPersonId | null;
  readonly access: KinPersonAccess | null;
}

/**
 * Whom the card asks: named people, or anyone at the owner level when the tap comes.
 */
export type KinAskAddressee =
  | { readonly kind: "person"; readonly personIds: ReadonlyArray<KinPersonId> }
  | { readonly kind: "owner_level" };

export type KinAskShowView =
  | { readonly kind: "text"; readonly text: string; readonly heading: boolean }
  | {
      readonly kind: "figure";
      readonly name: string;
      readonly label: string;
      readonly value: string;
    }
  | {
      readonly kind: "table";
      readonly rows: ReadonlyArray<{
        readonly label: string;
        readonly value: string;
        readonly was: string | null;
      }>;
    }
  | {
      readonly kind: "file";
      readonly attachmentId: string;
      readonly name: string;
      readonly mimeType: string;
    }
  /** A block this build doesn't know: its plain words. */
  | { readonly kind: "fallback"; readonly text: string };

export type KinAskInputView =
  | {
      readonly kind: "value";
      readonly id: string;
      readonly label: string;
      /** The host's suggestion: what an untouched field submits. */
      readonly suggestion: string | null;
      readonly format: "text" | "amount" | "date" | "email" | "number";
    }
  | { readonly kind: "words"; readonly id: string; readonly label: string }
  | { readonly kind: "attach"; readonly id: string; readonly label: string }
  | { readonly kind: "fallback"; readonly text: string };

export interface KinAskButtonView {
  readonly id: string;
  readonly label: string;
  /** The one primary button; drawn first, the rest stay quiet. */
  readonly main: boolean;
  readonly does: "answer" | "submit" | "action";
  /** The host's facts line, drawn above the button so the button is read last. */
  readonly line: string | null;
  /** The host marks it as the owner's or co-owner's own tap. */
  readonly protected: boolean;
  /** Whether this viewer is offered the tap; the host refuses any other. */
  readonly mayTap: boolean;
}

interface KinAskWho {
  readonly addressedTo: KinAskAddressee;
  /** Whether this viewer is offered the card's taps at all. */
  readonly mayTap: boolean;
  /** Who answered, by name then; null while open or from a host that doesn't say. */
  readonly answeredBy: { readonly personId: KinPersonId; readonly name: string | null } | null;
  /** "Dispatch is told you answered.": who hears of an answer given outside the asking chat. */
  readonly told: string | null;
}

export type KinAskView =
  | (KinAskWho & {
      readonly kind: "blocks";
      readonly show: ReadonlyArray<KinAskShowView>;
      readonly ask: ReadonlyArray<KinAskInputView>;
      /** Main first, then the host's order. */
      readonly buttons: ReadonlyArray<KinAskButtonView>;
      /** The host's one status line, such as "Owner or co-owner". */
      readonly status: string | null;
      /** What was asked, kept for the card once it ends. */
      readonly question: string;
      /** An answer in words: the person's own, as the host took them. */
      readonly answerWords: string | null;
    })
  /** Draw the card's question, detail and options as before (`kinChoiceCardView`). */
  | (KinAskWho & { readonly kind: "legacy" });

/** What the card is, apart from who looks at it. */
export interface KinAskCard {
  readonly addressedTo: KinAskAddressee;
  /** Closed by the host: answered, dismissed, replaced or expired. */
  readonly closed: boolean;
}

/** Whom a card asks: the host's `addressedTo`, else (an older card) whom it awaits. */
const kinAskAddressee = (
  state: Pick<KinChoiceCardState, "addressedTo">,
  widget: Pick<KinWidget, "awaiting">,
): KinAskAddressee => {
  const to = state.addressedTo;
  if (to === undefined) return { kind: "person", personIds: widget.awaiting };
  return to.kind === "owner_level" ? to : { kind: "person", personIds: [to.personId] };
};

// Decoded, an unknown block has only `type` and `fallback`, so a field tells the known ones apart.
const showView = (block: KinAskBlock): KinAskShowView => {
  if ("text" in block) return { kind: "text", text: block.text, heading: block.heading === true };
  if ("rows" in block) {
    return {
      kind: "table",
      rows: block.rows.map((row) => ({ label: row.label, value: row.value, was: row.was ?? null })),
    };
  }
  if ("attachmentId" in block) {
    return {
      kind: "file",
      attachmentId: block.attachmentId,
      name: block.name,
      mimeType: block.mimeType,
    };
  }
  if ("name" in block) {
    return { kind: "figure", name: block.name, label: block.label, value: block.value };
  }
  return { kind: "fallback", text: block.fallback };
};

const inputView = (block: KinAskBlock): KinAskInputView => {
  if (!("id" in block)) return { kind: "fallback", text: block.fallback };
  if (block.type === "value") {
    return {
      kind: "value",
      id: block.id,
      label: block.label,
      suggestion: block.value ?? null,
      format: block.format ?? "text",
    };
  }
  return { kind: block.type, id: block.id, label: block.label };
};

const doesOf = (button: KinAskButton): KinAskButtonView["does"] =>
  typeof button.does === "string" ? button.does : "action";

/** Who hears of an answer, and how an ask's line in the asking chat ended: never the answer. */
const KIN_ASK_TOLD_COPY = {
  told: (to: string, name: string | null) =>
    `${to} is told ${name === null ? "you" : name} answered.`,
  answered: "Answered",
  withdrawn: "Withdrawn",
  replaced: "Replaced by a newer question",
  expired: (day: string) => `No answer by ${day}`,
  moot: "No longer needed",
  stale: "Nothing was done",
} as const;

function who(state: KinChoiceCardState, viewer: KinAskViewer, card: KinAskCard): KinAskWho {
  const open =
    !card.closed &&
    state.answer === null &&
    state.dismissed === undefined &&
    state.replaced !== true;
  const addressed =
    card.addressedTo.kind === "owner_level"
      ? kinOwnerLevel(viewer.access ?? undefined)
      : viewer.personId !== null && card.addressedTo.personIds.includes(viewer.personId);
  const answeredBy =
    state.decidedBy !== undefined
      ? { personId: state.decidedBy.personId, name: state.decidedBy.name }
      : state.answer === null
        ? null
        : { personId: state.answer.personId, name: null };
  const told =
    state.toldTo === undefined || answeredBy === null
      ? null
      : KIN_ASK_TOLD_COPY.told(
          state.toldTo,
          answeredBy.personId === viewer.personId ? null : answeredBy.name,
        );
  return { addressedTo: card.addressedTo, mayTap: open && addressed, answeredBy, told };
}

/** How a private ask ended, on its line in the asking chat; null while it is open. */
export function kinAskRefStatus(message: Pick<KinMessage, "askRef">): string | null {
  const ended = message.askRef?.ended;
  if (ended === undefined) return null;
  if (ended.stale === true) return KIN_ASK_TOLD_COPY.stale;
  if (ended.ending === "expired")
    return KIN_ASK_TOLD_COPY.expired(formatKinWhen(Date.parse(ended.at), "day", { zone: "UTC" }));
  return KIN_ASK_TOLD_COPY[ended.ending];
}

/** Whom an ask card asks, at its top, in the same words on web and phone. */
export const KIN_ASK_FOR_COPY = {
  forOwners: "For owner or co-owner",
  forPerson: (name: string) => `For ${name}`,
  forYou: "For you",
} as const;

/**
 * One card's view for web and phone alike: its blocks when this build draws them, else `legacy`
 * for the question and options. Only the host's words are drawn; the host decides every tap.
 */
export function kinAskView(
  state: KinChoiceCardState,
  viewer: KinAskViewer,
  card: KinAskCard,
): KinAskView {
  const asked = who(state, viewer, card);
  const blocks = state.blocks === undefined ? null : decodeKinAskBlocks(state.blocks);
  if (blocks === null || blocks.v > KIN_ASK_BLOCKS_VERSION) return { ...asked, kind: "legacy" };
  const marked = blocks.buttons.findIndex((button) => button.main === true);
  const main =
    marked !== -1 ? marked : blocks.buttons.findIndex((button) => doesOf(button) !== "action");
  const ownerLevel = kinOwnerLevel(viewer.access ?? undefined);
  const buttons = blocks.buttons.map((button, index): KinAskButtonView => ({
    id: button.id,
    label: button.label,
    main: index === main,
    does: doesOf(button),
    // A card posted before its default buttons carried their line keeps it on the option.
    line:
      button.line ??
      state.options.find((option) => option.optionId === button.id)?.action?.line ??
      null,
    protected: button.protected === true,
    mayTap: asked.mayTap && (button.protected !== true || ownerLevel),
  }));
  return {
    ...asked,
    kind: "blocks",
    show: blocks.show.map(showView),
    ask: blocks.ask.map(inputView),
    buttons: [...buttons.filter((button) => button.main), ...buttons.filter((b) => !b.main)],
    status: blocks.status?.text ?? null,
    question: oneLine(state.question),
    answerWords: state.answerWords?.trim() || null,
  };
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** An ended ask, in two lines: what was asked, and what came of it. */
export interface KinAskEndedView {
  readonly question: string;
  readonly outcome: string;
}

/**
 * The ended card's two lines. `settled` is what the choice card already knows: the chosen label
 * and whose it was, the host's outcome, and its closed line ("Withdrawn by Finance.").
 */
export function kinAskEnded(
  view: Extract<KinAskView, { kind: "blocks" }>,
  viewerPersonId: KinPersonId | null,
  settled: {
    readonly answer: { readonly label: string; readonly personId: KinPersonId } | null;
    readonly outcome: { readonly text: string; readonly refused: boolean } | null;
    readonly closedLine: string;
  },
): KinAskEndedView {
  const by =
    view.answeredBy ?? (settled.answer === null ? null : { ...settled.answer, name: null });
  const who = by === null ? null : by.personId === viewerPersonId ? "You" : (by.name ?? "Someone");
  const outcome =
    view.answerWords !== null && who !== null
      ? `${who} replied: “${view.answerWords}”`
      : settled.outcome?.refused === true
        ? settled.outcome.text
        : settled.answer !== null && who !== null
          ? [
              `${who} chose “${oneLine(settled.answer.label)}”.`,
              ...(settled.outcome === null || settled.outcome.text.trim() === settled.answer.label
                ? []
                : [settled.outcome.text.trim()]),
            ].join(" ")
          : settled.closedLine;
  return { question: view.question, outcome };
}

/** `kinAskView` for a card as it arrives; null for anything but a choice card. */
export function kinAskWidgetView(widget: KinWidget, viewer: KinAskViewer): KinAskView | null {
  const state = widget.type === "choice" ? kinChoiceCardState(widget) : null;
  return state === null
    ? null
    : kinAskView(state, viewer, {
        addressedTo: kinAskAddressee(state, widget),
        closed: widget.closedAt !== null,
      });
}

/** What the person typed or added, by input id: words for `value` and `words`, an id for `attach`. */
export type KinAskFilled = Readonly<Record<string, string>>;

/** What a fill card's submit sends: typed values, else the host's suggestion for untouched ones. */
function kinAskSubmit(
  ask: ReadonlyArray<KinAskInputView>,
  buttonId: string,
  filled: KinAskFilled,
): KinAskSubmit {
  const values: Record<string, string> = {};
  let words: string | undefined;
  let attachmentId: string | undefined;
  for (const input of ask) {
    if (input.kind === "fallback") continue;
    const typed = filled[input.id];
    if (input.kind === "value") {
      const value = typed ?? input.suggestion;
      if (value !== null) values[input.id] = value;
    } else if (typed !== undefined && typed.trim() !== "") {
      if (input.kind === "words") words = typed;
      else attachmentId = typed;
    }
  }
  return {
    button: buttonId,
    ...(Object.keys(values).length === 0 ? {} : { values }),
    ...(words === undefined ? {} : { words }),
    ...(attachmentId === undefined ? {} : { attachmentId }),
  };
}

/**
 * What a tap sends: an answer or an action is the card's `choose` with the button's id (the host
 * maps an action to its sealed plan); a submit sends what the ask blocks hold.
 */
export function kinAskTapInput(
  target: { readonly widgetId: KinWidget["widgetId"]; readonly revision: number },
  view: Extract<KinAskView, { kind: "blocks" }>,
  button: KinAskButtonView,
  filled: KinAskFilled,
  clientActionId: string,
): KinWidgetsActInput {
  if (button.does !== "submit") return kinChoiceActInput(target, button.id, clientActionId);
  return {
    widgetId: target.widgetId,
    revision: target.revision,
    actionId: KIN_ASK_SUBMIT_ACTION,
    value: kinAskSubmit(view.ask, button.id, filled),
    clientActionId,
  };
}

/** Where a group chat's ask line stands: the line for everyone, the card for the asked person. */
export type KinAskInPlace =
  | { readonly kind: "line" }
  | { readonly kind: "card"; readonly askId: string };

/** Only the asked person reads the card in place, and only from `kin.asks.get`. */
export function kinAskInPlace(
  message: Pick<KinMessage, "askRef">,
  viewer: Pick<KinAskViewer, "personId">,
): KinAskInPlace {
  const ref = message.askRef;
  // An owner-level ask is read from Waiting on you; its `personId` is only the card's home.
  if (
    ref === undefined ||
    "ownerLevel" in ref ||
    viewer.personId === null ||
    ref.personId !== viewer.personId
  ) {
    return { kind: "line" };
  }
  return { kind: "card", askId: ref.askId };
}

export type KinAsksGetResult = typeof KinAsksGetRpc.successSchema.Type;
export type KinAskInPlaceCard =
  | { readonly kind: "line" }
  | { readonly kind: "card"; readonly ask: KinAsksGetResult };

/** One in-place read: the card, or a line for an ask the host won't give this reader. */
export const readKinAskInPlace = <E, R>(read: Effect.Effect<KinAsksGetResult, E, R>) =>
  read.pipe(
    Effect.map((ask): KinAskInPlaceCard => ({ kind: "card", ask })),
    Effect.catchIf(
      (cause) =>
        isKinChatError(cause) && (cause.reason === "not_found" || cause.reason === "not_allowed"),
      () => Effect.succeed<KinAskInPlaceCard>({ kind: "line" }),
    ),
  );

/**
 * The in-place cards read so far, by ask id: each read when its line is drawn, then kept. A newer
 * revision or a close of its card drops it (`seen`), so the next draw reads it again.
 */
export function makeKinAskCards<E, R>(
  read: (askId: string) => Effect.Effect<KinAsksGetResult, E, R>,
) {
  const cards = new Map<string, KinAskInPlaceCard>();
  return {
    /** The card already read for this ask, if any: drawn without a read. */
    peek: (askId: string): KinAskInPlaceCard | undefined => cards.get(askId),
    get: (askId: string): Effect.Effect<KinAskInPlaceCard, E, R> =>
      Effect.suspend(() => {
        const known = cards.get(askId);
        if (known !== undefined) return Effect.succeed(known);
        return readKinAskInPlace(read(askId)).pipe(
          Effect.tap((card) => Effect.sync(() => cards.set(askId, card))),
        );
      }),
    /** A card event from any chat: a newer revision or a close of a read card drops it. */
    seen(widget: Pick<KinWidget, "widgetId" | "revision" | "closedAt">) {
      for (const [askId, card] of cards) {
        if (card.kind !== "card" || card.ask.widget.widgetId !== widget.widgetId) continue;
        if (widget.revision !== card.ask.widget.revision || widget.closedAt !== null) {
          cards.delete(askId);
        }
      }
    },
  };
}

const isKinChatError = (cause: unknown): cause is KinChatError =>
  typeof cause === "object" && cause !== null && Reflect.get(cause, "_tag") === "KinChatError";
