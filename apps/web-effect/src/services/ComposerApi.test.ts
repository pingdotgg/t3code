import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ServerProvider,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as ComposerApi from "./ComposerApi.ts";

const memoryEnvironmentId = EnvironmentId.make("local");

const decodeProvider = Schema.decodeSync(ServerProvider);

const fx = (fields: Partial<typeof ServerProvider.Encoded>) =>
  ComposerApi.catalogProviderFromServer(
    decodeProvider({
      instanceId: "fx",
      driver: "fx",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z",
      models: [],
      ...fields,
    }),
  );

it("carries each model's backend and the provider's backends for the picker's sections", () => {
  const provider = fx({
    status: "warning",
    subProviders: [{ name: "Bedrock" }, { name: "Vertex", unavailableReason: "Signed out." }],
    models: [
      { slug: "opus", name: "Opus", subProvider: "Bedrock", isCustom: false, capabilities: null },
    ],
  });
  assert.strictEqual(provider.models[0]?.subProvider, "Bedrock");
  assert.deepStrictEqual(provider.subProviders, [
    { name: "Bedrock" },
    { name: "Vertex", unavailableReason: "Signed out." },
  ]);
  // apps/web: a warning still offers the models of a backend with no problem of its own.
  assert.isTrue(provider.pickerReady);
});

it("keeps a provider turned off in settings in the catalog, marked off and not picker-ready", () => {
  const provider = fx({ enabled: false });
  assert.isFalse(provider.enabled);
  assert.isFalse(provider.pickerReady);
  assert.isFalse(provider.offersSetup);
});

it("offers setup for a signed-out provider that setup can sign in, as apps/web", () => {
  const provider = fx({
    status: "error",
    auth: { status: "unauthenticated" },
    setup: { canAuthenticate: true, canInstall: false },
  });
  assert.isTrue(provider.offersSetup);
  assert.isFalse(provider.pickerReady);
  assert.strictEqual(provider.statusMessage, "Open provider setup to sign in.");
});

it("files up to 2 GiB attach on this machine, over a direct LAN and over Tailscale, the usual cap elsewhere, as apps/web", () => {
  const at = (httpBaseUrl: string) => ({
    target: new PrimaryConnectionTarget({
      environmentId: memoryEnvironmentId,
      label: "Local",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
    }),
    httpBaseUrl,
  });
  const offer = { maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES };
  const limit = ComposerApi.fileAttachmentMaxBytes;
  assert.strictEqual(
    limit(offer, at("http://127.0.0.1:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("http://100.101.102.103:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("http://192.168.1.10:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("https://desk.example.com/")),
    PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  assert.strictEqual(limit(offer, null), PROVIDER_SEND_TURN_MAX_FILE_BYTES);
  assert.isNull(limit(undefined, at("http://127.0.0.1:3773/")));
});
