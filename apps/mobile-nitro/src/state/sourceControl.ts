import { createIssueTrackerEnvironmentAtoms } from "@t2code/client-runtime/state/issue-trackers";
import { createSourceControlEnvironmentAtoms } from "@t2code/client-runtime/state/source-control";

import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Source control providers each server found, and the app sign-in flow for hosts that have one. */
export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(connectionAtomRuntime);

/** Standalone issue trackers (Linear, Jira): their credentials and project bindings. */
export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);
