import type { BotWriteWindowChoice } from "@t3tools/contracts/bots";
import { useGT } from "gt-react";

import { useNowMinute } from "~/hooks/useNowMinute";

/** What each write window is called on an approval and in a bot's settings. */
export function useWriteWindowLabels() {
  const gt = useGT();
  return {
    /** An approval button: what a Yes with this window allows. */
    choice: (choice: BotWriteWindowChoice) => {
      switch (choice) {
        case "once":
          return gt`Allow once`;
        case "15m":
          return gt`Allow for 15 min`;
        case "1h":
          return gt`Allow for 1 hour`;
        case "4h":
          return gt`Allow for 4 hours`;
        case "end-of-day":
          return gt`Allow until end of day`;
      }
    },
    /** The owner's cap: the longest window operators may open. */
    max: (choice: BotWriteWindowChoice) => {
      switch (choice) {
        case "once":
          return gt`None: ask before every write`;
        case "15m":
          return gt`15 minutes`;
        case "1h":
          return gt`1 hour`;
        case "4h":
          return gt`4 hours`;
        case "end-of-day":
          return gt`Until end of day`;
      }
    },
    timeLeft: (minutes: number) =>
      minutes >= 60
        ? gt`${{ hours: Math.floor(minutes / 60) }} h ${{ minutes: minutes % 60 }} min left`
        : gt`${{ minutes }} min left`,
  };
}

/** This minute's start, re-read every minute. */
export function useNowMinuteMs() {
  return Date.parse(`${useNowMinute()}:00.000Z`);
}

/** Whole minutes until `expiresAtMs`, rounded up, re-read every minute. */
export function useMinutesLeft(expiresAtMs: number) {
  const nowMs = useNowMinuteMs();
  return Math.max(0, Math.ceil((expiresAtMs - nowMs) / 60_000));
}
