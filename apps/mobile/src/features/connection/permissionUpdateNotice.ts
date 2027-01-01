import * as Dialog from "../../components/ui/Dialog";
import { connectionBox } from "@t3tools/client-runtime/connection";
import { sessionHasLegacyPermissions } from "@t3tools/contracts/auth";
import * as Atom from "effect/reactivity/Atom";
import * as SecureStore from "expo-secure-store";
import { getMessages, msg } from "gt-react-native";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironmentPresentation } from "../../state/environments";
import { launchFreshAtom } from "../../state/launch-fresh";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";

const storageKey = "t3code.permission-update.v1";

const legacyPermissionEnvironmentsAtom = Atom.make((get) =>
  get(launchFreshAtom)
    ? [...get(environmentPresentations.presentationsAtom).entries()].flatMap(
        ([environmentId, presentation]) => {
          // A cloud chat's machine pairs again by itself when its grant is the old one.
          if (connectionBox(presentation.entry.target) !== null) return [];
          const session = get(environmentSession.sessionStateAtom(environmentId));
          return session._tag === "Success" &&
            !session.waiting &&
            sessionHasLegacyPermissions(session.value)
            ? [projectEnvironmentPresentation(environmentId, presentation)]
            : [];
        },
      )
    : [],
).pipe(Atom.withLabel("mobile:legacy-permission-environments"));

async function loadDismissedEnvironmentIds(): Promise<Set<string>> {
  try {
    await whenProtectedDataAvailable();
    const raw = await SecureStore.getItemAsync(storageKey);
    const value: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(
      Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [],
    );
  } catch {
    return new Set();
  }
}

/**
 * Tells the user, once per environment, that a paired session still carries
 * the legacy permission set. App-lifetime; presents one dialog at a time.
 */
export function installPermissionUpdateNotice(): () => void {
  let dismissed: Set<string> | null = null;
  const shownThisLaunch = new Set<string>();
  let showing = false;
  let disposed = false;

  const presentNext = async () => {
    if (disposed || dismissed === null || showing) return;
    const m = await getMessages();
    if (disposed || showing) return;
    const known = dismissed;
    const environment = appAtomRegistry
      .get(legacyPermissionEnvironmentsAtom)
      .find(
        ({ environmentId }) => !known.has(environmentId) && !shownThisLaunch.has(environmentId),
      );
    if (!environment) return;
    showing = true;
    shownThisLaunch.add(environment.environmentId);
    const dismiss = () => {
      known.add(environment.environmentId);
      showing = false;
      void SecureStore.setItemAsync(storageKey, JSON.stringify([...known])).catch(() => {});
      void presentNext();
    };
    Dialog.alert(
      m(msg`Permissions have changed for ${{ environment: environment.label }}`),
      m(
        msg(
          "This connection still uses the old permissions, so some actions may no longer be available. Pair again using a new link with the permissions you need.",
        ),
      ),
      [{ text: m(msg("Got it")), onPress: dismiss }],
      { cancelable: false },
    );
  };

  const unsubscribe = appAtomRegistry.subscribe(legacyPermissionEnvironmentsAtom, presentNext, {
    immediate: true,
  });
  void loadDismissedEnvironmentIds().then((ids) => {
    dismissed = ids;
    void presentNext();
  });
  return () => {
    disposed = true;
    unsubscribe();
  };
}
