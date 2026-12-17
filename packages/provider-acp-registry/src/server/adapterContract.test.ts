import { ProviderInstanceId } from "@t3tools/contracts";
import { makeAcpContractDriver } from "@t3tools/provider-acp/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { AcpRequestError } from "effect-acp/errors";
import { expect, it } from "vite-plus/test";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  ACP_REGISTRY_PROVIDER,
  acpRegistryPromptFailure,
  makeAcpRegistryAdapter,
} from "./adapter.ts";

const FIXTURE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  enabled: true,
  agentId: "fixture-agent",
});

const stubHttpLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({ version: "1.0.0", agents: [] })),
    ),
  ),
);

const acpRegistryLayer = AcpRegistrySupport.layerFromHost.pipe(Layer.provide(stubHttpLayer));

AdapterContract.suite("AcpRegistryAdapter", {
  ...makeAcpContractDriver({
    driver: ACP_REGISTRY_PROVIDER,
    defaultModel: "default",
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        return yield* makeAcpRegistryAdapter({
          instanceId: ProviderInstanceId.make("acp-registry-contract"),
          settings: FIXTURE_SETTINGS,
          environment: {},
          selfInvocation,
          makeRuntime: (input) => Effect.succeed(attach(input)),
        });
      }),
  }),
  layer: acpRegistryLayer,
});

it("preserves Devin's retryable flag on prompt errors", () => {
  const error = new AcpRequestError({
    code: -32021,
    method: "session/prompt",
    errorMessage: "The model ended its turn without a response.",
    data: { "cognition.ai/errorKind": "empty_response", "cognition.ai/retryable": true },
  });

  expect(acpRegistryPromptFailure("devin", error)).toMatchObject({
    class: "provider_error",
    code: "-32021",
    retryable: true,
  });
  expect(acpRegistryPromptFailure("other", error).retryable).toBeNull();
  expect(
    acpRegistryPromptFailure("devin", new AcpRequestError({ ...error, method: "session/new" }))
      .retryable,
  ).toBeNull();
  expect(
    acpRegistryPromptFailure(
      "devin",
      new AcpRequestError({ ...error, data: { "cognition.ai/retryable": false } }),
    ).retryable,
  ).toBe(false);
  expect(
    acpRegistryPromptFailure(
      "devin",
      new AcpRequestError({ ...error, data: { "cognition.ai/retryable": "true" } }),
    ).retryable,
  ).toBeNull();
});
