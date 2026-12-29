import { createClickFinderStatusQuery } from "@t3tools/client-runtime/state/click-finder-status";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const clickFinderStatus = createClickFinderStatusQuery(connectionAtomRuntime);
