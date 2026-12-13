import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import { McpSchema } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as HtmlHandlers from "./handlers.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit } from "./tools.ts";

const makeScope = (
  thread?: McpInvocationContext.McpThreadCaller,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env:html-test"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test",
  thread,
  client: undefined,
});

const threadCaller = (subagent?: boolean): McpInvocationContext.McpThreadCaller => ({
  threadId: ThreadId.make(subagent ? "thread:child" : "thread:top"),
  providerSessionId: "session:html-test",
  providerInstanceId: ProviderInstanceId.make("codex"),
  ...(subagent !== undefined ? { subagent } : {}),
});

describe("HtmlRenderToolkit subagent guard", () => {
  it.effect("hides html_render from delegated subagents while keeping html_preview visible", () =>
    Effect.gen(function* () {
      const renderEnabled = Context.getOrUndefined(
        HtmlRenderToolkit.tools.html_render.annotations,
        McpSchema.EnabledWhen,
      );
      const previewEnabled = Context.getOrUndefined(
        HtmlPreviewToolkit.tools.html_preview.annotations,
        McpSchema.EnabledWhen,
      );
      assert.isDefined(renderEnabled);
      assert.isDefined(previewEnabled);

      const client = { protocolVersion: "2025-06-18", capabilities: {} };
      const check = (
        fn: (profile: typeof client) => boolean,
        scope: McpInvocationContext.McpInvocationScope,
      ) =>
        Effect.sync(() => fn(client)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

      assert.isTrue(yield* check(renderEnabled!, makeScope(threadCaller(false))));
      assert.isFalse(yield* check(renderEnabled!, makeScope(threadCaller(true))));
      assert.isFalse(yield* check(renderEnabled!, makeScope(undefined)));

      assert.isTrue(yield* check(previewEnabled!, makeScope(threadCaller(true))));
      assert.isFalse(yield* check(previewEnabled!, makeScope(undefined)));
    }),
  );

  it.effect(
    "refuses direct html_render calls from delegated subagents and allows top-level threads",
    () =>
      Effect.gen(function* () {
        let published = 0;
        const htmlRenderLayer = Layer.succeed(
          HtmlRender.HtmlRender,
          HtmlRender.HtmlRender.of({
            prepare: () => Effect.die("unused"),
            publish: () =>
              Effect.sync(() => {
                published += 1;
                return { attachmentId: "att:1", title: "Chart", height: 320 };
              }),
            preview: () => Effect.die("unused"),
          }),
        );
        const baseLayer = Layer.mergeAll(liveThreadsLayer, htmlRenderLayer);
        yield* Effect.gen(function* () {
          const toolkit = yield* HtmlRenderToolkit.pipe(
            Effect.provide(McpToolAccess.HandlersLayer.layer(HtmlHandlers.layerRender)),
          );
          const runRender = (scope: McpInvocationContext.McpInvocationScope) =>
            toolkit.handle("html_render", { html: "<p>hi</p>", title: "Chart", height: 320 }).pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((results) => results.at(-1)!),
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            );

          const childResult = yield* runRender(makeScope(threadCaller(true)));
          expect(childResult).toMatchObject({
            isFailure: true,
            result: {
              code: "invalid_request",
              message: expect.stringContaining("not user-facing"),
            },
          });
          assert.equal(published, 0);

          const topResult = yield* runRender(makeScope(threadCaller(false)));
          expect(topResult).toMatchObject({
            isFailure: false,
            result: { htmlRender: { attachmentId: "att:1" } },
          });
          assert.equal(published, 1);
        }).pipe(Effect.provide(baseLayer));
      }),
  );
});
