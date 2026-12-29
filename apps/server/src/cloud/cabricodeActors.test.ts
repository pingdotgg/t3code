import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  classifyCloudActor,
  GRANTEE_SCOPES,
  revocationTargets,
  sessionUserId,
} from "./cabricodeActors.ts";
import { CLOUD_LINKED_USER_ID } from "./config.ts";

const sub = "owner-1";

describe("cabricodeActors", () => {
  it("gives each grant level exactly its scopes, and none that manage access or the link", () => {
    const operate = [
      "orchestration:read",
      "orchestration:operate",
      "terminal:read",
      "terminal:operate",
      "filesystem:read",
      "filesystem:write",
      "preview:operate",
      "source-control:write",
    ];
    expect(GRANTEE_SCOPES).toEqual({
      connect: ["orchestration:read"],
      operate,
      admin: [
        ...operate,
        "settings:write",
        "providers:manage",
        "environment:maintain",
        "diagnostics:read",
      ],
    });
    expect(
      Object.values(GRANTEE_SCOPES)
        .flat()
        .filter((scope) => /^(access|relay):/.test(scope)),
    ).toEqual([]);
  });

  it("recognizes the owner and grantees, and rejects every other combination", () => {
    const owner = Option.some({
      userId: sub,
      subject: "cloud-connect",
      scopes: AuthStandardClientScopes,
    });
    expect(classifyCloudActor({ sub })).toEqual(owner);
    expect(classifyCloudActor({ sub, actorUserId: sub })).toEqual(owner);
    for (const grantAccessLevel of ["connect", "operate", "admin"] as const) {
      expect(classifyCloudActor({ sub, actorUserId: "user-2", grantAccessLevel })).toEqual(
        Option.some({
          userId: "user-2",
          subject: "cabricode-actor:user-2",
          scopes: GRANTEE_SCOPES[grantAccessLevel],
        }),
      );
      // Linked the machine, which has another owner now.
      expect(classifyCloudActor({ sub, actorUserId: sub, grantAccessLevel })).toEqual(
        Option.some({
          userId: sub,
          subject: `cabricode-actor:${sub}`,
          scopes: GRANTEE_SCOPES[grantAccessLevel],
        }),
      );
      expect(Option.isNone(classifyCloudActor({ sub, grantAccessLevel }))).toBe(true);
    }
    expect(Option.isNone(classifyCloudActor({ sub, actorUserId: "user-2" }))).toBe(true);
  });

  it("revokes the owner only when the proof names them", () => {
    const everyGrantee = { subject: "cabricode-actor:", match: "prefix" };
    expect(revocationTargets({ sub })).toEqual([everyGrantee]);
    expect(revocationTargets({ sub, keepAwaitingApproval: true })).toEqual([
      { ...everyGrantee, keepAwaitingApproval: true },
    ]);
    expect(revocationTargets({ sub, actorUserId: sub })).toEqual([
      { subject: "cloud-connect", match: "exact" },
      { subject: `cabricode-actor:${sub}`, match: "exact" },
    ]);
    expect(revocationTargets({ sub, actorUserId: "user-2" })).toEqual([
      { subject: "cabricode-actor:user-2", match: "exact" },
    ]);
  });

  it.effect("names the account behind a session only when the cloud vouched for it", () =>
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(CLOUD_LINKED_USER_ID, new TextEncoder().encode(sub));
      expect(yield* sessionUserId("cabricode-actor:user-2")).toBe("user-2");
      expect(yield* sessionUserId("cloud-connect")).toBe(sub);
      expect(yield* sessionUserId("one-time-token")).toBeNull();
      expect(yield* sessionUserId("desktop-bootstrap")).toBeNull();
    }).pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cabricode-actors-" })),
          Layer.provide([NodeServices.layer, NodeCrypto.layer]),
        ),
      ),
    ),
  );
});
