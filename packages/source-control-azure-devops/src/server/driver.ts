import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";

import * as AzureDevOpsIssueTracker from "./AzureDevOpsIssueTracker.ts";
import * as AzureDevOpsPullRequestProvider from "./AzureDevOpsPullRequestProvider.ts";
import * as AzureDevOpsServer from "./AzureDevOpsServer.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";

const makeInstance = Effect.all({
  sourceControl: AzureDevOpsSourceControlProvider.make,
  discovery: AzureDevOpsSourceControlProvider.makeDiscovery,
  pullRequests: AzureDevOpsPullRequestProvider.make,
  issues: AzureDevOpsIssueTracker.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, AzureDevOpsServer.layer),
});
