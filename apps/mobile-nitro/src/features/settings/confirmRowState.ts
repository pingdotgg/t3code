export type ConfirmRowEvent = "press" | "cancel" | "disable";

export interface ConfirmRowTransition {
  readonly armed: boolean;
  readonly effect: "none" | "arm" | "confirm";
}

export function isConfirmRowArmed(armed: boolean, disabled?: boolean): boolean {
  return armed && disabled !== true;
}

export function transitionConfirmRow(
  armed: boolean,
  event: ConfirmRowEvent,
  disabled?: boolean,
): ConfirmRowTransition {
  if (event === "disable" || disabled === true || event === "cancel") {
    return { armed: false, effect: "none" };
  }
  return armed ? { armed: false, effect: "confirm" } : { armed: true, effect: "arm" };
}
