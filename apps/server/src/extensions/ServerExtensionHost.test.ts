import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { registerServerExtension as noExtension } from "@t3tools/extension/server";
import type { ExtensionContracts, ExtensionError } from "@t3tools/extension-api";
import type { RegisterServerExtension } from "@t3tools/extension-api/server";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { extensionContracts } from "../../../../packages/extension-api/fixtures/example/contracts.ts";
import { registerServerExtension } from "../../../../packages/extension-api/fixtures/example/server.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as ServerExtensionHost from "./ServerExtensionHost.ts";

const example = registerServerExtension as unknown as RegisterServerExtension;

const services = Layer.mergeAll(
  Layer.succeed(SignedHttpClient.SignedHttpClient, {
    baseUrl: Effect.succeedNone,
  } as unknown as SignedHttpClient.SignedHttpClient["Service"]),
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-extension")),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
  ServerSecretStore.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-extension-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const contracts = extensionContracts as unknown as ExtensionContracts;

const host = (register: RegisterServerExtension) =>
  ServerExtensionHost.make(contracts, register).pipe(Effect.scoped, Effect.provide(services));

const call = (
  handlers: Readonly<Record<string, unknown>>,
  tag: string,
  payload: unknown,
): Effect.Effect<unknown, ExtensionError> =>
  (handlers[tag] as (payload: unknown, options: unknown) => Effect.Effect<unknown, ExtensionError>)(
    payload,
    {},
  );

it.effect("without an extension, nothing is registered", () =>
  Effect.gen(function* () {
    const running = yield* ServerExtensionHost.make(null, noExtension).pipe(
      Effect.provide(services),
    );
    assert.isTrue(Option.isNone(running.activeId));
    assert.deepStrictEqual(Object.keys(running.rpcHandlers), []);
    assert.lengthOf(running.tools, 0);
  }),
);

it.effect("runs the example extension: its RPCs, settings and agent tool", () =>
  Effect.gen(function* () {
    const running = yield* host(example);
    assert.deepStrictEqual(running.activeId, Option.some("example"));
    assert.deepStrictEqual(yield* call(running.rpcHandlers, "ext.example.ping", { name: "Ada" }), {
      greeting: "Hello, Ada",
      environmentId: "environment-extension",
    });
    assert.deepStrictEqual(
      yield* call(running.rpcHandlers, "ext.example.rename", { name: "Grace" }),
      { name: "Grace" },
    );
    const refused = yield* call(running.rpcHandlers, "ext.example.rename", { name: " " }).pipe(
      Effect.match({ onFailure: (error) => error.code, onSuccess: () => "succeeded" }),
    );
    assert.strictEqual(refused, "invalid_request");
    assert.deepStrictEqual(
      running.tools.map((tool) => [tool.name, tool.access]),
      [["ext_example_greet", "read"]],
    );
    assert.deepStrictEqual(yield* running.tools[0]!.handle({ name: "Lin" }), {
      greeting: "Hello, Lin",
    });
  }),
);

it.effect("disables an extension whose registration is incomplete, and keeps going", () =>
  Effect.gen(function* () {
    const failing: RegisterServerExtension = () => Effect.fail("boom");
    const partial: RegisterServerExtension = (ctx) =>
      ctx.handle({ "ext.example.ping": () => Effect.succeed({}) } as never);
    const badTool: RegisterServerExtension = (ctx) =>
      Effect.andThen(
        ctx.handle({
          "ext.example.ping": () => Effect.succeed({}),
          "ext.example.rename": () => Effect.succeed({}),
        } as never),
        ctx.addAgentTool({
          name: "greet",
          description: "",
          parameters: undefined as never,
          success: undefined as never,
          access: "read",
          handle: () => Effect.succeed({}),
        }),
      );
    for (const register of [failing, partial, badTool]) {
      const running = yield* host(register);
      assert.isTrue(Option.isNone(running.activeId));
      assert.lengthOf(running.tools, 0);
      const exit = yield* Effect.exit(call(running.rpcHandlers, "ext.example.ping", { name: "x" }));
      assert.isTrue(Exit.hasDies(exit));
    }
  }),
);
