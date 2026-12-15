import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import { keepContent, layerStoreMemory } from "./artifacts.testkit.ts";
import * as Snaps from "./Snaps.ts";
import * as SnapTools from "./SnapTools.ts";

const environmentId = EnvironmentId.make("snap-tools-environment");

const outsideClient: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:snap-tools",
  thread: undefined,
  client: { sessionId: "snap-tools", label: "Claude Code", access: "full-access" },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "snap-tools", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "snap-tools", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const layerSnaps = Snaps.layer.pipe(
  Layer.provideMerge(layerStoreMemory),
  Layer.provide(
    Layer.succeed(ArtifactOrigin.ArtifactOrigin, {
      thread: () => Effect.succeed(null),
      activeRun: () => Effect.succeed(null),
      runProvider: () => Effect.succeed(null),
      repositoryKey: () => Effect.succeed(null),
      titles: () => Effect.succeed(new Map()),
    }),
  ),
);

const layerServer = McpHttpServer.toolkitRegistration(SnapTools.SnapToolkit, SnapTools.layer).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(layerSnaps),
  Layer.provide(PreviewAutomationBroker.layer),
  Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "snap-tools-" })),
);

const call = (name: string, args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) => server.callTool({ name, arguments: args })).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, outsideClient),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

it.layer(layerServer)("SnapTools", (it) => {
  // A picture in the JSON would reach some models as megabytes of text.
  it.effect("hands the picture to the model as an image, and only its words as JSON", () =>
    Effect.gen(function* () {
      const number = yield* keepContent("snap", "picture bytes", {
        draft: {
          kind: "snap",
          title: "button cut off",
          words: "button cut off",
          facts: [["Taken from", "A browser tab"]],
        },
      });
      const result = yield* call("snap_read", { number });
      expect(result.isError).toBe(false);
      const [text, image, ...rest] = result.content;
      expect(rest).toEqual([]);
      expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
      expect(new TextDecoder().decode((image as { data: Uint8Array }).data)).toBe("picture bytes");
      expect(JSON.parse((text as { text: string }).text)).toMatchObject({
        number,
        words: "button cut off",
        facts: [["Taken from", "A browser tab"]],
        fixed: null,
        picture: "The image below",
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain(
        Buffer.from("picture bytes").toString("base64"),
      );
    }),
  );

  it.effect("keeps an agent's picture as a Snap, marks it fixed and reopens it", () =>
    Effect.gen(function* () {
      const snaps = yield* Snaps.Snaps;
      const taken = yield* snaps.keep({
        png: new TextEncoder().encode("proof"),
        words: " The button fits now ",
        facts: [["Page", "http://localhost:5173/"]],
        threadId: ThreadId.make("snap-tools-thread"),
        providerInstanceId: ProviderInstanceId.make("claude"),
      });
      expect(taken).toMatchObject({
        kind: "snap",
        title: "The button fits now",
        words: "The button fits now",
        madeBy: { type: "agent", providerInstanceId: "claude" },
        thread: { id: "snap-tools-thread" },
      });

      const unsaid = yield* call("snap_mark_fixed", { number: taken.number });
      expect(unsaid.isError).toBe(true);
      const fixed = yield* call("snap_mark_fixed", { number: taken.number, what: "Commit abc" });
      expect(fixed.structuredContent).toMatchObject({ fixed: { what: "Commit abc" } });
      const open = yield* call("snap_list", { fixed: false });
      const numbers = (open.structuredContent as { snaps: Array<{ number: number }> }).snaps;
      expect(numbers.map(({ number }) => number)).not.toContain(taken.number);

      yield* call("snap_mark_fixed", { number: taken.number, reopen: true });
      expect((yield* snaps.read(taken.number)).snap.fixed).toBeNull();
    }),
  );
});
