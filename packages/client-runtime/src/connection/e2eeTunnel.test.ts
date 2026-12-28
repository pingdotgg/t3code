import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import * as ClientCapabilities from "../platform/capabilities.ts";
import { type ConnectionCredential, E2eeHostPin, e2eeHostPinKey } from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { currentHttpBaseUrl, makeSecureEndpoint } from "./e2eeTunnel.ts";

const provideMemoryCredentials = Effect.provideServiceEffect(
  ConnectionCredentialStore.ConnectionCredentialStore,
  Effect.sync(() => {
    const saved = new Map<string, ConnectionCredential>();
    return ConnectionCredentialStore.make({
      get: (id) => Effect.sync(() => Option.fromUndefinedOr(saved.get(id))),
      put: (id, credential) => Effect.sync(() => void saved.set(id, credential)),
      remove: (id) => Effect.sync(() => void saved.delete(id)),
    });
  }),
);
const environmentId = EnvironmentId.make("env-1");
const endpoint = { httpBaseUrl: "https://host.example/", wsBaseUrl: "wss://host.example/" };
const descriptorOffering = (pin: string) =>
  ({ environmentId, label: "Studio", e2eeTunnelPin: pin }) as ExecutionEnvironmentDescriptor;

it.effect("blocks a host whose key changed until the user trusts the new one", () =>
  Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    yield* credentials.put(e2eeHostPinKey(environmentId), new E2eeHostPin({ pin: "pin-old" }));

    const blocked = yield* secureEndpoint(endpoint, environmentId, {
      descriptor: descriptorOffering("pin-new"),
    }).pipe(Effect.flip);
    assert.strictEqual(blocked._tag, "ConnectionBlockedError");
    assert.strictEqual(blocked.reason, "host-identity-changed");
    assert.strictEqual(
      blocked._tag === "ConnectionBlockedError" ? blocked.offeredHostKeyPin : undefined,
      "pin-new",
    );

    // What "Trust new identity" stores.
    yield* credentials.put(e2eeHostPinKey(environmentId), new E2eeHostPin({ pin: "pin-new" }));
    const secured = yield* secureEndpoint(endpoint, environmentId, {
      descriptor: descriptorOffering("pin-new"),
    });
    assert.deepStrictEqual(secured, {
      httpBaseUrl: "http://127.0.0.1:4100/",
      wsBaseUrl: "ws://127.0.0.1:4100/",
      pin: "pin-new",
      addressHttpBaseUrl: "https://host.example/",
    });
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(() => Effect.succeed("http://127.0.0.1:4100/")),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("descriptor is given")),
    ),
  ),
);

it.effect("does not keep a first-contact key the host could not prove", () =>
  Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    const blocked = yield* secureEndpoint(endpoint, environmentId, {
      descriptor: descriptorOffering("made-up"),
    }).pipe(Effect.flip);
    assert.strictEqual(blocked.reason, "host-key-unverified");
    assert.isTrue(Option.isNone(yield* credentials.get(e2eeHostPinKey(environmentId))));
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(() =>
        Effect.fail(
          new ClientCapabilities.E2eeTunnelForwardError({ reason: "key-mismatch", detail: "" }),
        ),
      ),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("descriptor is given")),
    ),
  ),
);

it.effect("stops a browser before it sends anything to a host that requires encryption", () =>
  Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const blocked = yield* secureEndpoint(endpoint, environmentId, {
      descriptor: { ...descriptorOffering("pin-new"), requiresEncryptedConnections: true },
    }).pipe(Effect.flip);
    assert.strictEqual(blocked.reason, "unencrypted");
    // This machine and the tailnet are private without the tunnel.
    const tailnet = {
      httpBaseUrl: "http://100.101.102.103:3773/",
      wsBaseUrl: "ws://100.101.102.103:3773/",
    };
    assert.deepStrictEqual(
      yield* secureEndpoint(tailnet, environmentId, {
        descriptor: { ...descriptorOffering("pin-new"), requiresEncryptedConnections: true },
      }),
      { ...tailnet, addressHttpBaseUrl: tailnet.httpBaseUrl },
    );
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("descriptor is given")),
    ),
  ),
);

// A relay that strips the key from the descriptor must not get the app to connect in plaintext.
it.effect("refuses a host that advertises no key over a relay, but not over Tailscale", () =>
  Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const stripped = { environmentId, label: "Studio" } as ExecutionEnvironmentDescriptor;
    const blocked = yield* secureEndpoint(endpoint, environmentId, { descriptor: stripped }).pipe(
      Effect.flip,
    );
    assert.strictEqual(blocked._tag === "ConnectionBlockedError" && blocked.reason, "unencrypted");
    const tailnet = {
      httpBaseUrl: "http://100.101.102.103:3773/",
      wsBaseUrl: "ws://100.101.102.103:3773/",
    };
    assert.deepStrictEqual(
      yield* secureEndpoint(tailnet, environmentId, { descriptor: stripped }),
      { ...tailnet, addressHttpBaseUrl: tailnet.httpBaseUrl },
    );
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(() => Effect.die("no key to tunnel to")),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("descriptor is given")),
    ),
  ),
);

// Pairing keeps a link's key only after it succeeds, so a link that fails changes nothing.
it.effect("tunnels with a pairing link's key without trusting it yet", () =>
  Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    yield* credentials.put(e2eeHostPinKey(environmentId), new E2eeHostPin({ pin: "pin-old" }));
    const secured = yield* secureEndpoint(endpoint, environmentId, { linkPin: "pin-link" });
    assert.strictEqual(secured.pin, "pin-link");
    const stored = yield* credentials.get(e2eeHostPinKey(environmentId));
    assert.deepStrictEqual(
      Option.map(stored, (value) => value._tag === "E2eeHostPin" && value.pin),
      Option.some("pin-old"),
    );
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(() => Effect.succeed("http://127.0.0.1:4100/")),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("the link names the key")),
    ),
  ),
);

// iOS can lose a forwarder's port in the background; another app could bind the old one.
it.effect("forwards again instead of reusing a forwarder that lost its port", () => {
  const ports = [4100, 4200, 4300];
  let live = 4100;
  return Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const known = { descriptor: descriptorOffering("pin-1") };
    yield* secureEndpoint(endpoint, environmentId, known);
    const reused = yield* secureEndpoint(endpoint, environmentId, { ...known, reuseProven: true });
    assert.strictEqual(reused.httpBaseUrl, "http://127.0.0.1:4100/");
    assert.deepStrictEqual(ports, [4200, 4300]);

    const prepared = { ...reused, e2eeTunnelPin: "pin-1" };
    assert.strictEqual(yield* currentHttpBaseUrl(prepared), "http://127.0.0.1:4100/");

    live = 0;
    // A request on the open connection must not send its token to whatever took the port.
    assert.strictEqual(yield* currentHttpBaseUrl(prepared), "http://127.0.0.1:4200/");
    live = 0;
    const moved = yield* secureEndpoint(endpoint, environmentId, { ...known, reuseProven: true });
    assert.strictEqual(moved.httpBaseUrl, "http://127.0.0.1:4300/");
    assert.deepStrictEqual(ports, []);
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(() =>
        Effect.sync(() => {
          live = ports.shift()!;
          return `http://127.0.0.1:${live}/`;
        }),
      ),
      isForwarding: ({ localHttpBaseUrl }) =>
        Effect.succeed(new URL(localHttpBaseUrl).port === String(live)),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("descriptor is given")),
    ),
  );
});
