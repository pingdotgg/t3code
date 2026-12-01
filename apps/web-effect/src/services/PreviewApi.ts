import { PREVIEW_STREAM_BASE_PATH } from "@t3tools/client-runtime/preview/server-browser-stream";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  type DiscoveredLocalServer,
  type EnvironmentId,
  type PreviewEvent,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
  type PreviewZoomFactor,
  type PreviewAppearancePreference,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { failureReason } from "../lib/failureReason.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";

class PreviewRequestError extends Schema.TaggedError<PreviewRequestError>()("PreviewRequestError", {
  operation: Schema.Literals([
    "readSettings",
    "list",
    "subscribeEvents",
    "open",
    "close",
    "resize",
    "adjust",
    "subscribeDiscoveredServers",
    "stopLocalServer",
    "streamAccess",
  ]),
  tabId: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.tabId === undefined
      ? `Preview request '${this.operation}' failed.`
      : `Preview request '${this.operation}' failed for tab ${this.tabId}.`;
  }
}

/** What preview surfaces show for a failure: the server's own reason, as apps/web shows it. */
export const previewErrorText = (error: PreviewRequestError): string => failureReason(error.cause);

export class PreviewApi extends Context.Service<
  PreviewApi,
  {
    /** The environment these tabs run in. */
    readonly environmentId: Effect.Effect<EnvironmentId>;
    /** Whether the server hosts browser tabs it streams to clients without a local runtime. */
    readonly serverBrowser: Stream.Stream<boolean, PreviewRequestError>;
    readonly list: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<PreviewSessionSnapshot>, PreviewRequestError>;
    /** Every preview event the server sends; callers filter by thread. */
    readonly events: Stream.Stream<PreviewEvent, PreviewRequestError>;
    readonly open: (input: {
      readonly threadId: ThreadId;
      readonly url?: string;
      /** A browser profile id; the server's default profile when omitted. */
      readonly profileId?: string;
      /** A duplicated tab's page settings; the server's defaults when omitted. */
      readonly viewport?: PreviewViewportSetting;
      readonly zoomFactor?: PreviewZoomFactor;
      readonly colorScheme?: PreviewAppearancePreference;
    }) => Effect.Effect<PreviewSessionSnapshot, PreviewRequestError>;
    readonly close: (input: {
      readonly threadId: ThreadId;
      readonly tabId: string;
    }) => Effect.Effect<void, PreviewRequestError>;
    readonly resize: (input: {
      readonly threadId: ThreadId;
      readonly tabId: string;
      readonly viewport: PreviewViewportSetting;
    }) => Effect.Effect<void, PreviewRequestError>;
    readonly adjust: (input: {
      readonly threadId: ThreadId;
      readonly tabId: string;
      readonly zoomFactor?: PreviewZoomFactor;
      readonly colorScheme?: PreviewAppearancePreference;
      readonly hardReload?: boolean;
      readonly clear?: "cookies" | "cache";
    }) => Effect.Effect<void, PreviewRequestError>;
    /** Dev servers listening on the server's machine, offered as previews. */
    readonly discoveredServers: Stream.Stream<
      ReadonlyArray<DiscoveredLocalServer>,
      PreviewRequestError
    >;
    readonly stopLocalServer: (input: {
      readonly pid: number;
      readonly port: number;
    }) => Effect.Effect<void, PreviewRequestError>;
    /** Where the page streams a server tab: the environment's `/api/preview-stream`. */
    readonly streamAccess: Effect.Effect<DeviceHubAccess, PreviewRequestError>;
  }
>()("@t3tools/web-effect/services/PreviewApi") {}

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const client = rpc.client;

  return {
    environmentId: rpc.environmentId,
    serverBrowser: serverConfig.config.pipe(
      Stream.map((config) => config.environment.capabilities.serverBrowser === true),
      Stream.changes,
      Stream.mapError((cause) => new PreviewRequestError({ operation: "readSettings", cause })),
    ),
    list: Effect.fn("PreviewApi.list")(function* (threadId) {
      const result = yield* client.pipe(
        Effect.flatMap((c) => c[WS_METHODS.previewList]({ threadId: threadId })),
        Effect.mapError((cause) => new PreviewRequestError({ operation: "list", cause })),
      );
      return result.sessions;
    }),
    events: rpc
      .follow((c) => c[WS_METHODS.subscribePreviewEvents]({}))
      .pipe(
        Stream.mapError(
          (cause) => new PreviewRequestError({ operation: "subscribeEvents", cause }),
        ),
      ),
    open: Effect.fn("PreviewApi.open")(function* ({ threadId, url, profileId, ...settings }) {
      return yield* client.pipe(
        Effect.flatMap((c) =>
          c[WS_METHODS.previewOpen]({
            threadId: threadId,
            // Web has no local runtime; the server hosts and streams the tab.
            runtime: "server",
            reveal: true,
            ...(url ? { url } : {}),
            ...(profileId ? { profileId } : {}),
            ...settings,
          }),
        ),
        Effect.mapError((cause) => new PreviewRequestError({ operation: "open", cause })),
      );
    }),
    close: Effect.fn("PreviewApi.close")(function* ({ threadId, tabId }) {
      yield* client.pipe(
        Effect.flatMap((c) => c[WS_METHODS.previewClose]({ threadId: threadId, tabId })),
        Effect.mapError(
          (cause) => new PreviewRequestError({ operation: "close", tabId: tabId, cause }),
        ),
      );
    }),
    resize: Effect.fn("PreviewApi.resize")(function* ({ threadId, tabId, viewport }) {
      yield* client.pipe(
        Effect.flatMap((c) => c[WS_METHODS.previewResize]({ threadId: threadId, tabId, viewport })),
        Effect.mapError(
          (cause) => new PreviewRequestError({ operation: "resize", tabId: tabId, cause }),
        ),
      );
    }),
    adjust: Effect.fn("PreviewApi.adjust")(function* ({ threadId, ...rest }) {
      yield* client.pipe(
        Effect.flatMap((c) => c[WS_METHODS.previewAdjust]({ threadId: threadId, ...rest })),
        Effect.mapError(
          (cause) => new PreviewRequestError({ operation: "adjust", tabId: rest.tabId, cause }),
        ),
      );
    }),
    discoveredServers: rpc
      .follow((c) => c[WS_METHODS.subscribeDiscoveredLocalServers]({}))
      .pipe(
        Stream.map((list) => list.servers),
        Stream.mapError(
          (cause) => new PreviewRequestError({ operation: "subscribeDiscoveredServers", cause }),
        ),
      ),
    stopLocalServer: Effect.fn("PreviewApi.stopLocalServer")(function* (input) {
      yield* client.pipe(
        Effect.flatMap((c) => c[WS_METHODS.previewStopLocalServer](input)),
        Effect.mapError(
          (cause) => new PreviewRequestError({ operation: "stopLocalServer", cause }),
        ),
      );
    }),
    streamAccess: rpc
      .mediaAccess(PREVIEW_STREAM_BASE_PATH)
      .pipe(
        Effect.mapError((cause) => new PreviewRequestError({ operation: "streamAccess", cause })),
      ),
  } satisfies PreviewApi["Service"];
});

export const layer = Layer.effect(PreviewApi, make);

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
