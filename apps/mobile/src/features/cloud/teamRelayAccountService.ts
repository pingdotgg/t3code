import {
  ManagedRelay,
  setManagedRelaySession,
  setRelayEnvironmentsHidden,
} from "@t3tools/client-runtime/relay";
import {
  createTeamRelayAccountController,
  finishTruSphereSignIn,
  revokeTeamRelayKey,
  startTruSphereSignIn,
} from "@t3tools/client-runtime/team-relay-account";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as WebBrowser from "expo-web-browser";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { restoreCloudComposerDrafts } from "../../state/use-composer-drafts";
import { dismissMessagingNotifications } from "../messaging/messagingNotifications";
import { clearMessagingPrefs } from "../messaging/messagingPrefsStore";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveTeamRelayPublicConfig } from "./publicConfig";
import {
  deleteStoredTeamRelayAccount,
  getTeamRelayAccount,
  loadStoredTeamRelayAccount,
  loadTeamRelayDataOwner,
  registerTeamRelayInactiveHandler,
  saveStoredTeamRelayAccount,
  saveTeamRelayDataOwner,
  setTeamRelayAccountLoaded,
  setTeamRelayAccountState,
} from "./teamRelayAccountStore";

const controller = createTeamRelayAccountController({
  getConfig: resolveTeamRelayPublicConfig,
  getCurrentAccount: getTeamRelayAccount,
  setCurrentAccount: setTeamRelayAccountState,
  setLoaded: setTeamRelayAccountLoaded,
  setManagedSession: (session) => setManagedRelaySession(appAtomRegistry, session),
  setRelayEnvironmentsHidden: (hidden) => setRelayEnvironmentsHidden(appAtomRegistry, hidden),
  loadStoredAccount: async () => {
    // A launch in the background while the phone is locked can't read the keychain yet.
    await whenProtectedDataAvailable();
    return loadStoredTeamRelayAccount();
  },
  saveStoredAccount: saveStoredTeamRelayAccount,
  deleteStoredAccount: deleteStoredTeamRelayAccount,
  loadDataOwner: async () => {
    await whenProtectedDataAvailable();
    return loadTeamRelayDataOwner();
  },
  saveDataOwner: saveTeamRelayDataOwner,
  startSignIn: (input) => runtime.runPromiseExit(startTruSphereSignIn(input)),
  openBrowserAuth: (authorizeUrl, returnUrl) =>
    WebBrowser.openAuthSessionAsync(authorizeUrl, returnUrl),
  finishSignIn: (input) => runtime.runPromiseExit(finishTruSphereSignIn(input)),
  revokeKey: (account) => runtime.runPromiseExit(revokeTeamRelayKey(account)),
  restoreDrafts: restoreCloudComposerDrafts,
  cleanUpAccountData: async (accountId) => {
    const [prefs, removal, reset] = await Promise.all([
      settleAsyncResult(async () => {
        await clearMessagingPrefs();
        return Exit.void;
      }),
      runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
        reportFailure: false,
        reportDefect: false,
      }),
      settleAsyncResult(() =>
        runtime.runPromiseExit(
          ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
        ),
      ),
    ]);
    // Last: until its computer is removed, a message can still raise an alert.
    const alerts = await settleAsyncResult(async () => {
      await dismissMessagingNotifications();
      return Exit.void;
    });
    for (const result of [prefs, removal, reset, alerts]) {
      reportAtomCommandResult(result, { label: "team relay account cleanup" });
    }
    for (const result of [prefs, removal]) {
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    }
  },
  requestOnboarding: requestConnectOnboarding,
  clearOnboarding: clearConnectOnboardingRequest,
});

registerTeamRelayInactiveHandler(controller.handleInactiveKey);

export const restoreTeamRelayAccount = controller.restore;
export const signInWithTruSphere = controller.signIn;
export const signOutOfTruSphere = controller.signOut;
