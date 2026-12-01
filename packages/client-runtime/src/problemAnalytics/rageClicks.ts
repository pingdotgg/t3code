import type { RAGE_CLICK_TARGETS } from "./plan.ts";

export type RageClickTarget = (typeof RAGE_CLICK_TARGETS)[number];

const WINDOW_MS = 1_000;
const RAGE_AT = 3;
const MAX_CLICKS = 50;

/**
 * Counts clicks on one control; a burst of three or more within a second (each click within a
 * second of the one before) is reported once, when it ends, with how many clicks it had.
 */
export function createRageClickDetector(
  report: (rage: { readonly target: RageClickTarget; readonly clicks: number }) => void,
) {
  let burst: { control: unknown; target: RageClickTarget; clicks: number; lastAt: number } | null =
    null;

  const settle = () => {
    if (burst !== null && burst.clicks >= RAGE_AT) {
      report({ target: burst.target, clicks: Math.min(burst.clicks, MAX_CLICKS) });
    }
    burst = null;
  };

  return {
    click(control: unknown, target: RageClickTarget, at: number) {
      if (burst !== null && (burst.control !== control || at - burst.lastAt > WINDOW_MS)) settle();
      burst ??= { control, target, clicks: 0, lastAt: at };
      burst.clicks += 1;
      burst.lastAt = at;
    },
    /** Reports a burst that has gone quiet; call it before the next click or when the app hides. */
    flush(at: number) {
      if (burst !== null && at - burst.lastAt > WINDOW_MS) settle();
    },
    end: settle,
  };
}
