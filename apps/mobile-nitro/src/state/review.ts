import {
  createReviewCheckoutAtom,
  createReviewEnvironmentAtoms,
} from "@t3tools/client-runtime/state/review";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { filesystemEnvironment } from "./filesystem.ts";
import { environmentThreadDetails } from "./threads.ts";
import { vcsEnvironment } from "./vcs.ts";

export const reviewCheckoutAtom = createReviewCheckoutAtom(
  filesystemEnvironment,
  vcsEnvironment,
  environmentThreadDetails.quietThreadAtom,
);

/** Git diff previews for a thread's folder, as apps/mobile's review reads them. */
export const reviewEnvironment = createReviewEnvironmentAtoms(connectionAtomRuntime);
