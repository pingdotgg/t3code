import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as CodexInstallation from "../../provider/CodexInstallation.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import {
  CODEX_CLI_RELEASE,
  makeCodexCliInstallation,
  resolveCodexCliReleaseAsset,
} from "./codexCliInstallation.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(ModelManifest.ModelManifest, {
    current: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
    refreshInBackground: Effect.void,
  }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
    ),
  ),
);

describe("CodexCliInstallation pin selection", () => {
  it.effect("pins CLI to 0.175.0 on win32-x64 while leaving provider pin at 0.166.0", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-cli-pin-" });

      expect(CODEX_CLI_RELEASE).toEqual({
        version: "0.175.0",
        target: "x86_64-pc-windows-msvc",
        url: "https://github.com/openai/codex/releases/download/rust-v0.175.0/codex-package-x86_64-pc-windows-msvc.tar.gz",
        sha256: "d573b2f9ccf380d05a1628b2e17c991230e7efa7064c6899c98653c019a51886",
        archiveBytes: 198048919,
      });

      const cli = yield* makeCodexCliInstallation(baseDir);
      const cliState = yield* cli.installation.state;
      expect(cliState.version).toBe("0.175.0");
      expect(cliState.totalBytes).toBe(198048919);

      // Provider's default CodexInstallation pin remains 0.166.0 untouched.
      const provider = yield* CodexInstallation.makeCodexInstallation({ baseDir });
      const providerState = yield* provider.state;
      expect(providerState.version).toBe("0.166.0");
      expect(cli.installation.managedDirectory).not.toBe(provider.managedDirectory);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
      Effect.provide(testLayer),
    ),
  );

  it.effect("returns a clear unsupported error on non-win32-x64 platforms", () =>
    Effect.gen(function* () {
      expect(resolveCodexCliReleaseAsset("darwin", "arm64")).toBeNull();
      expect(resolveCodexCliReleaseAsset("linux", "x64")).toBeNull();
      expect(resolveCodexCliReleaseAsset("win32", "arm64")).toBeNull();

      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-cli-unsup-" });
      const cli = yield* makeCodexCliInstallation(baseDir);
      const error = yield* cli.ensureInstalled.pipe(Effect.flip);
      expect(error.reason).toBe("provider_unavailable");
      expect(error.detail.toLowerCase()).toContain("unsupported");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
      Effect.provide(testLayer),
    ),
  );
});
