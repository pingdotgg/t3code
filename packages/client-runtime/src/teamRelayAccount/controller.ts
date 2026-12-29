import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import type { Marked } from "../errors/translatable.ts";
import type { TeamRelayAccount, TeamRelayAccountConfig } from "./account.ts";
import { TEAM_RELAY_SESSION_TOKEN } from "./managedRelay.ts";
import { TeamRelayRequestError } from "./request.ts";
import { TruSphereSignInError, type PendingTruSphereSignIn } from "./signIn.ts";

export type TruSphereSignInResult =
  | { readonly ok: true; readonly account: TeamRelayAccount }
  | { readonly ok: false; readonly error: Marked | null };

export interface TeamRelayAccountControllerDeps {
  readonly getConfig: () => (TeamRelayAccountConfig & { readonly returnUrl: string }) | null;
  readonly getCurrentAccount: () => TeamRelayAccount | null;
  readonly setCurrentAccount: (account: TeamRelayAccount | null) => void;
  readonly setLoaded: (loaded: boolean) => void;
  readonly setManagedSession: (
    session: {
      readonly accountId: string;
      readonly readClerkToken: () => Promise<string | null>;
    } | null,
  ) => void;
  readonly setRelayEnvironmentsHidden?: (hidden: boolean) => void;
  /** Null when nothing usable is saved; rejects when secure storage can't be read right now. */
  readonly loadStoredAccount: () => Promise<TeamRelayAccount | null>;
  readonly saveStoredAccount: (account: TeamRelayAccount) => Promise<void>;
  readonly deleteStoredAccount: () => Promise<void>;
  /**
   * Whose data is on the phone, saved from before their first sign-in until cleanup has succeeded.
   * Reads reject when it can't be known right now.
   */
  readonly loadDataOwner: () => Promise<string | null>;
  readonly saveDataOwner: (accountId: string | null) => Promise<void>;
  readonly startSignIn: (input: {
    readonly config: TeamRelayAccountConfig;
    readonly returnUrl: string;
  }) => Promise<
    Exit.Exit<{ readonly pending: PendingTruSphereSignIn; readonly authorizeUrl: string }, unknown>
  >;
  readonly openBrowserAuth: (
    authorizeUrl: string,
    returnUrl: string,
  ) => Promise<{ readonly type: string; readonly url?: string }>;
  readonly finishSignIn: (input: {
    readonly pending: PendingTruSphereSignIn;
    readonly link: string;
  }) => Promise<Exit.Exit<TeamRelayAccount, unknown>>;
  readonly revokeKey: (account: TeamRelayAccount) => Promise<unknown>;
  readonly restoreDrafts: (accountId: string) => Promise<void>;
  /** Removes the account's computers, threads and messages. Must reject if any of it stays. */
  readonly cleanUpAccountData: (accountId: string) => Promise<void>;
  readonly requestOnboarding: (accountId: string) => void;
  readonly clearOnboarding: () => void;
}

const isTruSphereSignInError = Schema.is(TruSphereSignInError);
const isTeamRelayRequestError = Schema.is(TeamRelayRequestError);
const readSessionToken = async () => TEAM_RELAY_SESSION_TOKEN;

const SIGNING_OUT_PREFIX = "signing-out:";
const SIGNING_IN_PREFIX = "signing-in:";

type DataOwnerState =
  | { readonly phase: "active"; readonly personId: string }
  | { readonly phase: "signing-out"; readonly personId: string }
  | { readonly phase: "signing-in"; readonly personId: string };

function parseDataOwner(raw: string | null): DataOwnerState | null {
  if (!raw) return null;
  if (raw.startsWith(SIGNING_OUT_PREFIX)) {
    const personId = raw.slice(SIGNING_OUT_PREFIX.length);
    return personId ? { phase: "signing-out", personId } : null;
  }
  if (raw.startsWith(SIGNING_IN_PREFIX)) {
    const personId = raw.slice(SIGNING_IN_PREFIX.length);
    return personId ? { phase: "signing-in", personId } : null;
  }
  return { phase: "active", personId: raw };
}

const failed = (error: Marked | null): TruSphereSignInResult => ({ ok: false, error });

function signInFailure(cause: Cause.Cause<unknown>): TruSphereSignInResult {
  const failure = Cause.squash(cause);
  if (isTruSphereSignInError(failure)) {
    if (failure.reason === "cancelled") return failed(null);
    return failed(
      failure.reason === "wrong-link"
        ? msg("Sign-in returned an unexpected link. Please try again.")
        : msg("TruSphere did not approve the sign-in request."),
    );
  }
  if (isTeamRelayRequestError(failure)) {
    return failed(
      failure.reason === "network" || failure.reason === "timeout"
        ? msg("Could not reach TruSphere or the relay. Check your connection.")
        : msg("Sign-in was refused. Check your TruSphere access and try again."),
    );
  }
  return failed(msg("Could not finish signing in with TruSphere."));
}

/**
 * The phone's TruSphere account. Nobody is signed in while another person's data may still be here:
 * its owner stays saved until cleanup succeeds, which is tried at each launch and sign-in.
 * The DPoP key stays, because computers paired by link are bound to it too.
 */
export function createTeamRelayAccountController(deps: TeamRelayAccountControllerDeps) {
  let restoring: Promise<boolean> | null = null;
  let lastTurn: Promise<unknown> = Promise.resolve();

  /** Restoring, saving a sign-in and wiping each finish before the next one starts. */
  const inTurn = <A>(run: () => Promise<A>): Promise<A> => {
    const turn = lastTurn.then(run);
    lastTurn = turn.catch(() => undefined);
    return turn;
  };

  const activate = (account: TeamRelayAccount) => {
    deps.setCurrentAccount(account);
    deps.setManagedSession({ accountId: account.personId, readClerkToken: readSessionToken });
    deps.setRelayEnvironmentsHidden?.(false);
  };

  const deactivate = (hideRelayEnvironments = true) => {
    deps.setCurrentAccount(null);
    deps.setManagedSession(null);
    if (hideRelayEnvironments) deps.setRelayEnvironmentsHidden?.(true);
  };

  const wipe = async (account: TeamRelayAccount | null, alreadyDeactivated = false) => {
    if (!alreadyDeactivated) {
      deps.clearOnboarding();
      deactivate();
    }
    const ownerState = account === null ? parseDataOwner(await deps.loadDataOwner()) : null;
    const owner = account?.personId ?? ownerState?.personId ?? null;
    if (owner !== null && !alreadyDeactivated) {
      await deps.saveDataOwner(`${SIGNING_OUT_PREFIX}${owner}`).catch(() => undefined);
    }
    const [deleted] = await Promise.allSettled([deps.deleteStoredAccount()]);
    if (owner !== null) await deps.cleanUpAccountData(owner);
    if (deleted.status === "rejected") throw deleted.reason;
    await deps.saveDataOwner(null);
  };

  /** Resolves false when secure storage couldn't be read. */
  const restoreOnce = async (): Promise<boolean> => {
    const config = deps.getConfig();
    if (config === null) {
      deactivate();
      return true;
    }
    let stored: TeamRelayAccount | null;
    let rawOwner: string | null;
    try {
      [stored, rawOwner] = await Promise.all([deps.loadStoredAccount(), deps.loadDataOwner()]);
    } catch {
      // Storage may just be locked in the background; don't hide relay computers as signed out.
      deactivate(false);
      return false;
    }
    const owner = parseDataOwner(rawOwner);
    if (owner?.phase === "signing-out") {
      if (stored !== null) void deps.revokeKey(stored).catch(() => undefined);
      await wipe(stored).catch(() => undefined);
      return true;
    }
    if (stored === null || stored.relayUrl !== config.relayUrl) {
      if (stored === null && owner === null) {
        deactivate();
      } else if (stored === null && owner?.phase === "signing-in") {
        // First sign-in crashed before saving the account; no account data was written.
        deactivate();
        await deps.saveDataOwner(null).catch(() => undefined);
      } else {
        await wipe(stored).catch(() => undefined);
      }
      return true;
    }
    if (owner?.phase !== "active" || owner.personId !== stored.personId) {
      try {
        if (owner !== null && owner.phase !== "signing-in") {
          await deps.cleanUpAccountData(owner.personId);
        }
        await deps.saveDataOwner(stored.personId);
      } catch {
        deactivate();
        return true;
      }
    }
    await deps.restoreDrafts(stored.personId).catch(() => undefined);
    activate(stored);
    return true;
  };

  /** Runs once, or again after secure storage couldn't be read. */
  const restore = (): Promise<boolean> => {
    restoring ??= inTurn(restoreOnce).then((readable) => {
      if (!readable) restoring = null;
      deps.setLoaded(true);
      return readable;
    });
    return restoring;
  };

  const saveSignIn = async (account: TeamRelayAccount): Promise<TruSphereSignInResult> => {
    const previous = deps.getCurrentAccount();
    let pendingFirstOwner = false;
    let accountSaved = false;
    try {
      const owner = parseDataOwner(await deps.loadDataOwner());
      if (owner?.phase === "signing-out" || (previous === null && owner?.phase === "active")) {
        // Delete any outgoing key before replacing the owner marker so a later write failure
        // or crash cannot leave the previous account stored under the new owner.
        await deps.deleteStoredAccount();
      }
      const needsCleanup =
        owner !== null &&
        owner.phase !== "signing-in" &&
        (owner.phase === "signing-out" || owner.personId !== account.personId);
      if (needsCleanup) {
        await deps.cleanUpAccountData(owner.personId);
      } else if (owner === null && previous !== null && previous.personId !== account.personId) {
        await deps.cleanUpAccountData(previous.personId);
      }
      const hadCommittedOwner =
        (owner !== null && owner.phase !== "signing-in") || previous !== null;
      if (!hadCommittedOwner) {
        await deps.saveDataOwner(`${SIGNING_IN_PREFIX}${account.personId}`);
        pendingFirstOwner = true;
        await deps.saveStoredAccount(account);
        accountSaved = true;
        await deps.saveDataOwner(account.personId);
      } else {
        await deps.saveDataOwner(account.personId);
        await deps.saveStoredAccount(account);
      }
    } catch {
      if (pendingFirstOwner) {
        if (!accountSaved) {
          await deps.saveDataOwner(null).catch(() => undefined);
        } else {
          const deleted = await deps.deleteStoredAccount().then(
            () => true,
            () => false,
          );
          await deps
            .saveDataOwner(deleted ? null : `${SIGNING_OUT_PREFIX}${account.personId}`)
            .catch(() => undefined);
        }
      }
      void deps.revokeKey(account).catch(() => undefined);
      return failed(
        msg("Couldn't set up your account on this phone. Restart the app and try again."),
      );
    }
    if (previous !== null && previous.secretKey !== account.secretKey) {
      void deps.revokeKey(previous).catch(() => undefined);
    }
    await deps.restoreDrafts(account.personId).catch(() => undefined);
    activate(account);
    deps.setLoaded(true);
    deps.requestOnboarding(account.personId);
    return { ok: true, account };
  };

  const attemptSignIn = async (): Promise<TruSphereSignInResult> => {
    const config = deps.getConfig();
    if (config === null) return failed(msg("TruSphere sign-in is not configured in this build."));
    if (!(await restore())) {
      return failed(
        msg("Couldn't set up your account on this phone. Restart the app and try again."),
      );
    }
    const started = await deps.startSignIn({
      config: { relayUrl: config.relayUrl, truSphereUrl: config.truSphereUrl },
      returnUrl: config.returnUrl,
    });
    if (Exit.isFailure(started)) return failed(msg("Could not start TruSphere sign-in."));
    const { pending, authorizeUrl } = started.value;
    const browser = await deps.openBrowserAuth(authorizeUrl, config.returnUrl);
    if (browser.type !== "success" || !browser.url) return failed(null);
    const finished = await deps.finishSignIn({ pending, link: browser.url });
    if (Exit.isFailure(finished)) return signInFailure(finished.cause);
    return inTurn(() => saveSignIn(finished.value));
  };

  const signIn = (): Promise<TruSphereSignInResult> =>
    attemptSignIn().catch(() => failed(msg("Could not finish signing in with TruSphere.")));

  /** Rejects when some of the account's data is still on the phone. */
  const signOut = (): Promise<void> =>
    inTurn(async () => {
      const account = deps.getCurrentAccount();
      const ownerState = account === null ? parseDataOwner(await deps.loadDataOwner()) : null;
      const owner = account?.personId ?? ownerState?.personId ?? null;
      deps.clearOnboarding();
      deactivate();
      if (owner !== null) {
        await deps.saveDataOwner(`${SIGNING_OUT_PREFIX}${owner}`).catch(() => undefined);
      }
      if (account !== null) await deps.revokeKey(account).catch(() => undefined);
      await wipe(account, true);
    });

  /** The relay said this key no longer has access. */
  const handleInactiveKey = (account: TeamRelayAccount): void => {
    void inTurn(async () => {
      if (deps.getCurrentAccount()?.secretKey === account.secretKey) await wipe(account);
    }).catch(() => undefined);
  };

  return {
    restore: async (): Promise<void> => {
      await restore();
    },
    signIn,
    signOut,
    handleInactiveKey,
  };
}
