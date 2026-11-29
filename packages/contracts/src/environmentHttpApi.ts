import * as HttpApi from "effect/http-api/HttpApi";

import {
  EnvironmentMetadataHttpApi,
  EnvironmentAuthHttpApi,
  EnvironmentMcpOAuthHttpApi,
  EnvironmentConnectHttpApi,
  EnvironmentPeerLinkHttpApi,
} from "./environmentHttpCore.ts";

import {
  EnvironmentOrchestrationHttpApi,
  EnvironmentProjectsHttpApi,
  EnvironmentPullRequestsHttpApi,
  EnvironmentVoiceHttpApi,
  EnvironmentWebhooksHttpApi,
} from "./environmentHttpFeatures.ts";

export class EnvironmentHttpApi extends HttpApi.make("environment")
  .add(EnvironmentMetadataHttpApi)
  .add(EnvironmentAuthHttpApi)
  .add(EnvironmentMcpOAuthHttpApi)
  .add(EnvironmentOrchestrationHttpApi)
  .add(EnvironmentPullRequestsHttpApi)
  .add(EnvironmentProjectsHttpApi)
  .add(EnvironmentVoiceHttpApi)
  .add(EnvironmentConnectHttpApi)
  .add(EnvironmentWebhooksHttpApi)
  .add(EnvironmentPeerLinkHttpApi) {}
