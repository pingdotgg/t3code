import { liveActivityEnvironmentId } from "@t3tools/client-runtime/state/thread-alert-kinds";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { environmentCatalog } from "../../connection/catalog";
import { mobilePreferencesAtom } from "../../state/preferences";

export const liveActivityEnvironmentAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return undefined;
  return liveActivityEnvironmentId(
    preferences.value.threadListFilters?.environmentId,
    get(environmentCatalog.catalogValueAtom),
  );
});
