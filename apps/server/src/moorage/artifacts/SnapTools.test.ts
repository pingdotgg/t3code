import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import { PNG } from "pngjs";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import { keepContent, layerStoreMemory } from "./artifacts.testkit.ts";
import * as Snaps from "./Snaps.ts";
import * as SnapTools from "./SnapTools.ts";

/** A real PNG of one colour, so the copy for the model can be decoded and shrunk. */
const pngOf = (width: number, height: number) => {
  const png = new PNG({ width, height });
  png.data.fill(200);
  return new Uint8Array(PNG.sync.write(png));
};

const environmentId = EnvironmentId.make("snap-tools-environment");

const outsideClient: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:snap-tools",
  thread: undefined,
  client: { sessionId: "snap-tools", label: "Claude Code", access: "full-access" },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const threadId = ThreadId.make("snap-tools-thread");
const threadAgent: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "snap-tools-session",
  thread: {
    threadId,
    providerSessionId: "snap-tools-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration", "preview"]),
};

/** The browser panel, showing one page. */
const layerBrowser = Layer.succeed(PreviewAutomationBroker.PreviewAutomationBroker, {
  connect: () => Effect.die("unused"),
  focusHost: () => Effect.void,
  respond: () => Effect.void,
  invoke: <A>() =>
    Effect.succeed({
      url: "http://localhost:5173/",
      title: "Acme",
      screenshot: {
        mimeType: "image/png",
        data: Buffer.from(pngOf(2, 2)).toString("base64"),
        width: 2,
        height: 2,
      },
    } as A),
});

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
  Layer.provide(Layer.merge(layerBrowser, McpToolAccessTestkit.liveThreadsLayer)),
  Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "snap-tools-" })),
);

const call = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = outsideClient,
) =>
  Effect.flatMap(McpServer.McpServer, (server) => server.callTool({ name, arguments: args })).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

it.layer(layerServer)("SnapTools", (it) => {
  // A picture in the JSON would reach some models as megabytes of text, and a large one is refused.
  it.effect(
    "hands the model a shrunk copy of the picture as an image, and only its words as JSON",
    () =>
      Effect.gen(function* () {
        const number = yield* keepContent("snap", pngOf(2560, 400), {
          draft: {
            kind: "snap",
            title: "button cut off",
            words: "button cut off",
            facts: [["Taken from", "A browser tab"]],
          },
        });
        const result = yield* call("snap_read", { number }, threadAgent);
        expect(result.isError).toBe(false);
        const [text, image, ...rest] = result.content;
        expect(rest).toEqual([]);
        expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
        const shown = PNG.sync.read(Buffer.from((image as { data: Uint8Array }).data));
        expect({ width: shown.width, height: shown.height }).toEqual({ width: 1280, height: 200 });
        expect(JSON.parse((text as { text: string }).text)).toMatchObject({
          number,
          words: "button cut off",
          facts: [["Taken from", "A browser tab"]],
          fixed: null,
          picture: "The image below",
        });
        expect(JSON.stringify(result.structuredContent)).not.toContain(
          Buffer.from((image as { data: Uint8Array }).data).toString("base64"),
        );

        const picture = yield* keepContent("not-a-snap", pngOf(4, 4));
        const notASnap = yield* call("snap_read", { number: picture }, threadAgent);
        expect(JSON.stringify(notASnap.content)).toContain(
          `Artifact ${picture} is not a Snap; snap_list lists Snaps.`,
        );

        // Only agents in threads see Snaps.
        const outside = yield* Effect.flip(call("snap_read", { number }));
        expect(outside.message).toContain("not found");
      }),
  );

  it.effect("finds no Snap in the bin", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const number = yield* keepContent("binned", pngOf(4, 4), { draft: { kind: "snap" } });
      yield* store.remove([number]);

      const read = yield* call("snap_read", { number }, threadAgent);
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read.content)).toContain(`There is no artifact ${number}.`);
      const fixed = yield* call("snap_mark_fixed", { number, what: "abc" }, threadAgent);
      expect(fixed.isError).toBe(true);
      const listed = yield* call("snap_list", {}, threadAgent);
      expect(listed.structuredContent).toMatchObject({ snaps: expect.any(Array) });
      const numbers = (listed.structuredContent as { snaps: Array<{ number: number }> }).snaps;
      expect(numbers.map((snap) => snap.number)).not.toContain(number);
    }),
  );

  // The way a thread's agent proves a fix: its own browser panel, then the first Snap marked fixed.
  it.effect("keeps the agent's browser panel as a fixed proof Snap, then marks a Snap fixed", () =>
    Effect.gen(function* () {
      const snaps = yield* Snaps.Snaps;
      const reported = yield* keepContent("reported", pngOf(4, 4), { draft: { kind: "snap" } });

      const took = yield* call("snap_take", { words: " The button fits now " }, threadAgent);
      const { number } = took.structuredContent as { number: number };
      const { snap: proof, picture } = yield* snaps.read(number);
      expect(proof).toMatchObject({
        kind: "snap",
        title: "The button fits now",
        madeBy: { type: "agent", providerInstanceId: "codex" },
        thread: { id: threadId },
        facts: [
          ["Taken from", "The agent's browser panel"],
          ["Page", "http://localhost:5173/"],
        ],
        fixed: { what: "A proof Snap taken by an agent" },
      });
      expect(picture?.mimeType).toBe("image/png");
      const open = (yield* call("snap_list", { fixed: false }, threadAgent)).structuredContent as {
        snaps: Array<{ number: number }>;
      };
      const opened = open.snaps.map((snap) => snap.number);
      expect(opened).toContain(reported);
      expect(opened).not.toContain(number);

      const unsaid = yield* call("snap_mark_fixed", { number: reported }, threadAgent);
      expect(unsaid.isError).toBe(true);
      const both = { number: reported, what: "abc", reopen: true };
      expect((yield* call("snap_mark_fixed", both, threadAgent)).isError).toBe(true);
      const what = `Commit abc, proof in Snap ${number}`;
      const fixed = yield* call("snap_mark_fixed", { number: reported, what }, threadAgent);
      expect(fixed.structuredContent).toMatchObject({ fixed: { what } });

      yield* call("snap_mark_fixed", { number: reported, reopen: true }, threadAgent);
      expect((yield* snaps.read(reported)).snap.fixed).toBeNull();
    }),
  );
});
