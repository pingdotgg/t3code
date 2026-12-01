import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";

import * as GitCafeApi from "./GitCafeApi.ts";
import * as GitCafeCredentials from "./GitCafeCredentials.ts";
import * as GitCafeIssueTracker from "./GitCafeIssueTracker.ts";
import * as GitCafePullRequestProvider from "./GitCafePullRequestProvider.ts";
import * as GitCafeSourceControlProvider from "./GitCafeSourceControlProvider.ts";
import * as GitCafeMediaFetch from "./gitCafeMediaFetch.ts";

const services = GitCafeApi.layer.pipe(Layer.provideMerge(GitCafeCredentials.layer));

const makeInstance = Effect.all({
  sourceControl: GitCafeSourceControlProvider.make,
  discovery: GitCafeSourceControlProvider.makeDiscovery,
  pullRequests: GitCafePullRequestProvider.make,
  issues: GitCafeIssueTracker.make,
  fetchMedia: GitCafeMediaFetch.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
