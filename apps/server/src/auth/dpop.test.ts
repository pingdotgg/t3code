import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { checkRequestDpopProof, mapDpopReplayStoreError, resolveDpopRequestUrl } from "./dpop.ts";

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new ServerSecretStore.SecretStorePersistError({
    resource: "DPoP proof",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "dpop-proof.bin",
    }),
  });

const unusedSecretStoreLayer = Layer.succeed(
  ServerSecretStore.ServerSecretStore,
  ServerSecretStore.ServerSecretStore.of({
    get: () => Effect.succeedNone,
    set: () => Effect.void,
    create: () => Effect.void,
    getOrCreateRandom: () => Effect.die("unused"),
    remove: () => Effect.void,
  }),
);

describe("mapDpopReplayStoreError", () => {
  it("reports replay conflicts as invalid credentials", () => {
    const cause = storeFailure("AlreadyExists");
    const error = mapDpopReplayStoreError(cause);

    expect(error._tag).toBe("ServerAuthInvalidCredentialError");
    if (error._tag === "ServerAuthInvalidCredentialError") {
      expect(error.cause).toBe(cause);
      expect(error.dpopFailureReason).toBe("replay");
    }
  });
});

describe("resolveDpopRequestUrl & checkRequestDpopProof", () => {
  it.effect("uses x-forwarded-host and x-forwarded-proto only from loopback peers", () =>
    Effect.gen(function* () {
      const key = makeDpopKey();
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      const proof = key.sign({
        method: "POST",
        url: "https://abc123.env.example.com/api/t3-connect/redeem",
        token: "access-token-1",
        iat,
      });

      const loopbackRequest = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1:4321/api/t3-connect/redeem", {
          method: "POST",
          headers: {
            host: "127.0.0.1:4321",
            "x-forwarded-host": "abc123.env.example.com",
            "x-forwarded-proto": "https",
            dpop: proof,
          },
        }),
      ).modify({
        remoteAddress: Option.some("::ffff:127.0.0.1"),
      });

      expect(Option.getOrNull(resolveDpopRequestUrl(loopbackRequest))?.href).toBe(
        "https://abc123.env.example.com/api/t3-connect/redeem",
      );

      const checked = yield* checkRequestDpopProof({
        request: loopbackRequest,
        expectedThumbprint: key.thumbprint,
        expectedAccessToken: "access-token-1",
      });
      expect(checked.thumbprint).toBe(key.thumbprint);

      const remoteRequest = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1:4321/api/t3-connect/redeem", {
          method: "POST",
          headers: {
            "x-forwarded-host": "abc123.env.example.com",
            "x-forwarded-proto": "https",
            dpop: proof,
          },
        }),
      ).modify({
        headers: {
          host: "127.0.0.1:4321",
          "x-forwarded-host": "abc123.env.example.com",
          "x-forwarded-proto": "https",
          dpop: proof,
        } as never,
        remoteAddress: Option.some("203.0.113.10"),
      });

      expect(Option.getOrNull(resolveDpopRequestUrl(remoteRequest))?.href).toBe(
        "https://127.0.0.1:4321/api/t3-connect/redeem",
      );

      const rejected = yield* Effect.flip(
        checkRequestDpopProof({
          request: remoteRequest,
          expectedThumbprint: key.thumbprint,
          expectedAccessToken: "access-token-1",
        }),
      );
      expect(rejected._tag).toBe("ServerAuthInvalidCredentialError");
      if (rejected._tag === "ServerAuthInvalidCredentialError") {
        expect(rejected.dpopFailureReason).toBe("request_mismatch");
      }
    }).pipe(Effect.provide(Layer.mergeAll(unusedSecretStoreLayer, NodeCrypto.layer))),
  );
});
