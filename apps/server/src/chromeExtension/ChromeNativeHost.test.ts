import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CHROME_EXTENSION_ORIGIN } from "@t3tools/shared/chromeExtension";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ChromeExtensionBroker from "./ChromeExtensionBroker.ts";
import * as ChromeNativeHost from "./ChromeNativeHost.ts";

const MANIFEST = "com.t3tools.t3code_chrome.json";

it.layer(NodeServices.layer)("ChromeNativeHost", (it) => {
  it.effect("registers only in installed browsers and leaves other hosts alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Short, so the private socket path fits sockaddr_un.
      const root = yield* fileSystem.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3c-" });
      const home = path.join(root, "home");
      const chromeHosts = path.join(
        home,
        "Library/Application Support/Google/Chrome/NativeMessagingHosts",
      );
      const otherVendor = path.join(chromeHosts, "com.example.other.json");
      yield* fileSystem.makeDirectory(chromeHosts, { recursive: true });
      yield* fileSystem.writeFileString(otherVendor, "{}");

      const host = yield* ChromeNativeHost.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(root, path.join(root, "t3")),
            Layer.mock(ChromeExtensionBroker.ChromeExtensionBroker)({
              status: Effect.succeed({ connected: false, extensionVersion: null, profiles: [] }),
            }),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );

      const repaired = yield* host.repair;
      expect(repaired.nativeHost).toEqual({
        supported: true,
        disabled: false,
        browsers: ["Google Chrome"],
      });
      const manifest = JSON.parse(
        yield* fileSystem.readFileString(path.join(chromeHosts, MANIFEST)),
      ) as { readonly path: string; readonly allowed_origins: ReadonlyArray<string> };
      expect(manifest.allowed_origins).toEqual([CHROME_EXTENSION_ORIGIN]);
      expect(yield* fileSystem.readFileString(manifest.path)).toContain("--state-dir");
      expect(
        yield* fileSystem.exists(
          path.join(home, "Library/Application Support/BraveSoftware/Brave-Browser"),
        ),
      ).toBe(false);

      const removed = yield* host.remove;
      expect(removed.nativeHost).toEqual({ supported: true, disabled: true, browsers: [] });
      expect(yield* fileSystem.exists(path.join(chromeHosts, MANIFEST))).toBe(false);
      expect(yield* fileSystem.readFileString(otherVendor)).toBe("{}");

      expect((yield* host.repair).nativeHost.browsers).toEqual(["Google Chrome"]);
    }).pipe(Effect.scoped),
  );
});
