import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CabriCodeRevokeActorResponse,
  CabriCodeThreadAuthorsEvent,
  RelayCloudRevokeActorProofPayload,
} from "./cabricodeEnvironment.ts";
import {
  EnvironmentConnectHttpClientApi,
  CabriCodeRevokeActorEndpoint,
} from "./environmentConnectHttp.ts";
import { EnvironmentHttpApi } from "./environmentHttp.ts";
import {
  RelayCloudMintCredentialProofPayload,
  RelayEnvironmentMintResponseProofPayload,
} from "./relay.ts";

const decodeMintRequest = Schema.decodeUnknownSync(RelayCloudMintCredentialProofPayload);
const decodeMintResponse = Schema.decodeUnknownSync(RelayEnvironmentMintResponseProofPayload);
const decodeAuthorsEvent = Schema.decodeUnknownSync(CabriCodeThreadAuthorsEvent);
const encodeAuthorsEvent = Schema.encodeSync(CabriCodeThreadAuthorsEvent);

const claims = {
  iss: "https://cloud.example.com",
  aud: "t3-env:env-1",
  sub: "owner-1",
  jti: "jti-1",
  iat: 1,
  exp: 2,
  environmentId: "env-1",
};

describe("revoking a grantee", () => {
  const accepts = Schema.is(RelayCloudRevokeActorProofPayload);
  const proof = { ...claims, nonce: "n", scope: ["environment:revoke-actor"] };

  it("names one person or, without a name, everyone", () => {
    expect(accepts({ ...proof, actorUserId: "user-2" })).toBe(true);
    expect(accepts(proof)).toBe(true);
    // A blank name must not fall through to everyone.
    expect(accepts({ ...proof, actorUserId: "" })).toBe(false);
    expect(accepts({ ...proof, actorUserId: undefined })).toBe(false);
  });

  it("takes no other scope, missing, extra or meant for connecting", () => {
    expect(accepts({ ...proof, scope: [] })).toBe(false);
    expect(accepts({ ...proof, scope: ["environment:connect"] })).toBe(false);
    expect(accepts({ ...proof, scope: [...proof.scope, "environment:connect"] })).toBe(false);
  });

  it("counts what ended", () => {
    const ended = Schema.is(CabriCodeRevokeActorResponse);
    expect(ended({ ok: true, revokedSessions: 0, revokedLinks: 2 })).toBe(true);
    expect(ended({ ok: true, revokedSessions: -1, revokedLinks: 0 })).toBe(false);
  });

  it("is the same endpoint for the cloud and the host", () => {
    const { cabricodeRevokeActor } = EnvironmentConnectHttpClientApi.groups.connect.endpoints;
    expect(cabricodeRevokeActor).toBe(CabriCodeRevokeActorEndpoint);
    expect(EnvironmentHttpApi.groups.connect.endpoints.cabricodeRevokeActor).toBe(
      cabricodeRevokeActor,
    );
    expect(cabricodeRevokeActor.path).toBe("/api/cabricode/cloud/revoke-actor");
  });
});

describe("the grantee in the relay's mint proofs", () => {
  const request = {
    ...claims,
    clientProofKeyThumbprint: "jkt",
    cnf: { jkt: "jkt" },
    nonce: "n",
    scope: ["environment:connect"],
  };
  const response = {
    ...claims,
    clientProofKeyThumbprint: "jkt",
    requestNonce: "n",
    credential: "c",
  };
  const grantee = { actorUserId: "user-2", grantAccessLevel: "operate" };

  it.each([
    ["request", decodeMintRequest, request],
    ["response", decodeMintResponse, response],
  ])("is optional in the %s, so an older peer still understands it", (_, decode, payload) => {
    expect(decode(payload)).toEqual(payload);
    expect(decode({ ...payload, ...grantee })).toEqual({ ...payload, ...grantee });
    expect(() => decode({ ...payload, ...grantee, grantAccessLevel: "owner" })).toThrow();
  });

  it("carries a name but never an address", () => {
    const sent = { ...request, actorDisplayName: "Mia", actorEmail: "mia@example.com" };
    expect(decodeMintRequest(sent)).toEqual({
      ...request,
      actorDisplayName: "Mia",
    });
  });
});

describe("thread authors", () => {
  const author = { userId: "user-1", displayName: null, self: true };

  it.each([
    [
      "snapshot",
      {
        type: "snapshot",
        snapshot: {
          authorsByMessageId: { "message-1": "user-1" },
          authorsByUserId: { "user-1": author },
        },
      },
    ],
    ["attributed", { type: "attributed", messageId: "message-2", author }],
  ])("round-trips a %s event", (_, event) => {
    expect(encodeAuthorsEvent(decodeAuthorsEvent(event))).toEqual(event);
  });
});
