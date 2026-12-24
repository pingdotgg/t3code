import { type M, msg } from "gt-i18n";

import { errorDisplayMessage } from "./errors/index.ts";

/** How often a sign-in in the browser is asked about while the app is in front. */
const CHECK_INTERVAL_MS = 3_000;

export type OpenRouterSignInPhase =
  /** `waiting` ends in the browser; `code` needs the code OpenRouter shows there. */
  "idle" | "starting" | "waiting" | "code" | "finishing";

export interface OpenRouterSignInSnapshot {
  readonly phase: OpenRouterSignInPhase;
  /** Why the last attempt failed. */
  readonly problem: string | null;
}

/** What the app does for a sign-in; replaced on every render, so it is always the current one. */
export interface OpenRouterSignInHost {
  readonly start: () => Promise<{
    readonly authorizationUrl: string;
    readonly state: string;
    readonly pasteCode: boolean;
  }>;
  readonly status: (state: string) => Promise<{
    readonly status: "pending" | "signed-in" | "rejected" | "unavailable" | "expired";
  }>;
  readonly finish: (state: string, code: string) => Promise<unknown>;
  /** Resolves whether the browser opened. */
  readonly openUrl: (url: string) => Promise<boolean>;
  readonly onSignedIn: () => void;
  readonly resolve: M;
}

const IDLE: OpenRouterSignInSnapshot = { phase: "idle", problem: null };

/**
 * Signs in with OpenRouter, which creates a key for the environment. OpenRouter returns to the
 * environment when it can; otherwise it shows a code to enter in the app.
 */
export function createOpenRouterSignIn() {
  let snapshot = IDLE;
  let host: OpenRouterSignInHost | null = null;
  // A new attempt, or leaving the page, makes every answer to an earlier one count for nothing.
  let attempt = 0;
  let state = "";
  let checking = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();

  const publish = (phase: OpenRouterSignInPhase, problem: string | null = null) => {
    if (timer !== null && phase !== "waiting") {
      clearInterval(timer);
      timer = null;
    }
    snapshot = { phase, problem };
    for (const listener of listeners) listener();
  };
  const next = () => {
    checking = false;
    return ++attempt;
  };
  const signedIn = () => {
    next();
    publish("idle");
    host?.onSignedIn();
  };

  /** Asks about this sign-in, not whether a key exists, so replacing a saved key works too. */
  const check = async () => {
    if (host === null || snapshot.phase !== "waiting" || checking) return;
    const current = attempt;
    checking = true;
    // A request that fails is made again with the next check.
    const answer = await host.status(state).catch(() => null);
    if (current !== attempt) return;
    checking = false;
    if (answer === null || answer.status === "pending") return;
    if (answer.status === "signed-in") return signedIn();
    publish(
      "idle",
      answer.status === "rejected"
        ? host.resolve(msg("OpenRouter didn’t accept this sign-in. Sign in again."))
        : answer.status === "unavailable"
          ? host.resolve(msg("Couldn’t reach OpenRouter. Try again."))
          : host.resolve(msg("This OpenRouter sign-in expired. Sign in again.")),
    );
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setHost: (current: OpenRouterSignInHost) => {
      host = current;
    },
    start: async () => {
      if (host === null) return;
      const current = next();
      publish("starting");
      const signIn = await host.start().catch(() => null);
      if (current !== attempt) return;
      const opened = signIn !== null && (await host.openUrl(signIn.authorizationUrl));
      if (current !== attempt) return;
      if (!signIn || !opened) {
        publish("idle", host.resolve(msg("Couldn’t start signing in with OpenRouter. Try again.")));
        return;
      }
      state = signIn.state;
      publish(signIn.pasteCode ? "code" : "waiting");
      // The app can come back before OpenRouter has reached the environment.
      // oxlint-disable-next-line effecttsgo/global-timers -- the flow is plain callbacks, with no Effect runtime
      if (!signIn.pasteCode) timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
    },
    check,
    finish: async (code: string) => {
      if (host === null || snapshot.phase !== "code") return;
      const current = attempt;
      publish("finishing");
      try {
        await host.finish(state, code.trim());
        if (current === attempt) signedIn();
      } catch (cause) {
        if (current !== attempt) return;
        publish(
          "code",
          errorDisplayMessage(cause, host.resolve) ??
            host.resolve(msg("OpenRouter didn’t accept this code. Sign in again.")),
        );
      }
    },
    /** Ends interest in a sign-in, such as when its page closes. */
    leave: () => {
      next();
      publish("idle");
    },
  };
}
