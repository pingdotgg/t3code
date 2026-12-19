import * as Effect from "effect/Effect";

import * as JiraApi from "./JiraApi.ts";
import * as JiraIssueTracker from "./JiraIssueTracker.ts";

/**
 * The Jira tracker needs the platform HttpClient and the server's `IssueTrackerHost`
 * for the account saved in Settings.
 */
export const make = JiraIssueTracker.make.pipe(
  Effect.provideServiceEffect(JiraApi.JiraApi, JiraApi.make),
);
