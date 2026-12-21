import { reportAtomCommandResult, settlePromise } from "../state/runtime.ts";

/**
 * The slice of a Clerk instance the account service needs. Clerk emits on
 * every resource change (token refreshes, profile edits), so the service
 * dedupes emissions down to account changes.
 */
export type CloudAccountSourceStatus = "loading" | "ready" | "degraded" | "error";

export interface CloudAccountSource {
  readonly loaded?: boolean;
  readonly status?: CloudAccountSourceStatus;
  readonly addListener: (
    listener: (resources: {
      readonly client?: { readonly id?: string | null | undefined } | null | undefined;
      readonly user?: { readonly id: string } | null | undefined;
    }) => void,
  ) => () => void;
  readonly on?: (
    event: "status",
    handler: (status: CloudAccountSourceStatus) => void,
    options?: { notify: boolean },
  ) => void;
  readonly off?: (event: "status", handler: (status: CloudAccountSourceStatus) => void) => void;
}

/**
 * Clerk's load status cannot prove its API answered: offline it emits an
 * id-less client, a failed launch fetch emits a "client_init" placeholder
 * built from the session cookie, and Expo's resource cache starts empty with a
 * "client_DUMMY_ID" placeholder. Only a real /v1/client response has an id.
 */
const PLACEHOLDER_CLIENT_IDS = new Set(["client_init", "client_DUMMY_ID"]);
const isClientFromClerkApi = (
  client: { readonly id?: string | null | undefined } | null | undefined,
) => Boolean(client?.id) && !PLACEHOLDER_CLIENT_IDS.has(client?.id ?? "");

interface CloudAccountSignIn {
  readonly _tag: "SignIn";
  readonly accountId: string;
  /** Signed-in account being replaced; its data is removed before activation. */
  readonly switchFromAccountId: string | null;
  readonly isAccountTransition: boolean;
}

export type CloudAccountStep =
  | { readonly _tag: "None" }
  | {
      readonly _tag: "SignOut";
      /** Account whose data is removed; null removes data of any account. */
      readonly previousAccountId: string | null;
      readonly isAccountTransition: boolean;
    }
  | CloudAccountSignIn;

/**
 * `previous` is undefined until Clerk's first emission. A first emission that
 * is signed out still cleans up, so data left by an account that signed out
 * while the app was closed does not linger. The service only plans that step
 * once Clerk's API has confirmed the sign-out.
 */
function planCloudAccountStep(
  previous: string | null | undefined,
  next: string | null,
): CloudAccountStep {
  if (previous === next) return { _tag: "None" };
  const isAccountTransition = previous !== undefined;
  if (next === null) {
    return { _tag: "SignOut", previousAccountId: previous ?? null, isAccountTransition };
  }
  return {
    _tag: "SignIn",
    accountId: next,
    switchFromAccountId: previous ?? null,
    isAccountTransition,
  };
}

export interface CloudAccountHandlers<S extends CloudAccountSource> {
  /** Synchronously drops every credential so nothing reads the old account during cleanup. */
  readonly deactivate: () => void;
  readonly cleanUp: (input: {
    readonly source: S;
    readonly accountId: string | null;
    /** Whether `accountId` finished activating, so per-account registrations exist. */
    readonly wasActive: boolean;
  }) => Promise<void>;
  /** Async work that must finish before the session is visible (draft restore etc.). */
  readonly prepare?: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isCurrent: () => boolean;
  }) => Promise<void>;
  readonly activate: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isAccountTransition: boolean;
  }) => void;
  readonly onSignOutTransition?: () => void;
  readonly onStateChange?: (state: CloudAccountState) => void;
  readonly onLaunchUnavailable?: () => void;
  /** Releases credentials when the service stops observing a Clerk instance. */
  readonly detach: () => void;
}

export type CloudAccountState =
  | { readonly _tag: "Unobserved" }
  | { readonly _tag: "SignedOut" }
  | { readonly _tag: "Activating"; readonly accountId: string }
  | { readonly _tag: "Active"; readonly accountId: string }
  /**
   * Activation rejected. The next emission for the same account retries the
   * original step, so a transient failure recovers on Clerk's next resource
   * change (token refreshes emit regularly) without re-requesting onboarding.
   */
  | {
      readonly _tag: "Failed";
      readonly accountId: string;
      readonly step: CloudAccountSignIn;
      readonly wasActive: boolean;
    };

export interface CloudAccountService<S extends CloudAccountSource> {
  /**
   * Observes `source` until the returned function runs. Attaching while another
   * source is attached detaches that one first.
   */
  readonly attach: (source: S) => () => void;
  readonly getState: () => CloudAccountState;
}

export function createCloudAccountService<S extends CloudAccountSource>(
  handlers: CloudAccountHandlers<S>,
): CloudAccountService<S> {
  let attached: { readonly source: S; readonly unsubscribe: () => void } | null = null;
  let state: CloudAccountState = { _tag: "Unobserved" };
  const setState = (next: CloudAccountState) => {
    state = next;
    handlers.onStateChange?.(next);
  };
  // Bumped on every account change so a superseded activation never applies.
  let generation = 0;
  let tail: Promise<void> = Promise.resolve();

  const enqueue = (label: string, operation: () => Promise<void>) => {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    void settlePromise(() => run).then((result) => reportAtomCommandResult(result, { label }));
  };

  const observedAccount = (): string | null | undefined => {
    switch (state._tag) {
      case "Unobserved":
        return undefined;
      case "SignedOut":
        return null;
      default:
        return state.accountId;
    }
  };

  const activate = (source: S, step: CloudAccountSignIn, wasActive: boolean) => {
    const activation = generation;
    const isCurrent = () => activation === generation;
    setState({ _tag: "Activating", accountId: step.accountId });
    if (step.switchFromAccountId !== null) handlers.deactivate();
    enqueue("cloud account activation", async () => {
      try {
        if (step.switchFromAccountId !== null) {
          await handlers.cleanUp({ source, accountId: step.switchFromAccountId, wasActive });
        }
        if (!isCurrent()) return;
        await handlers.prepare?.({ source, accountId: step.accountId, isCurrent });
      } catch (error) {
        if (isCurrent()) setState({ _tag: "Failed", accountId: step.accountId, step, wasActive });
        throw error;
      }
      if (!isCurrent()) return;
      setState({ _tag: "Active", accountId: step.accountId });
      handlers.activate({
        source,
        accountId: step.accountId,
        isAccountTransition: step.isAccountTransition,
      });
    });
  };

  const observe = (source: S, next: string | null) => {
    const previousState = state;
    if (previousState._tag === "Failed" && previousState.accountId === next) {
      generation += 1;
      activate(source, previousState.step, previousState.wasActive);
      return;
    }
    const step = planCloudAccountStep(observedAccount(), next);
    if (step._tag === "None") return;
    generation += 1;
    const wasActive = previousState._tag === "Active";

    if (step._tag === "SignOut") {
      setState({ _tag: "SignedOut" });
      if (step.isAccountTransition) handlers.onSignOutTransition?.();
      handlers.deactivate();
      enqueue("cloud account cleanup", () =>
        handlers.cleanUp({ source, accountId: step.previousAccountId, wasActive }),
      );
      return;
    }

    activate(source, step, wasActive);
  };

  const detach = () => {
    if (!attached) return;
    attached.unsubscribe();
    attached = null;
    generation += 1;
    setState({ _tag: "Unobserved" });
    handlers.detach();
  };

  return {
    attach(source) {
      detach();
      let active = true;
      const handleStatus = (status: CloudAccountSourceStatus) => {
        if (!active || state._tag !== "Unobserved") return;
        if (status === "degraded" || status === "error") {
          handlers.onLaunchUnavailable?.();
        }
      };
      const unsubscribeListener = source.addListener((resources) => {
        if (!active) return;
        // Clerk reports `user: undefined` until it loads; pending sessions
        // still carry a user and count as signed in.
        if (resources.user === undefined) return;
        const next = resources.user?.id ?? null;
        // An unreachable Clerk API at launch looks signed out; stay unobserved
        // until Clerk confirms it, so saved environments survive offline starts.
        if (
          next === null &&
          state._tag === "Unobserved" &&
          !isClientFromClerkApi(resources.client)
        ) {
          if (resources.client?.id !== "client_DUMMY_ID" || source.loaded === true) {
            handlers.onLaunchUnavailable?.();
          }
          return;
        }
        observe(source, next);
      });
      if (source.on) {
        source.on("status", handleStatus, { notify: true });
      } else if (source.status !== undefined) {
        handleStatus(source.status);
      }
      const current = {
        source,
        unsubscribe: () => {
          active = false;
          unsubscribeListener();
          source.off?.("status", handleStatus);
        },
      };
      attached = current;
      return () => {
        if (attached === current) detach();
      };
    },
    getState: () => state,
  };
}
