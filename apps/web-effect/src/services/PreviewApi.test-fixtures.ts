import { type DiscoveredLocalServer, type PreviewSessionSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import { PreviewApi } from "./PreviewApi.ts";

const MEMORY_SERVER: DiscoveredLocalServer = {
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173/",
  processName: "vite",
  pid: 4242,
  terminal: null,
};

/** Tests: a server browser that opens tabs in memory, with one discovered dev server. */
export const layerMemory = Layer.effect(
  PreviewApi,
  Effect.gen(function* () {
    const sessions = yield* Ref.make<ReadonlyArray<PreviewSessionSnapshot>>([]);
    let next = 0;
    return {
      environmentId: Effect.succeed(memoryEnvironmentId),
      serverBrowser: Stream.concat(Stream.succeed(true), Stream.never),
      list: (threadId) =>
        Ref.get(sessions).pipe(
          Effect.map((all) => all.filter((session) => session.threadId === threadId)),
        ),
      events: Stream.never,
      open: Effect.fn("PreviewApiMemory.open")(function* ({ threadId, url }) {
        next += 1;
        const target = url ?? "about:blank";
        const snapshot = {
          threadId,
          tabId: `tab-${next}`,
          navStatus: { _tag: "Success", url: target, title: target },
          canGoBack: false,
          canGoForward: false,
          runtime: "server",
          updatedAt: "2026-11-27T00:00:00.000Z",
        } as PreviewSessionSnapshot;
        yield* Ref.update(sessions, (all) => [...all, snapshot]);
        return snapshot;
      }),
      close: ({ tabId }) =>
        Ref.update(sessions, (all) => all.filter((session) => session.tabId !== tabId)),
      resize: () => Effect.void,
      adjust: () => Effect.void,
      discoveredServers: Stream.concat(Stream.succeed([MEMORY_SERVER]), Stream.never),
      stopLocalServer: () => Effect.void,
      streamAccess: Effect.succeed({
        httpBase: "/api/preview-stream",
        wsBase: "ws://memory/api/preview-stream",
        query: {},
        credentials: true,
      }),
    } satisfies PreviewApi["Service"];
  }),
);
