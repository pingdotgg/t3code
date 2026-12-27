import * as Effect from "effect/Effect";

import * as CabriCodeApi from "./CabriCodeApi.ts";
import * as CabriCodeIssueTracker from "./CabriCodeIssueTracker.ts";

/**
 * The cloud's native tracker over its typed API. Needs the platform HttpClient, and the server's
 * `IssueTrackerHost` for the address and key: the ones saved in Settings, or the linked cloud's.
 */
export const make = CabriCodeIssueTracker.make.pipe(
  Effect.provideServiceEffect(CabriCodeApi.CabriCodeApi, CabriCodeApi.make),
);
