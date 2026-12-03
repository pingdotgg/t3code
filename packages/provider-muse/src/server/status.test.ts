import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MuseSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import type { MuseSdkHost } from "./sdk.ts";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import { checkMuseProviderStatus } from "./status.ts";

const settings = Schema.decodeSync(MuseSettings);
const olderHostAccount = () => Promise.reject(new Error("Method not found: account/read"));
const makeHost = (
  catalog: Record<string, unknown>,
  readAccount: () => Promise<Record<string, unknown>> = olderHostAccount,
) => {
  const host: MuseSdkHost = {
    initializeResult: { grantedCapabilities: [] },
    connection: {
      request: vi.fn(async (method: string) =>
        method === "account/read" ? readAccount() : catalog,
      ),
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

  it.effect("tells the user to finish setup when the launcher has not installed its runtime", () =>
    Effect.gen(function* () {
      // What Muse's launcher prints when a fresh install runs under MUSE_NO_AUTO_UPDATE=1.
      const binaryPath = yield* fakeCli(
        'process.stderr.write("muse: installed binary is missing; rerun the installer\\n");process.exit(1);',
      );
      const snapshot = yield* checkMuseProviderStatus(settings({ enabled: true, binaryPath }));
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).toContain("muse --version");
    }),
  );

  it.effect("discovers the Meta catalog without treating it as authentication proof", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const host = makeHost(metaCatalog);
      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath, customModels: ["muse-custom"] }),
        undefined,
        undefined,
        async () => host,
      );
      expect(snapshot.status).toBe("ready");
      expect(snapshot.message).toBeUndefined();
      expect(snapshot.slashCommands).toEqual([COMPACT_SLASH_COMMAND]);
      expect(snapshot.auth).toEqual({ status: "unknown" });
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
      expect(host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("keeps an empty discovered catalog empty instead of advertising a fallback model", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const host = makeHost({ providerId: "meta", models: [] });
      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        undefined,
        undefined,
        async () => host,
      );
      expect(snapshot.status).toBe("warning");
      expect(snapshot.models).toEqual([]);
      expect(host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("reads the account through the experimental API of a read-only host", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const host = makeHost(metaCatalog, async () => ({ state: "accountLogin" }));
      const createHost = vi.fn(async () => host);

      yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        undefined,
        undefined,
        createHost,
      );

      expect(createHost).toHaveBeenCalledWith(
        expect.objectContaining({ readOnly: true, experimentalApi: true }),
      );
      expect(host.connection.request).toHaveBeenCalledWith("account/read", {});
    }),
  );

  it.effect.each([
    {
      name: "an email login",
      account: { state: "accountLogin", label: " Alice@Meta.com " },
      auth: { status: "authenticated", type: "accountLogin", email: "Alice@Meta.com" },
    },
    {
      name: "a login labelled without an email",
      account: { state: "accountLogin", label: "Team @ Meta" },
      auth: { status: "authenticated", type: "accountLogin", label: "Team @ Meta" },
    },
    {
      name: "a login without a label",
      account: { state: "accountLogin", label: "  " },
      auth: { status: "authenticated", type: "accountLogin" },
    },
    {
      name: "a saved API key",
      account: { state: "apiKey" },
      auth: { status: "authenticated", type: "apiKey", label: "API key" },
    },
    {
      name: "an environment API key",
      account: { state: "envKey" },
      auth: { status: "authenticated", type: "apiKey", label: "API key" },
    },
    {
      name: "a host that needs no credential",
      account: { state: "loggedOut", credentialRequired: false },
      auth: { status: "unknown" },
    },
    {
      name: "an account state it does not know",
      account: { state: "somethingNew" },
      auth: { status: "unknown" },
    },
  ])("reports $name as ready with its account", ({ account, auth }) =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const host = makeHost(metaCatalog, async () => account);

      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        undefined,
        undefined,
        async () => host,
      );

      expect(snapshot.status).toBe("ready");
      expect(snapshot.auth).toEqual(auth);
    }),
  );

  it.effect.each([
    { name: "a credential is required", account: { state: "loggedOut", credentialRequired: true } },
    { name: "the host does not say", account: { state: "loggedOut" } },
  ])("asks the user to sign in when logged out and $name", ({ account }) =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const host = makeHost(metaCatalog, async () => account);

      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        undefined,
        undefined,
        async () => host,
      );

      expect(snapshot.status).toBe("error");
      expect(snapshot.auth).toEqual({ status: "unauthenticated" });
      expect(snapshot.message).toBe(
        "Muse Code is not signed in. Run `muse login` on this T3 server host.",
      );
      expect(snapshot.models.map((model) => model.slug)).toEqual(["muse-wonder-1.0"]);
    }),
  );

  it.effect.each([
    { name: "rejects the request", readAccount: olderHostAccount },
    { name: "answers in another shape", readAccount: async () => ({ state: 1, label: true }) },
  ])("keeps the account unknown and the models when account/read $name", ({ readAccount }) =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const host = makeHost(metaCatalog, readAccount);

      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        undefined,
        undefined,
        async () => host,
      );

      expect(snapshot.status).toBe("ready");
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.models.map((model) => model.slug)).toEqual(["muse-wonder-1.0"]);
    }),
  );
});
