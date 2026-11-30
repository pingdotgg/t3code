import { StackActions, useNavigation } from "@react-navigation/native";
import { kinAccessMeAtom } from "@t3tools/client-runtime/kin/kinAccess";
import type { KinDockTab } from "@t3tools/client-runtime/kin/kinJoin";
import type { KinListOpen } from "@t3tools/client-runtime/kin/kinMoney";
import { kinPlaceInDock } from "@t3tools/client-runtime/kin/kinShell";
import type { KinWorkRef, KinWorkViewId } from "@t3tools/client-runtime/kin/kinWork";
import type { KinWorkPlace } from "@t3tools/client-runtime/kin/kinWorkHome";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../state/atom-registry";
import type { KinWorkTarget } from "./useKinWork";
import { readKinIsHome } from "./kinHome";

/** Whether a place has its tab in the home's dock; one the company took out opens as a page. */
const kinTabInDock = (target: KinWorkTarget, place: KinWorkPlace) =>
  place === "tasks" ||
  kinPlaceInDock(
    appAtomRegistry.get(kinAccessMeAtom(connectionAtomRuntime, target.environmentId))?.shell,
    place,
  );

export interface KinTasksNarrow {
  readonly party: KinWorkRef | null;
  readonly project: KinWorkRef | null;
  /** Tasks' view to start on; its default otherwise. */
  readonly view?: KinWorkViewId;
}

/** The Kin home's open tab. */
export const kinHomeTabAtom = Atom.make<{ readonly tab: KinDockTab }>({ tab: "chats" }).pipe(
  Atom.keepAlive,
);

/**
 * A place from a way in: where the places are tabs, the place's tab, with every page above it
 * closed; over coding threads, where there is no dock, the place as a page. Narrowed to a client
 * or project from its page, the list is pushed over that page, so Back returns to it.
 */
export function useKinOpenPlace(target: KinWorkTarget) {
  const navigation = useNavigation();
  return (place: KinWorkPlace, narrow?: KinTasksNarrow) => {
    if (narrow === undefined && readKinIsHome() && kinTabInDock(target, place)) {
      appAtomRegistry.set(kinHomeTabAtom, { tab: place });
      if ((navigation.getState()?.index ?? 0) > 0) navigation.dispatch(StackActions.popToTop());
      return;
    }
    navigation.dispatch(
      StackActions.push("KinWork", {
        environmentId: String(target.environmentId),
        orgId: String(target.orgId),
        show: place,
        ...(narrow?.party == null
          ? {}
          : { party: narrow.party.key, partyName: narrow.party.title }),
        ...(narrow?.project == null
          ? {}
          : { project: narrow.project.key, projectName: narrow.project.title }),
        ...(narrow?.view === undefined ? {} : { view: narrow.view }),
      }),
    );
  };
}

/** "See all" of a list shown on a record: the list pushed over the record, so Back returns to it. */
export function useKinOpenPlaceList(target: KinWorkTarget) {
  const navigation = useNavigation();
  return (open: KinListOpen) =>
    navigation.dispatch(
      StackActions.push("KinList", {
        environmentId: String(target.environmentId),
        orgId: String(target.orgId),
        list: open.list,
        filter: JSON.stringify(open.filter),
      }),
    );
}
