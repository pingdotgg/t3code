import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";
import * as BitbucketDataCenterApi from "./BitbucketDataCenterApi.ts";
import * as BitbucketDataCenterPullRequestProvider from "./BitbucketDataCenterPullRequestProvider.ts";
import * as BitbucketDataCenterSourceControlProvider from "./BitbucketDataCenterSourceControlProvider.ts";

const makeInstance = Effect.all({
  sourceControl: BitbucketDataCenterSourceControlProvider.make,
  discovery: BitbucketDataCenterSourceControlProvider.makeDiscovery,
  pullRequests: BitbucketDataCenterPullRequestProvider.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, BitbucketDataCenterApi.layer),
});
