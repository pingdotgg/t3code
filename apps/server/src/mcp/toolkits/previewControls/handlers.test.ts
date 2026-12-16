import * as FileSystem from "effect/FileSystem";
import * as NodeNet from "node:net";
import { vi } from "vite-plus/test";
import * as ChromeShare from "./ChromeShare.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as Preview from "../../../preview/Manager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as PreviewControlsHandlers from "./handlers.ts";
import { PreviewControlsToolkit } from "./tools.ts";

it.effect("preview controls enforce capability and Chrome shares are session bound", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("preview-controls-thread");
    const makeScope = (
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
      session = "preview-controls-provider-session",
    ): McpInvocationContext.McpInvocationScope => ({
      environmentId: EnvironmentId.make("preview-controls-environment"),
      requestNamespace: "preview-controls-provider-session",
      thread: {
        threadId,
        providerSessionId: session,
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(capabilities),
      issuedAt: 0,
    });
    const manager = yield* Preview.make.pipe(
      Effect.provide(
        Layer.merge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-controls-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeCrypto.layer,
        ),
      ),
    );
    const tab = yield* manager.open({ threadId, url: "http://localhost:3000" });
    const layerBase = Layer.mergeAll(
      PreviewAutomationBroker.layer.pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
      Layer.succeed(Preview.PreviewManager, manager),
      McpToolAccessTestkit.liveThreadsLayer,
    );
    const toolkit = yield* PreviewControlsToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
          Layer.provide(layerBase),
        ),
      ),
    );
    const call = <Name extends keyof typeof PreviewControlsToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
      session?: string,
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          makeScope(capabilities, session),
        ),
        Effect.provide(layerBase),
      );

    for (const result of [
      yield* call("t3_chrome_request", {}, []),
      yield* call("t3_chrome_read", { code: "000000000000" }, []),
      yield* call("t3_preview_list", {}, []),
      yield* call("t3_preview_close", { tabId: tab.tabId }, []),
    ]) {
      expect(result).toMatchObject({
        _tag: "PreviewAutomationUnavailableError",
        capability: "preview",
        threadId,
      });
    }
    expect((yield* manager.list({ threadId })).sessions).toEqual([tab]);

    if (process.getuid) {
      const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-share-" });
      vi.stubEnv("XDG_RUNTIME_DIR", dir);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        }),
      );
      const request = yield* call("t3_chrome_request", {}, ["preview"]);
      if (!request || !("expiresInSeconds" in request)) throw Error("No Chrome request");
      const { code } = request;
      expect(yield* call("t3_chrome_read", { code }, ["preview"])).toEqual({ status: "waiting" });
      const description = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const socket = NodeNet.connect(ChromeShare.socketPath(code), () =>
              socket.write('"describe"\n'),
            );
            socket.on("error", reject).once("data", (data) => resolve(data.toString()));
          }),
      );
      expect(description).not.toContain(code);
      expect(description).not.toContain("preview-controls-provider-session");
      const panel = JSON.parse(description);
      expect(panel).toMatchObject({
        threadId,
        thread: threadId,
        project: "project:mcp-test",
        live: false,
      });
      expect(panel.panelKey).toMatch(/^[a-f0-9]{32}$/);
      const waiting = yield* Effect.forkChild(
        call("t3_chrome_read", { code, wait: true }, ["preview"]),
      );
      const ack = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const client = NodeNet.connect(ChromeShare.socketPath(code), () =>
              client.write(
                `{"code":"${panel.panelKey}","origin":"https://example.org","title":"Test","outline":"Books","extra":"ignored"}\n`,
              ),
            );
            client.on("error", reject).once("data", (data) => resolve(data.toString()));
          }),
      );
      expect(ack).toBe("ok");
      expect(
        yield* call("t3_chrome_read", { code, cancel: true }, ["preview"], "another-session"),
      ).toEqual({ status: "unknown_or_expired" });
      expect(yield* Fiber.join(waiting)).toEqual({
        origin: "https://example.org",
        title: "Test",
        outline: "Books",
      });
      expect(yield* call("t3_chrome_read", { code }, ["preview"])).toEqual({
        status: "unknown_or_expired",
      });
      const live = yield* call("t3_chrome_request", { live: true }, ["preview"]);
      if (!live || !("expiresInSeconds" in live)) throw Error("No live request");
      const peer = NodeNet.connect(ChromeShare.socketPath(live.code));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          peer.destroy();
        }),
      );
      let reads = 0;
      const handshake = new Promise<void>((resolve, reject) => {
        peer.on("error", reject).on("data", (chunk) => {
          if (chunk.toString() === "connected\n") {
            resolve();
            return;
          }
          if (chunk.toString() === "read\n")
            peer.write(
              `{"code":"${live.code}","title":"Sample ${++reads}","origin":"https://example.org"}\n`,
            );
        });
      });
      peer.write(
        `{"code":"${live.code}","title":"Start","origin":"https://example.org","live":true}\n`,
      );
      yield* Effect.promise(() => handshake);
      for (const title of ["Sample 1", "Sample 2"]) {
        expect(yield* call("t3_chrome_read", { code: live.code }, ["preview"])).toEqual({
          title,
          origin: "https://example.org",
          connected: true,
        });
      }
      const entry = ChromeShare.connections().find((item) => item.threadId === threadId);
      if (!entry) throw Error("Missing management entry");
      expect(entry).toEqual({
        id: expect.any(String),
        threadId,
        site: "https://example.org",
        expiresAt: expect.any(Number),
        state: "connected",
        outline: false,
      });
      expect(ChromeShare.disconnect(live.code)).toBe(false);
      expect(ChromeShare.disconnect(entry.id)).toBe(true);
      expect(ChromeShare.disconnect(entry.id)).toBe(false);
      expect(yield* call("t3_chrome_read", { code: live.code }, ["preview"])).toEqual({
        status: "unknown_or_expired",
      });
      const next = yield* call("t3_chrome_request", {}, ["preview"]);
      if (!next || !("expiresInSeconds" in next)) throw Error("No second Chrome request");
      expect(yield* call("t3_chrome_read", { code: next.code, cancel: true }, ["preview"])).toEqual(
        { status: "cancelled" },
      );
      expect(yield* fs.exists(ChromeShare.socketPath(next.code))).toBe(false);
    }
    expect(yield* call("t3_preview_list", {}, ["preview"])).toMatchObject({
      sessions: [tab],
      nextCursor: null,
    });
    expect(yield* call("t3_preview_close", { tabId: tab.tabId }, ["preview"])).toEqual({});
    expect((yield* manager.list({ threadId })).sessions).toEqual([]);
  }),
);
