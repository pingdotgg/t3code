import type { CabriCodeSessionPort } from "@t3tools/client-runtime/relay";
import type { DesktopCloudAuth, DesktopCloudUser } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { signInPageHref } from "../components/clerk/authRedirect";
import type { CabriCodeAuthClient } from "./cabricodeAuthClient";
import { resolveCloudPublicConfig } from "./publicConfig";

export interface CabriCodeUser extends Pick<DesktopCloudUser, "id" | "name" | "email"> {
  readonly image?: string | null | undefined;
}

export interface CabriCodeAuthBackend extends CabriCodeSessionPort {
  readonly getSession: () => Promise<{ readonly user: CabriCodeUser } | null>;
  readonly signOut: () => Promise<void>;
}

/** Better Auth resolves failed requests, so every caller has to turn one into a rejection. */
export class CabriCodeAuthRequestError extends Schema.TaggedError<CabriCodeAuthRequestError>()(
  "CabriCodeAuthRequestError",
  {
    status: Schema.Number,
    code: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
  },
) {
  static from(error: {
    readonly status: number;
    readonly code?: string | undefined;
    readonly message?: string | undefined;
  }) {
    const { status, code, message } = error;
    return new CabriCodeAuthRequestError({ status, code, detail: message });
  }

  override get message(): string {
    return this.detail || `The sign-in server answered ${this.status}.`;
  }
}

interface AuthState {
  /** `error` only while no read has ever succeeded; a later failure keeps the last answer. */
  readonly status: "loading" | "ready" | "error";
  readonly user: CabriCodeUser | null;
}

/** One session read shared by React and the relay account service, which must never disagree. */
export function makeCabriCodeAuthStore(loadBackend: () => Promise<CabriCodeAuthBackend>) {
  const listeners = new Set<() => void>();
  let state: AuthState = { status: "loading", user: null };
  let started:
    | { readonly backend: Promise<CabriCodeAuthBackend>; read: Promise<AuthState["user"]> }
    | undefined;

  const setState = (next: AuthState) => {
    if (next.status === state.status && next.user === state.user) return;
    state = next;
    for (const listener of listeners) listener();
  };

  const start = () => {
    if (started) return started;
    const backend = loadBackend();
    const read = () => {
      const current = backend.then(async (loaded) => (await loaded.getSession())?.user ?? null);
      current.then(
        (user) => {
          if (started?.read === current) setState({ status: "ready", user });
        },
        () => {
          if (started?.read === current && state.status !== "ready") {
            setState({ status: "error", user: null });
          }
        },
      );
      return current;
    };
    const running = { backend, read: read() };
    started = running;
    void backend.then(
      (loaded) =>
        loaded.subscribe(() => {
          running.read = read();
        }),
      () => undefined,
    );
    return running;
  };

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      start();
      return () => {
        listeners.delete(listener);
      };
    },
    getSession: async () => {
      const user = await start().read;
      return user === null ? null : { user };
    },
    getJwt: async () => (await start().backend).getJwt(),
    signOut: async () => (await start().backend).signOut(),
  };
}

export function makeDesktopAuthBackend(cloudAuth: DesktopCloudAuth): CabriCodeAuthBackend {
  return {
    getSession: cloudAuth.getSession,
    getJwt: cloudAuth.getJwt,
    signOut: cloudAuth.signOut,
    subscribe: (onChange) => {
      const unsubscribe = cloudAuth.onSessionChanged(onChange);
      window.addEventListener("online", onChange);
      return () => {
        unsubscribe();
        window.removeEventListener("online", onChange);
      };
    },
  };
}

let browserClient: Promise<CabriCodeAuthClient> | undefined;

/** The browser's Better Auth client. The desktop app has none: its main process owns the session. */
export function loadCabriCodeAuthClient(): Promise<CabriCodeAuthClient> {
  browserClient ??= import("./cabricodeAuthClient").then(({ makeCabriCodeAuthClient }) => {
    const { relayUrl } = resolveCloudPublicConfig();
    if (relayUrl === null) throw new Error("CabriCode Cloud is not configured.");
    return makeCabriCodeAuthClient(relayUrl);
  });
  return browserClient;
}

export const cabricodeAuthStore = makeCabriCodeAuthStore(async () => {
  const cloudAuth = window.desktopBridge?.cloudAuth;
  if (cloudAuth) return makeDesktopAuthBackend(cloudAuth);
  const [client, { makeBrowserAuthBackend }] = await Promise.all([
    loadCabriCodeAuthClient(),
    import("./cabricodeAuthClient"),
  ]);
  return makeBrowserAuthBackend(client);
});

/** Leaves for the sign-in page, or opens it in the system browser from the desktop app. */
async function openSignIn(returnTo = window.location.href): Promise<void> {
  const cloudAuth = window.desktopBridge?.cloudAuth;
  if (cloudAuth) return cloudAuth.signIn();
  window.location.assign(signInPageHref(returnTo));
}

export function useCabriCodeAuth() {
  const { status, user } = useSyncExternalStore(
    cabricodeAuthStore.subscribe,
    cabricodeAuthStore.getState,
  );
  return { status, user, openSignIn, signOut: cabricodeAuthStore.signOut };
}

export function useAuth() {
  const { status, user } = useCabriCodeAuth();
  const isLoaded = status === "ready";
  return {
    isLoaded,
    /** Undefined until the first answer, which is not the same as signed out. */
    isSignedIn: isLoaded ? user !== null : undefined,
    userId: user?.id ?? null,
    getToken: cabricodeAuthStore.getJwt,
  };
}
