import { CommonActions, StackActions, useNavigation } from "@react-navigation/native";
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

/**
 * The Kin home's open tab, and what Tasks was last asked to narrow to. `opened` counts the asks,
 * so asking for the same narrowing again starts Tasks from it again.
 */
export const kinHomeTabAtom = Atom.make<{
  readonly tab: KinDockTab;
  readonly tasks: KinTasksNarrow | null;
  /** What Docs was last asked to narrow to: one client's or project's docs. */
  readonly docs: KinTasksNarrow | null;
  readonly opened: number;
}>({ tab: "chats", tasks: null, docs: null, opened: 0 }).pipe(Atom.keepAlive);

/**
 * "See all" from a record: where the places are tabs, the place's tab, narrowed, with every page
 * above it closed; over coding threads, where there is no dock, the place as a page.
 */
export function useKinOpenPlace(target: KinWorkTarget) {
  const navigation = useNavigation();
  return (place: KinWorkPlace, narrow?: KinTasksNarrow) => {
    if (readKinIsHome() && kinTabInDock(target, place)) {
      const held = appAtomRegistry.get(kinHomeTabAtom);
      appAtomRegistry.set(kinHomeTabAtom, {
        tab: place,
        tasks: place === "tasks" ? (narrow ?? null) : held.tasks,
        docs: place === "docs" ? (narrow ?? null) : held.docs,
        opened: held.opened + 1,
      });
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

/**
 * "See all" of a list shown on a record: where the places are tabs, the list over the tab it
 * belongs to, with the record closed, so Back returns to that tab; a page over the record otherwise.
 */
export function useKinOpenPlaceList(target: KinWorkTarget) {
  const navigation = useNavigation();
  return (place: "money" | "docs", open: KinListOpen) => {
    const params = {
      environmentId: String(target.environmentId),
      orgId: String(target.orgId),
      list: open.list,
      filter: JSON.stringify(open.filter),
    };
    const state = navigation.getState();
    const home = state?.routes[0];
    if (
      !readKinIsHome() ||
      !kinTabInDock(target, place) ||
      state === undefined ||
      home === undefined
    ) {
      navigation.dispatch(StackActions.push("KinList", params));
      return;
    }
    const held = appAtomRegistry.get(kinHomeTabAtom);
    appAtomRegistry.set(kinHomeTabAtom, { ...held, tab: place });
    navigation.dispatch(
      CommonActions.reset({ ...state, index: 1, routes: [home, { name: "KinList", params }] }),
    );
  };
}
