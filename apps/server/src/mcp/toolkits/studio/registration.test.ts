import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import {
  StudioAutomationBroker,
  StudioAutomationError,
  type StudioAutomationInvokeInput,
} from "../../../studio/StudioAutomationBroker.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { StudioInspectAppMetadata, StudioRunCommandMetadata } from "./tools.ts";

const threadId = ThreadId.make("thread-studio-test");
const scope = (studio: boolean): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-studio-test"),
  requestNamespace: "provider-session-studio-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-studio-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 1,
  studio,
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const png = Buffer.alloc(24);
png.writeUInt32BE(0x89504e47, 0);
png.writeUInt32BE(0x0d0a1a0a, 4);
png.writeUInt32BE(0x49484452, 12);
png.writeUInt32BE(320, 16);
png.writeUInt32BE(200, 20);

const answer = (input: StudioAutomationInvokeInput) => {
  switch (input.method) {
    case "ui.screenshot":
      return Effect.succeed({ base64: png.toString("base64") });
    case "document.inspect":
      return Effect.succeed({ layers: [{ name: "Background" }] });
    default:
      return Effect.fail(new StudioAutomationError({ reason: "not-open", message: "No app." }));
  }
};

const layerWith = (broker: Layer.Layer<never> | Layer.Layer<StudioAutomationBroker>) =>
  McpHttpServer.layerStudioToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provideMerge(broker),
  );

const layerBroker = Layer.succeed(StudioAutomationBroker, {
  connect: () => Stream.empty,
  report: () => Effect.void,
  respond: () => Effect.void,
  invoke: answer,
  hosts: Effect.succeed([]),
});

const isRunMetadata = Schema.is(StudioRunCommandMetadata);

const layerRunBroker = Layer.succeed(StudioAutomationBroker, {
  connect: () => Stream.empty,
  report: () => Effect.void,
  respond: () => Effect.void,
  invoke: (input) =>
    input.method === "engine.execute"
      ? Effect.succeed({ spectrogramPngBase64: png.toString("base64"), measurements: {} })
      : answer(input),
  hosts: Effect.succeed([]),
});

const call = (name: string, args: Record<string, unknown>, studio = true) =>
  Effect.flatMap(McpServer.McpServer, (server) => server.callTool({ name, arguments: args })).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope(studio)),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

describe("studio tools through the MCP server", () => {
  it.layer(layerWith(layerBroker))((it) => {
    it.effect("registers all six and returns errors, JSON and images as clients expect", () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        expect(server.tools.map(({ tool }) => tool.name).toSorted()).toEqual([
          "studio_get_status",
          "studio_inspect_app",
          "studio_list_commands",
          "studio_list_packs",
          "studio_open_app",
          "studio_run_command",
        ]);

        const missing = yield* call("studio_list_commands", { query: "rect" });
        expect(missing.isError).toBe(true);
        expect(textOf(missing)).toBe(
          "This thread has no Studio tab open. Call studio_open_app first.",
        );

        const ran = yield* call("studio_run_command", { command: "x" });
        expect(ran.isError).toBe(true);
        expect(textOf(ran)).toContain("studio_open_app");

        const inspect = server.tools.find(({ tool }) => tool.name === "studio_inspect_app")?.tool;
        expect(inspect?.outputSchema).toMatchObject({
          type: "object",
          properties: { aspect: {}, data: {}, total: {}, truncated: {}, next: {}, screenshot: {} },
        });
        const isMetadata = Schema.is(StudioInspectAppMetadata);

        const document = yield* call("studio_inspect_app", { aspect: "document" });
        expect(document.isError).toBe(false);
        expect(document.content.map((block) => block.type)).toEqual(["text"]);
        expect(document.structuredContent).toEqual({
          aspect: "document",
          data: { layers: [{ name: "Background" }] },
          truncated: false,
        });
        expect(isMetadata(document.structuredContent)).toBe(true);

        // The paging inputs reach the handler, and `total` is in the advertised output.
        const paged = yield* call("studio_inspect_app", {
          aspect: "document",
          resultPath: "layers",
          offset: 0,
          limit: 1,
        });
        expect(paged.isError).toBe(false);
        expect(paged.structuredContent).toEqual({
          aspect: "document",
          data: [{ name: "Background" }],
          total: 1,
          truncated: false,
        });
        expect(isMetadata(paged.structuredContent)).toBe(true);
        const noIds = yield* call("studio_inspect_app", {
          aspect: "document",
          resultPath: "layers",
          ids: true,
        });
        expect(textOf(noIds)).toContain("without an id");

        const shot = yield* call("studio_inspect_app", { aspect: "screenshot" });
        expect(shot.isError).toBe(false);
        expect(shot.content.map((block) => block.type)).toEqual(["text", "image"]);
        expect(shot.structuredContent).toMatchObject({
          screenshot: { mimeType: "image/png", width: 320, height: 200 },
        });
        expect(isMetadata(shot.structuredContent)).toBe(true);
        expect(shot.structuredContent).not.toHaveProperty("screenshot.data");

        // A failure has no structured content, which would not match the output schema.
        const failed = yield* call("studio_inspect_app", { aspect: "ui" });
        expect(failed.isError).toBe(true);
        expect(failed.structuredContent).toBeUndefined();
        expect(textOf(failed)).toBe(
          "This thread has no Studio tab open. Call studio_open_app first.",
        );

        // While Studio is off the tools are hidden, so a call cannot reach them.
        const off = yield* call("studio_get_status", {}, false).pipe(Effect.flip);
        expect(off.message).toContain("not found");
        const offInspect = yield* call("studio_inspect_app", { aspect: "ui" }, false).pipe(
          Effect.flip,
        );
        expect(offInspect.message).toContain("not found");
      }),
    );
  });

  it.layer(layerWith(layerRunBroker))((it) => {
    it.effect("returns a command's images as image content beside the look screenshot", () =>
      Effect.gen(function* () {
        const ran = yield* call("studio_run_command", { command: "audio.preview", look: true });
        expect(ran.isError).toBe(false);
        expect(ran.content.map((block) => block.type)).toEqual(["text", "image", "image"]);
        expect(ran.structuredContent).toMatchObject({
          result: { spectrogramPngBase64: "[image, 320x200, in this result]" },
          media: [{ type: "image", mimeType: "image/png", width: 320, height: 200 }],
          screenshot: { width: 320 },
        });
        expect(ran.structuredContent).not.toHaveProperty("media.0.data");
        expect(isRunMetadata(ran.structuredContent)).toBe(true);
      }),
    );
  });

  it.layer(layerWith(Layer.empty))((it) => {
    it.effect("says Studio is unavailable when the server has no broker", () =>
      Effect.gen(function* () {
        const result = yield* call("studio_get_status", {});
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("cannot reach Studio windows");
      }),
    );
  });
});
