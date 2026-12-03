import { CommonActions, StackActions, useNavigation } from "@react-navigation/native";
import { kinSearchHitRecord, type KinSearchHitView } from "@t3tools/client-runtime/kin/kinDocs";
import { kinIsDealKey } from "@t3tools/client-runtime/kin/kinDeals";

import { kinLinkPlace } from "./kinLinkStack";
import type { KinWorkTarget } from "./useKinWork";

type Params = ReactNavigation.RootParamList;
type RecordRoute = "KinWorkItem" | "KinClient" | "KinProject" | "KinDoc" | "KinDeal";

/**
 * Opens a task, client, project or doc. Followed from inside one, it opens over that page, so Back
 * retraces each step; one already open below is gone back to rather than opened twice, and one
 * opened from a search or concern sheet takes the sheet's place (`kinLinkPlace`).
 */
export function useKinWorkLink() {
  const navigation = useNavigation();
  const go = <Name extends RecordRoute>(name: Name, params: Params[Name]) => {
    const state = navigation.getState();
    const routes = state?.routes ?? [];
    const place = kinLinkPlace(routes, { name, params });
    if (state === undefined || (!place.again && place.keep === routes.length)) {
      navigation.dispatch(StackActions.push(name, params));
      return;
    }
    const back = place.again ? routes[place.keep] : undefined;
    navigation.dispatch(
      CommonActions.reset({
        ...state,
        index: place.keep,
        routes: [
          ...routes.slice(0, place.keep),
          // The page already open keeps its place on the stack, with what this link asked of it.
          back === undefined ? { name, params } : { ...back, params },
        ],
      }),
    );
  };
  // A deal's key opens the deal, wherever it was followed from.
  return <Name extends RecordRoute>(name: Name, params: Params[Name]) => {
    if (name === "KinWorkItem") {
      const { task, ...rest } = params as Params["KinWorkItem"];
      if (kinIsDealKey(task)) return go("KinDeal", { ...rest, deal: task });
    }
    go(name, params);
  };
}

/** Opens what a search found, as a record link: a doc at the section the words are in, a money entry on its sheet. */
export function useKinOpenHit(target: KinWorkTarget) {
  const openRecord = useKinWorkLink();
  const navigation = useNavigation();
  const base = { environmentId: String(target.environmentId), orgId: String(target.orgId) };
  return (hit: KinSearchHitView) => {
    const record = kinSearchHitRecord(hit);
    // What memory keeps opens where the owner sees and forgets it.
    if (record === null) navigation.navigate("KinMemory", { ...base, find: hit.title });
    else if (record.kind === "doc")
      openRecord("KinDoc", {
        ...base,
        doc: record.key,
        ...(record.section === null ? {} : { section: record.section }),
      });
    else if (record.kind === "client") openRecord("KinClient", { ...base, party: record.key });
    else if (record.kind === "project") openRecord("KinProject", { ...base, project: record.key });
    else openRecord("KinWorkItem", { ...base, task: record.key });
  };
}
