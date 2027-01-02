import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { currentHttpBaseUrl, makeSecureEndpoint } from "./e2eeTunnel.ts";

const provideMemoryCredentials = Effect.provideServiceEffect(
  ConnectionCredentialStore.ConnectionCredentialStore,
  Effect.sync(() => {
    const pins = new Map<string, string>();
    return ConnectionCredentialStore.make({
      get: () => Effect.succeedNone,
      put: () => Effect.void,
      remove: () => Effect.void,
      getHostPin: (id) => Effect.sync(() => Option.fromUndefinedOr(pins.get(id))),
      putHostPin: (id, pin, options) =>
        Effect.sync(() => {
          if (options?.onlyIfUnset !== true || !pins.has(id)) pins.set(id, pin);
        }),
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
    yield* credentials.putHostPin(environmentId, "pin-old");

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
    yield* credentials.putHostPin(environmentId, "pin-new");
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
    assert.isTrue(Option.isNone(yield* credentials.getHostPin(environmentId)));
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

it.effect("keeps the key a pairing saved while a first contact was proving another", () => {
  let savePaired = Effect.void;
  return Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    savePaired = Effect.orDie(credentials.putHostPin(environmentId, "pin-paired"));
    const blocked = yield* secureEndpoint(endpoint, environmentId, {
      descriptor: descriptorOffering("pin-first"),
    }).pipe(Effect.flip);
    assert.strictEqual(blocked.reason, "host-identity-changed");
    assert.deepStrictEqual(yield* credentials.getHostPin(environmentId), Option.some("pin-paired"));
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(() => Effect.as(savePaired, "http://127.0.0.1:4100/")),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("descriptor is given")),
    ),
  );
});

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

const noKey = { environmentId, label: "Studio" } as ExecutionEnvironmentDescriptor;

// Hosts update later than clients do, so one that never offered a key still connects as before.
it.effect("reaches a host without a key directly until any of its addresses proves one", () =>
  Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const lan = { httpBaseUrl: "http://192.168.1.5:3773/", wsBaseUrl: "ws://192.168.1.5:3773/" };
    for (const address of [endpoint, lan]) {
      const direct = { ...address, addressHttpBaseUrl: address.httpBaseUrl };
      assert.deepStrictEqual(
        yield* secureEndpoint(address, environmentId, { descriptor: noKey }),
        direct,
      );
      assert.deepStrictEqual(
        yield* secureEndpoint(address, environmentId, { reuseProven: true }),
        direct,
      );
    }
    // The host updates, and only its LAN address is connected again.
    yield* secureEndpoint(lan, environmentId, { descriptor: descriptorOffering("pin-1") });
    const relayed = yield* secureEndpoint(endpoint, environmentId, { reuseProven: true });
    assert.strictEqual(relayed.pin, "pin-1");
    assert.strictEqual(relayed.httpBaseUrl, "http://127.0.0.1:4100/");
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

// A relay can strip the key from the descriptor. Only the saved pin then shows that it did.
it.effect("never reaches a host in plaintext once it is known to have a key", () => {
  let opens = true;
  return Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    const requiresEncryption = { ...noKey, requiresEncryptedConnections: true } as const;
    const refused = yield* secureEndpoint(endpoint, environmentId, {
      descriptor: requiresEncryption,
    }).pipe(Effect.flip);
    assert.strictEqual(refused.reason, "host-key-missing");

    yield* credentials.putHostPin(environmentId, "pin-1");
    const secured = yield* secureEndpoint(endpoint, environmentId, { descriptor: noKey });
    assert.strictEqual(secured.pin, "pin-1");

    opens = false;
    for (const hints of [{}, { linkPin: "pin-link" }]) {
      const blocked = yield* secureEndpoint(endpoint, environmentId, {
        descriptor: noKey,
        ...hints,
      }).pipe(Effect.flip);
      assert.strictEqual(blocked._tag, "ConnectionBlockedError");
      assert.strictEqual(blocked.reason, "host-key-missing");
    }
  }).pipe(
    provideMemoryCredentials,
    Effect.provideService(ClientCapabilities.E2eeTunnel, {
      forward: Option.some(() =>
        opens
          ? Effect.succeed("http://127.0.0.1:4100/")
          : Effect.fail(
              new ClientCapabilities.E2eeTunnelForwardError({
                reason: "unreachable",
                detail: "404",
              }),
            ),
      ),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("descriptor is given")),
    ),
  );
});

// Pairing keeps a link's key only after it succeeds, so a link that fails changes nothing.
it.effect("tunnels with a pairing link's key without trusting it yet", () =>
  Effect.gen(function* () {
    const secureEndpoint = yield* makeSecureEndpoint;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    yield* credentials.putHostPin(environmentId, "pin-old");
    const secured = yield* secureEndpoint(endpoint, environmentId, { linkPin: "pin-link" });
    assert.strictEqual(secured.pin, "pin-link");
    const stored = yield* credentials.getHostPin(environmentId);
    assert.deepStrictEqual(stored, Option.some("pin-old"));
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
