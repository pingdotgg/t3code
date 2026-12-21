import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabCliCredentials from "./GitLabCliCredentials.ts";
import * as GitLabCredentials from "./GitLabCredentials.ts";
import * as GitLabHttpApi from "./GitLabHttpApi.ts";
import * as GitLabIssueTracker from "./GitLabIssueTracker.ts";
import * as GitLabMediaFetch from "./gitLabMediaFetch.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

const httpServices = Layer.mergeAll(
  GitLabCredentials.layer,
  GitLabCliCredentials.layer,
  GitLabHttpApi.layer,
);
const cliServices = GitLabCli.layer.pipe(Layer.provideMerge(httpServices));
const services = GitLabPullRequestCli.layer.pipe(Layer.provideMerge(cliServices));

const makeInstance = Effect.all({
  sourceControl: GitLabSourceControlProvider.make,
  discovery: GitLabSourceControlProvider.makeDiscovery,
  pullRequests: GitLabPullRequestProvider.make,
  fetchMedia: GitLabMediaFetch.make,
  issues: GitLabIssueTracker.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
