import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MuseSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import type { MuseSdkHost } from "./sdk.ts";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import { checkMuseProviderStatus, readMuseLogin } from "./status.ts";

const settings = Schema.decodeSync(MuseSettings);
const makeHost = (catalog: Record<string, unknown>) => {
  const host: MuseSdkHost = {
    initializeResult: { grantedCapabilities: [] },
    connection: {
      request: vi.fn(async () => catalog),
      command: vi.fn(async () => ({})),
      mintCommandId: () => "test-command",
      onNotification: () => {},
      onServerRequest: () => {},
      onProtocolError: () => {},
      closed: new Promise(() => {}),
    },
    exited: new Promise(() => {}),
    close: vi.fn(async () => {}),
  };
  return host;
};
const metaCatalog = {
  providerId: "meta",
  models: [
    {
      modelId: "muse-wonder-1.0",
      displayLabel: "muse-wonder-1.0",
      providerId: "meta",
      isDefault: true,
    },
    {
      modelId: "foreign-model",
      displayLabel: "Another provider",
      providerId: "another",
      isDefault: false,
    },
  ],
};

const fakeCli = (source = 'process.stdout.write("muse 1.0.3-R2198.1\\n");') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "muse-status-test-" });
    return writeFakeCli({ directory, name: "muse", source });
  });

it.layer(NodeServices.layer)("Muse status", (it) => {
  it.effect("does not expose CLI stderr or start an SDK host after a failed version check", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli(
        'process.stderr.write("secret-test-value");process.exit(2);',
      );
      const createHost = vi.fn(async () => makeHost(metaCatalog));
      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        undefined,
        undefined,
        createHost,
      );
      expect(snapshot.installed).toBe(true);
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).not.toContain("secret-test-value");
      expect(createHost).not.toHaveBeenCalled();
    }),
  );

  it.effect("reads sign-in from Muse's saved login, not from the Meta catalog", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const fs = yield* FileSystem.FileSystem;
      const configHome = yield* fs.makeTempDirectoryScoped({ prefix: "muse-auth-test-" });
      const authPath = `${configHome}/muse/auth.json`;
      yield* fs.makeDirectory(`${configHome}/muse`);
      const environment = {
        ...process.env,
        META_API_KEY: undefined,
        MUSE_AUTH_PATH: undefined,
        XDG_CONFIG_HOME: configHome,
      };
      const host = makeHost(metaCatalog);
      const check = checkMuseProviderStatus(
        settings({ enabled: true, binaryPath, customModels: ["muse-custom"] }),
        environment,
        undefined,
        async () => host,
      );
      const signedOut = yield* check;
      // macOS keeps the login in the Keychain, so a missing file proves nothing there.
      const keychain = (yield* HostProcess.Platform) === "darwin";
      expect(signedOut.auth.status).toBe(keychain ? "unknown" : "unauthenticated");
      expect(signedOut.status).toBe(keychain ? "ready" : "warning");
      yield* fs.writeFileString(
        authPath,
        JSON.stringify({ providers: { meta: { access_token: "token", user_email: "a@b.test" } } }),
      );
      const snapshot = yield* check;
      expect(snapshot.status).toBe("ready");
      expect(snapshot.message).toBeUndefined();
      expect(snapshot.slashCommands).toEqual([COMPACT_SLASH_COMMAND]);
      expect(snapshot.auth).toEqual({
        status: "authenticated",
        email: "a@b.test",
        canLogout: true,
      });
      expect(snapshot.version).toBe("1.0.3-R2198.1");
      expect(snapshot.models.map((model) => model.slug)).toEqual([
        "muse-wonder-1.0",
        "muse-custom",
      ]);
      expect(snapshot.models.map((model) => model.name)).toEqual([
        "Muse Wonder 1.0",
        "muse-custom",
      ]);
      const descriptor = snapshot.models[0]?.capabilities?.optionDescriptors?.[0];
      expect(
        descriptor?.type === "select" && descriptor.options.map((option) => option.id),
      ).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(host.connection.request).toHaveBeenCalledWith("model/list", {});
      expect(host.connection.command).not.toHaveBeenCalled();
      expect(host.close).toHaveBeenCalledTimes(2);
      // What Muse writes on macOS, where the login itself is in the Keychain.
      yield* fs.writeFileString(
        authPath,
        JSON.stringify({ schema_version: 2, providers: { meta: { storage: "keychain" } } }),
      );
      expect(yield* readMuseLogin(environment, "darwin")).toEqual({
        status: "authenticated",
        canLogout: false,
      });
    }),
  );

  it.effect("finds the Windows login under USERPROFILE when HOME is unset", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "muse-profile-test-" });
      yield* fs.makeDirectory(`${profile}/.config/muse`, { recursive: true });
      yield* fs.writeFileString(
        `${profile}/.config/muse/auth.json`,
        JSON.stringify({ providers: { meta: { access_token: "token" } } }),
      );
      expect(yield* readMuseLogin({ USERPROFILE: profile }, "win32")).toEqual({
        status: "authenticated",
        canLogout: true,
      });
    }),
  );
});
