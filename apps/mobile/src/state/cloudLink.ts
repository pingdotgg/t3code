import { createCloudLinkStateAtom } from "@t3tools/client-runtime/cloud-link";

import { connectionAtomRuntime } from "../connection/runtime";

/** An environment's T3 Connect link. Only a session with the relay read scope may ask for it. */
export const cloudLinkStateAtom = createCloudLinkStateAtom(connectionAtomRuntime);
