import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ExtensionTool } from "@t3tools/extension-api/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { extensionHandlers, extensionToolkit } from "./tools.ts";

const greet: ExtensionTool = {
  name: "ext_example_greet",
  description: "Greets someone by name.",
  parameters: Schema.Struct({ name: Schema.String }),
  success: Schema.Struct({ greeting: Schema.String }),
  access: "read",
  handle: ({ name }: { readonly name: string }) =>
    name === ""
      ? Effect.fail({ code: "invalid_request", message: "Name a person." })
      : Effect.succeed({ greeting: `Hello, ${name}` }),
};

const scope = (thread: boolean) =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment:extension"),
    requestNamespace: "session:extension",
    ...(thread
      ? {
          thread: {
            threadId: ThreadId.make("thread:extension"),
            providerSessionId: "session:extension",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        }
      : {}),
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 0,
  } as McpInvocationContext.McpInvocationScope);

const call = (thread: boolean, input: Record<string, unknown>) => {
  const toolkit = extensionToolkit([greet]);
  return Effect.gen(function* () {
    const handlers = yield* toolkit;
    return yield* handlers.handle("ext_example_greet" as never, input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts): unknown => parts.at(-1)?.result),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(extensionHandlers(toolkit, [greet])).pipe(
        Layer.provideMerge(scope(thread)),
      ),
    ),
  );
};

it("advertises an extension tool as read-only under its own name", () => {
  const tool = extensionToolkit([greet]).tools["ext_example_greet"];
  expect(tool?.description).toBe("Greets someone by name.");
  expect(tool === undefined ? undefined : Context.get(tool.annotations, Tool.Readonly)).toBe(true);
});

it.effect("runs a read tool for a calling thread and reports its failures in words", () =>
  Effect.gen(function* () {
    expect(yield* call(true, { name: "Ada" })).toEqual({ greeting: "Hello, Ada" });
    expect(yield* call(true, { name: "" })).toMatchObject({
      code: "invalid_request",
      message: "Name a person.",
    });
    expect(yield* call(false, { name: "Ada" })).toMatchObject({
      code: "thread_credential_required",
    });
  }),
);
