import { createClickFinderStatusQuery } from "@t3tools/client-runtime/state/click-finder-status";

import { connectionAtomRuntime } from "../connection/runtime";

export const clickFinderStatus = createClickFinderStatusQuery(connectionAtomRuntime);
