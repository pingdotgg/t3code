import {
  createIssueTrackerEnvironmentAtoms,
  createMergedIssueTrackerConnectionsAtoms,
} from "@t3tools/client-runtime/state/issue-trackers";
import { createSourceControlEnvironmentAtoms } from "@t3tools/client-runtime/state/source-control";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { formatQueryError } from "./forge.ts";

/** Source control providers each server found, and the app sign-in flow for hosts that have one. */
export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(connectionAtomRuntime);

/** Standalone issue trackers (Linear, Jira): their credentials and project bindings. */
export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);

/** Every environment's standalone trackers, read together for the teams Issues can browse. */
export const mergedIssueTrackerConnections = createMergedIssueTrackerConnectionsAtoms(
  issueTrackerEnvironment.connections,
  formatQueryError,
);
