import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { PipelineFeishuInvalid } from "@t3tools/contracts/pipelineFeishu";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../../auth/http.ts";
import * as Bridge from "./bridge.ts";
import * as Threads from "./threads.ts";

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);
const authorize = Effect.fn("pipelineFeishu.authorize")(function* (
  id: string,
  ...scopes: readonly AuthEnvironmentScope[]
) {
  yield* annotateEnvironmentRequest(id);
  for (const scope of scopes) yield* requireEnvironmentScope(scope);
  yield* noStore;
});
const internal = (cause: unknown) => failEnvironmentInternal("internal_error", cause);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "pipelineFeishu",
  Effect.fnUntraced(function* (handlers) {
    const bridge = yield* Bridge.FeishuBridge;
    const threads = yield* Threads.FeishuThreads;
    return handlers
      .handle("config", ({ endpoint }) =>
        authorize(endpoint.identifier, AuthProvidersManageScope).pipe(
          Effect.andThen(bridge.config()),
        ),
      )
      .handle("setConfig", ({ endpoint, payload }) =>
        authorize(endpoint.identifier, AuthSettingsWriteScope, AuthProvidersManageScope).pipe(
          Effect.andThen(bridge.setConfig(payload)),
          Effect.catchTags({
            SqlError: internal,
            SchemaError: () => new PipelineFeishuInvalid({ code: "config" }),
            ProjectStoreV2Error: internal,
          }),
        ),
      )
      .handle("status", ({ endpoint }) =>
        authorize(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(bridge.status()),
        ),
      )
      .handle("testConnection", ({ endpoint }) =>
        authorize(endpoint.identifier, AuthProvidersManageScope).pipe(
          Effect.andThen(bridge.testConnection()),
        ),
      )
      .handle("tickets", ({ endpoint }) =>
        authorize(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(bridge.tickets()),
          Effect.catchTags({ SqlError: internal, SchemaError: internal }),
        ),
      )
      .handle("notify", ({ endpoint, payload }) =>
        authorize(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(bridge.notifyOwner(payload)),
        ),
      )
      .handle("prepareThread", ({ endpoint, params }) =>
        authorize(endpoint.identifier, AuthOrchestrationReadScope).pipe(
          Effect.andThen(threads.prepareThread(params.id)),
          Effect.catchTags({
            ProjectStoreV2Error: internal,
            SqlError: internal,
            SchemaError: internal,
            PipelineKnowledgeInvalid: internal,
            ThreadLaunchError: internal,
            ServerSettingsError: internal,
            ThreadManagementProviderInstanceDisabledError: () =>
              new PipelineFeishuInvalid({ code: "model" }),
          }),
        ),
      )
      .handle("startThread", ({ endpoint, params }) =>
        authorize(endpoint.identifier, AuthOrchestrationOperateScope).pipe(
          Effect.andThen(threads.startThread(params.id)),
          Effect.catchTags({
            ProjectStoreV2Error: internal,
            SqlError: internal,
            SchemaError: internal,
            PipelineKnowledgeInvalid: internal,
            ThreadLaunchError: internal,
            ServerSettingsError: internal,
            ThreadManagementProviderInstanceDisabledError: () =>
              new PipelineFeishuInvalid({ code: "model" }),
          }),
        ),
      );
  }),
);
