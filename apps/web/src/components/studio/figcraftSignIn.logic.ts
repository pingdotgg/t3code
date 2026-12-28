import { getMessages, mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { FigcraftSession } from "./figcraftSessionClient";

const REFRESH_LEAD_SECONDS = 5 * 60;
const MIN_REFRESH_SECONDS = 5;
/** Waits before each retry of a failed mint; the last repeats for as long as it keeps failing. */
export const FIGCRAFT_RETRY_DELAYS_MS = [60_000, 120_000, 300_000] as const;

/** When to mint again: five minutes before expiry, or halfway for a token that short-lived. */
export function figcraftRefreshDelayMs(expiresInSeconds: number): number {
  const seconds = Math.max(expiresInSeconds - REFRESH_LEAD_SECONDS, expiresInSeconds / 2);
  return Math.max(seconds, MIN_REFRESH_SECONDS) * 1000;
}

export function figcraftSignInFailureNotice(
  error: unknown,
  resolve: MessageResolver = mSource,
): string {
  const reason = (error instanceof Error ? error.message : String(error))
    .trim()
    .replace(/\.+$/, "");
  return resolve(
    msg`Couldn't sign FigCraft in to the company server: ${{ reason: reason || resolve(msg("unknown error")) }}.`,
  );
}

/**
 * Signs a loaded FigCraft in and keeps it signed in: re-mints and re-sends before the token
 * expires, and retries a failure with capped backoff. `environmentChanged` (its server config or
 * settings changed, e.g. TruSphere got bound) retries at once while not signed in. The token lives
 * only in this call chain. `stop` cancels timers and drops any answer still in flight.
 */
export function startFigcraftSignIn(input: {
  readonly fetchSession: () => Promise<FigcraftSession>;
  readonly signIn: (server: string, token: string) => void;
  readonly onNotice: (notice: string | null) => void;
}): { readonly stop: () => void; readonly environmentChanged: () => void } {
  let stopped = false;
  let failures = 0;
  /** Signed in: nothing to retry until the refresh is due. */
  let settled = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = (delayMs: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
  };

  const run = async () => {
    running = true;
    let session: FigcraftSession;
    try {
      session = await input.fetchSession();
    } catch (error) {
      running = false;
      if (stopped) return;
      settled = false;
      const delayMs =
        FIGCRAFT_RETRY_DELAYS_MS[Math.min(failures, FIGCRAFT_RETRY_DELAYS_MS.length - 1)]!;
      failures += 1;
      schedule(delayMs);
      const m = await getMessages();
      if (stopped) return;
      input.onNotice(figcraftSignInFailureNotice(error, m));
      return;
    }
    running = false;
    if (stopped) return;
    failures = 0;
    switch (session.status) {
      case "ready":
        settled = true;
        input.onNotice(null);
        input.signIn(session.server, session.token);
        schedule(figcraftRefreshDelayMs(session.expiresIn));
        return;
      case "unbound":
        settled = false;
        input.onNotice(session.message);
        return;
      case "disabled":
        settled = false;
        input.onNotice(null);
        return;
    }
  };

  void run();
  return {
    stop: () => {
      stopped = true;
      clearTimer();
    },
    environmentChanged: () => {
      if (stopped || settled || running) return;
      clearTimer();
      void run();
    },
  };
}
