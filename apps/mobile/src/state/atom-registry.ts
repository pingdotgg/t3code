import { scheduleFiberTask } from "@t3tools/client-runtime/platform";
import { groupUpdatesIn } from "@t3tools/client-runtime/state/grouped-updates";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "../lib/foundation-fast-refresh";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

export const appAtomRegistry = AtomRegistry.make({ scheduleTask: scheduleFiberTask });
groupUpdatesIn(appAtomRegistry);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  appAtomRegistry.dispose(),
);
