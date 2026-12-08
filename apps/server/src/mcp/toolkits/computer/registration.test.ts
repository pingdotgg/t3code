import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import * as ComputerUse from "../../../computerUse/ComputerUse.ts";
import * as Driver from "../../../computerUse/Driver.ts";
import type { WorkerRequest } from "../../../computerUse/protocol.ts";
import * as DesktopTelemetryReceiver from "../../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as ComputerHandlers from "./handlers.ts";
import { ComputerContentToolkit } from "./tools.ts";

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("computer-test"),
  requestNamespace: "claude-test",
  issuedAt: 1,
  capabilities: new Set(["orchestration", "computer"]),
  thread: {
    threadId: ThreadId.make("thread-test"),
    providerSessionId: "claude-test",
    // liveThreadsLayer's shells belong to this instance, so actions see a live caller.
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};
const client = McpSchema.McpServerClient.of({
  clientInfo: { name: "computer-test", version: "1" },
  clientId: 1,
  clientCapabilities: {},
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "computer-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9ZkAAAAASUVORK5CYII=";
const layerComputerUse = (calls: WorkerRequest[], failingAction?: number) =>
  ComputerUse.layer.pipe(
    Layer.provide(
      Layer.succeed(Driver.Driver, {
        withSession: (effect) => effect,
        execute: (request) =>
          Effect.sync(() => {
            calls.push(request);
            if (
              request.kind === "action" &&
              calls.filter((call) => call.kind === "action").length === failingAction
            )
              return { ok: false as const, code: "input_requires_foreground" as const };
            if (request.kind === "action" && request.action.kind === "move")
              return { ok: true as const, via: "pointer_event" as const };
            return request.kind !== "snapshot"
              ? { ok: true as const }
              : {
                  ok: true as const,
                  snapshot: {
                    app: "Calculator",
                    pid: 42,
                    truncated: false,
                    elements: ["7", "8", "9", "Multiply"].map((name, index) => ({
                      ref: index + 1,
                      role: "button",
                      name,
                      value: null,
                      enabled: true,
                      editable: false,
                      actions: ["press"],
                      path: [0, index],
                      stableId: `private-id-${index}`,
                      bounds: { x: index * 30, y: 0, width: 30, height: 30 },
                      description: null,
                      states: [],
                      depth: 1,
                    })),
                    offscreen: 0,
                    frontmost: false,
                    ...(request.includeImage
                      ? {
                          image: {
                            data: png,
                            mimeType: "image/png" as const,
                            width: 1,
                            height: 1,
                            window: { id: 7, bounds: { x: 0, y: 0, width: 30, height: 30 } },
                          },
                        }
                      : {}),
                  },
                };
          }),
      }),
    ),
    Layer.provideMerge(
      ServerSettings.layerTest({
        enableAgentComputerAccess: true,
        enableComputerScreenCapture: true,
        computerUseAllowedApps: ["Calculator"],
      }),
    ),
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, DesktopTelemetryReceiver.layerTest()),
    ),
  );

const layerTest = (calls: WorkerRequest[], failingAction?: number) =>
  McpHttpServer.layerComputerTools.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerComputerUse(calls, failingAction)),
    Layer.provideMerge(liveThreadsLayer),
  );

it.effect("exposes computer tools with image content and session-bound action receipts", () => {
  const calls: WorkerRequest[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.map(({ tool }) => tool.name).toSorted()).toEqual([
      "computer_action",
      "computer_open",
      "computer_snapshot",
      "computer_status",
    ]);
    const shot = yield* server.callTool({
      name: "computer_snapshot",
      arguments: { app: "Calculator", includeImage: true },
    });
    expect(shot.isError).toBe(false);
    expect(shot.content.map((item) => item.type)).toEqual(["text", "image"]);
    const text = (shot.content[0] as { text: string }).text;
    // Tree paths and native identifiers stay on the server.
    expect(text).toContain('[1] button "7" {press}');
    expect(text).not.toContain("private-id");
    expect(text).not.toContain(png);
    const snapshotId = /snapshotId=([\w-]+)/.exec(text)![1];
    const args = {
      snapshotId,
      steps: [{ ref: 1, action: "click" }],
    };
    const result = yield* server.callTool({ name: "computer_action", arguments: args });
    expect(result.isError).toBe(false);
    const acted = (result.content[0] as { text: string }).text;
    expect(acted).toMatch(
      /^Completed 1 of 1 steps \(accessibility\)\.\n\nCalculator snapshotId=[\w-]+ \(4 elements; app is in the background\)\nNo changes since the snapshot you acted on\.$/,
    );
    const duplicate = yield* server.callTool({ name: "computer_action", arguments: args });
    expect(duplicate.isError).toBe(true);
    const full = yield* server.callTool({
      name: "computer_action",
      arguments: { ...args, snapshotId: /snapshotId=([\w-]+)/.exec(acted)![1], fullSnapshot: true },
    });
    expect((full.content[0] as { text: string }).text).toContain('[1] button "7" {press}');
    expect(calls.filter((call) => call.kind === "action")).toHaveLength(2);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(layerTest(calls)),
  );
});

it.effect(
  "denies callers without the computer capability, external callers, malformed input and revoked capture permission before native work",
  () => {
    const calls: WorkerRequest[] = [];
    const withoutCapability: McpInvocationContext.McpInvocationScope = {
      ...invocation,
      capabilities: new Set(["orchestration"]),
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const settings = yield* ServerSettings.ServerSettingsService;
      // Discovery hides computer tools when the session lacks the computer capability.
      const missingCapability = yield* server
        .callTool({ name: "computer_snapshot", arguments: { app: "Calculator" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, withoutCapability),
          Effect.flip,
        );
      expect(missingCapability.message).toContain("Tool 'computer_snapshot' not found");
      // Behind discovery, the handler maps a missing computer capability to ComputerUseError("disabled").
      const built = yield* ComputerContentToolkit;
      const direct = yield* built
        .handle("computer_snapshot", { app: "Calculator" })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(McpInvocationContext.McpInvocationContext, withoutCapability),
          Effect.flip,
        );
      expect(direct).toMatchObject({ _tag: "ComputerUseError", code: "disabled" });
      // Computer tools act as their calling thread, so outside clients are not offered them at all.
      const external = yield* server
        .callTool({ name: "computer_snapshot", arguments: { app: "Calculator" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...invocation,
            thread: undefined,
          }),
          Effect.flip,
        );
      expect(external.message).toContain("Tool 'computer_snapshot' not found");
      const invalid = yield* server.callTool({ name: "computer_snapshot", arguments: { app: 42 } });
      expect(invalid.isError).toBe(true);
      yield* settings.updateSettings({ enableComputerScreenCapture: false });
      const denied = yield* server.callTool({
        name: "computer_snapshot",
        arguments: { app: "Calculator", includeImage: true },
      });
      expect(denied.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }).pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(ComputerHandlers.layerContent)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(layerTest(calls)),
    );
  },
);

it.effect("tells the agent why a step stopped the batch, with the app as it is now", () => {
  const calls: WorkerRequest[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const shot = yield* server.callTool({
      name: "computer_snapshot",
      arguments: { app: "Calculator" },
    });
    const snapshotId = /snapshotId=([\w-]+)/.exec((shot.content[0] as { text: string }).text)![1];
    const result = yield* server.callTool({
      name: "computer_action",
      arguments: {
        snapshotId,
        steps: [
          { ref: 1, action: "click" },
          { ref: 2, action: "click", foreground: true },
        ],
      },
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain("Failed to encode");
    expect(text).toMatch(
      /^Completed 1 of 2 steps \(accessibility\)\.\nStep 2 stopped the batch: .+/,
    );
    expect(text).toContain("Calculator snapshotId=");
    expect(result.isError).toBe(false);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(layerTest(calls, 2)),
  );
});

it.effect(
  "says when a hover posted in the background changed nothing, and what to do instead",
  () => {
    const calls: WorkerRequest[] = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const act = (snapshotText: string, steps: ReadonlyArray<Record<string, unknown>>) =>
        server
          .callTool({
            name: "computer_action",
            arguments: { snapshotId: /snapshotId=([\w-]+)/.exec(snapshotText)![1], steps },
          })
          .pipe(Effect.map((result) => (result.content[0] as { text: string }).text));
      const shot = yield* server.callTool({
        name: "computer_snapshot",
        arguments: { app: "Calculator" },
      });
      const hovered = yield* act((shot.content[0] as { text: string }).text, [
        { ref: 1, action: "hover" },
      ]);
      expect(hovered).toContain("No changes since the snapshot you acted on.");
      expect(hovered).toContain("only under the user's real pointer");
      // A click delivered through accessibility is not a hover, so it gets no note.
      const clicked = yield* act(hovered, [{ ref: 1, action: "click" }]);
      expect(clicked).toContain("Completed 1 of 1 steps (accessibility)");
      expect(clicked).not.toContain("real pointer");
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(layerTest(calls)),
    );
  },
);
