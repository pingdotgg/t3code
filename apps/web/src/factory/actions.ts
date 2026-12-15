import { useState } from "react";

/**
 * The only writes the Factory page makes. Each hook returns the same shape so a panel can wire its
 * button now; the factory-actions job replaces the bodies with real server calls.
 */
export type ActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "unavailable" | "failed" };

export interface FactoryAction<Input> {
  readonly available: boolean;
  readonly pending: boolean;
  readonly run: (input: Input) => Promise<ActionResult>;
}

const UNAVAILABLE = {
  available: false,
  pending: false,
  run: async () => ({ ok: false, reason: "unavailable" }) as const,
} satisfies FactoryAction<never>;

// Hooks, so React Compiler re-renders the panel when availability or pending changes once real.
const useUnavailable = <Input>(): FactoryAction<Input> => useState(() => UNAVAILABLE)[0];

/** Message the Foreman chat of a project; `steer` interrupts the running turn. */
export const useForemanSendAction = () =>
  useUnavailable<{ readonly project: string; readonly text: string; readonly steer?: boolean }>();

/** Run the capacity probe now. */
export const useCheckNowAction = () => useUnavailable<Record<string, never>>();

/** Answer a Needs you item that is a choice (a pick or a decision). */
export const useAnswerNeedAction = () =>
  useUnavailable<{ readonly id: string; readonly answer: string }>();

/** Save a spec for a project, in the house format. */
export const useSaveSpecAction = () =>
  useUnavailable<{ readonly project: string; readonly text: string }>();
