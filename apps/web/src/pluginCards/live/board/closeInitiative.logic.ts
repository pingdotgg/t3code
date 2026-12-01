import {
  consultSkipReasonIsValid,
  initiativeCloseArgs,
  pairCloseArgs,
  type PluginCardError,
  type PluginInitiativeCloseInput,
  type PluginInitiativeCloseResult,
  type PluginInitiativeOutcome,
  type PluginLiveInitiative,
} from "@t3tools/contracts";
import { msg } from "gt-react";

export interface CloseDialogTarget {
  readonly environmentLabel: string | null;
  readonly slug: string;
  readonly title: string;
  readonly kind: "done" | "dropped";
  readonly suggested: PluginInitiativeOutcome | null;
  readonly checkout: string | null;
  readonly pairOpen: boolean;
  readonly interactive: boolean;
}

export type CloseSubmitOutcome =
  | { readonly type: "closed"; readonly result: PluginInitiativeCloseResult }
  | { readonly type: "error"; readonly error: PluginCardError }
  | { readonly type: "unknown" };

export function initiativeReadyToClose(initiative: PluginLiveInitiative | null): boolean {
  return (
    initiative !== null &&
    !initiative.closed &&
    initiative.parts.length > 0 &&
    initiative.parts.every((part) => part.status === "merged")
  );
}

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;

export function quoteShellArg(arg: string): string {
  return SHELL_SAFE.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

const dpLine = (args: ReadonlyArray<string>) => ["dp", ...args.map(quoteShellArg)].join(" ");

/** The pair is abandoned rather than closed normally: a normal close needs a DONE file RuCode cannot see. */
export function closeCommandLines(
  input: PluginInitiativeCloseInput,
  pairOpen: boolean,
): ReadonlyArray<string> {
  return [
    ...(pairOpen
      ? [
          dpLine(
            pairCloseArgs({
              slug: input.slug,
              abandon: true,
              ...(input.note.trim() === "" ? {} : { reason: input.note }),
            }),
          ),
        ]
      : []),
    initiativeCloseLine(input),
  ];
}

function initiativeCloseLine(input: PluginInitiativeCloseInput): string {
  if (input.note.trim() !== "") return dpLine(initiativeCloseArgs(input));
  const flag = `--${input.outcome}=`;
  const placeholder = `${flag}${input.outcome === "verified" ? "<evidence>" : "<reason>"}`;
  return [
    "dp",
    ...initiativeCloseArgs(input).map((arg) => (arg === flag ? placeholder : quoteShellArg(arg))),
  ].join(" ");
}

type CloseDialogPhase =
  | { readonly tag: "editing" }
  | { readonly tag: "submitting" }
  | { readonly tag: "refused-consult"; readonly message: string }
  | { readonly tag: "refused"; readonly message: string }
  | { readonly tag: "target-changed" }
  | { readonly tag: "unknown" }
  | { readonly tag: "closed" };

export interface CloseDialogState {
  readonly outcome: PluginInitiativeOutcome;
  readonly note: string;
  readonly skipReason: string;
  /** Stays true after the first consult refusal so the field survives a later, different refusal. */
  readonly skipRevealed: boolean;
  readonly phase: CloseDialogPhase;
}

export type CloseDialogAction =
  | { readonly type: "outcome"; readonly outcome: PluginInitiativeOutcome }
  | { readonly type: "note"; readonly value: string }
  | { readonly type: "skipReason"; readonly value: string }
  | { readonly type: "submit" }
  | { readonly type: "settled"; readonly result: CloseSubmitOutcome };

export function initialCloseState(target: CloseDialogTarget): CloseDialogState {
  const outcome: PluginInitiativeOutcome =
    target.kind === "dropped"
      ? "dropped"
      : target.suggested === "unverified"
        ? "unverified"
        : "verified";
  return {
    outcome,
    note: "",
    skipReason: "",
    skipRevealed: false,
    phase: { tag: "editing" },
  };
}

const locked = (state: CloseDialogState) =>
  state.phase.tag === "submitting" ||
  state.phase.tag === "target-changed" ||
  state.phase.tag === "closed";

const refusalText = (error: PluginCardError) =>
  error.detail !== undefined && error.detail !== "" ? error.detail : error.message;

function settle(state: CloseDialogState, result: CloseSubmitOutcome): CloseDialogState {
  switch (result.type) {
    case "closed":
      return { ...state, phase: { tag: "closed" } };
    case "unknown":
      return { ...state, phase: { tag: "unknown" } };
    case "error": {
      const { error } = result;
      if (error.reason === "close-outcome-unknown") {
        return { ...state, phase: { tag: "unknown" } };
      }
      if (error.reason === "consult-missing") {
        return {
          ...state,
          skipRevealed: true,
          phase: { tag: "refused-consult", message: refusalText(error) },
        };
      }
      if (error.reason === "close-target-changed") {
        return { ...state, phase: { tag: "target-changed" } };
      }
      const message = error.reason === "close-refused" ? refusalText(error) : error.message;
      return { ...state, phase: { tag: "refused", message } };
    }
  }
}

export function closeReducer(state: CloseDialogState, action: CloseDialogAction): CloseDialogState {
  switch (action.type) {
    case "outcome":
      return locked(state) ? state : { ...state, outcome: action.outcome };
    case "note":
      return locked(state) ? state : { ...state, note: action.value };
    case "skipReason":
      return locked(state) ? state : { ...state, skipReason: action.value };
    case "submit":
      return locked(state) ? state : { ...state, phase: { tag: "submitting" } };
    case "settled":
      return state.phase.tag === "submitting" ? settle(state, action.result) : state;
  }
}

/** The exact input the server receives for the current form, so the shown command is what runs. */
export function closeInput(
  target: CloseDialogTarget,
  state: CloseDialogState,
): PluginInitiativeCloseInput {
  const skipReason = state.skipReason.trim();
  return {
    slug: target.slug,
    outcome: state.outcome,
    note: state.note.trim(),
    dir: target.checkout,
    ...(state.skipRevealed && consultSkipReasonIsValid(skipReason)
      ? { consultSkipReason: skipReason }
      : {}),
  };
}

export function canConfirm(target: CloseDialogTarget, state: CloseDialogState): boolean {
  if (!target.interactive || locked(state)) return false;
  if (state.note.trim() === "") return false;
  return !state.skipRevealed || consultSkipReasonIsValid(state.skipReason);
}

type CloseNotice =
  | { readonly kind: "verbatim"; readonly text: string }
  | { readonly kind: "message"; readonly message: string };

/** dp's own words are passed through untouched; only RuCode's copy goes through `msg`. */
export function closeNotice(state: CloseDialogState): CloseNotice | null {
  switch (state.phase.tag) {
    case "refused-consult":
    case "refused":
      return { kind: "verbatim", text: state.phase.message };
    case "target-changed":
      return {
        kind: "message",
        message: msg(
          "This initiative's checkout changed while the dialog was open, so the command above is out of date. Close this and review the refreshed card.",
        ),
      };
    case "unknown":
      return {
        kind: "message",
        message: msg(
          "RuCode could not confirm whether dispatch closed it. The card moves only when dispatch records the close.",
        ),
      };
    case "editing":
    case "submitting":
    case "closed":
      return null;
  }
}

export const noteFieldLabel = (outcome: PluginInitiativeOutcome): string =>
  outcome === "verified" ? msg("Evidence") : msg("Reason");
