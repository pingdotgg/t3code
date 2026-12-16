import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DEFAULT_BROWSER_LINK_TARGET, ThreadId } from "@t3tools/contracts";
import { CLIENT_SETTINGS_FILE_NAME } from "@t3tools/shared/clientSettingsFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";
import * as ThreadBrowser from "./ThreadBrowser.ts";

const layerFor = (mode: ServerConfig.RuntimeMode) =>
  ThreadBrowser.layer.pipe(
    Layer.provideMerge(PreviewManager.layer),
    Layer.provideMerge(
      Layer.effect(
        ServerConfig.ServerConfig,
        ServerConfig.ServerConfig.useSync((config) => ({ ...config, mode })),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-browser-" })),
      ),
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );

it.effect.each([
  { label: "a standalone server", mode: "web", settings: undefined, target: "app" },
  {
    label: "the desktop app by default",
    mode: "desktop",
    settings: undefined,
    target: DEFAULT_BROWSER_LINK_TARGET,
  },
  {
    label: "the desktop app set to open links in the default browser",
    mode: "desktop",
    settings: { settings: { browserLinkTarget: "system" } },
    target: "system",
  },
  {
    label: "the desktop app set to open links in the app",
    mode: "desktop",
    settings: { settings: { browserLinkTarget: "app" } },
    target: "app",
  },
] as const)("opens a shown server tab no agent controls for $label", ({ mode, settings, target }) =>
  Effect.gen(function* () {
    const threadBrowser = yield* ThreadBrowser.ThreadBrowser;
    const previews = yield* PreviewManager.PreviewManager;
    const config = yield* ServerConfig.ServerConfig;
    const url = "https://github.com/login/device";
    if (settings !== undefined) {
      yield* FileSystem.FileSystem.use((fs) =>
        fs.writeFileString(
          `${config.stateDir}/${CLIENT_SETTINGS_FILE_NAME}`,
          JSON.stringify(settings),
        ),
      );
    }

    expect(yield* threadBrowser.open({ threadId: ThreadId.make("thread-1"), url })).toBe(target);
    const { sessions } = yield* previews.list({ threadId: ThreadId.make("thread-1") });
    if (target === "system") return expect(sessions).toEqual([]);
    expect(sessions).toHaveLength(1);
    // An automation owner would show the tab as held by an agent and isolate its cookies.
    expect(sessions[0]).not.toHaveProperty("automationOwner");
    expect(sessions[0]).toMatchObject({ runtime: "server", reveal: true });
    expect(sessions[0]?.navStatus).toMatchObject({ _tag: "Loading", url });
  }).pipe(Effect.provide(layerFor(mode))),
);
