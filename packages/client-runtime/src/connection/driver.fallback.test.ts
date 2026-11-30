import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { RpcSession } from "../rpc/session.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { connectOverRoutes } from "./driver.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";

describe("connection route fallback", () => {
  const connectWithOlderPreferredServer = Effect.fnUntraced(function* (silent: boolean) {
    const environmentId = EnvironmentId.make("shared-environment");
    const label = "Remote host";
    const direct = new BearerConnectionTarget({ environmentId, label, connectionId: "direct" });
    const relay = new RelayConnectionTarget({ environmentId, label });
    const profile = new BearerConnectionProfile({
      environmentId,
      label,
      connectionId: direct.connectionId,
      httpBaseUrl: "https://preview.example.test/",
      wsBaseUrl: "wss://preview.example.test/",
    });
    const session: RpcSession = {
      client: {} as RpcSession["client"],
      initialConfig: Effect.die("unused"),
      subscribeServerConfig: () => Stream.never,
      ready: Effect.void,
      closed: Effect.never,
      probe: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
    };
    const lease = yield* Effect.scoped(
      connectOverRoutes(
        {
          target: direct,
          profile: Option.some(profile),
          enabled: true,
          alternateRoutes: [{ target: relay, profile: Option.none() }],
        },
        (route) =>
          Effect.succeed(silent ? "silent" : route.target === direct ? "answered" : "unchecked"),
        (route) => {
          const descriptor: ExecutionEnvironmentDescriptor = {
            environmentId,
            label,
            platform: { os: "linux", arch: "x64" },
            serverVersion: route.target === direct ? "0.0.1" : "1.0.0",
            orchestrationProtocolVersion:
              route.target === direct
                ? ORCHESTRATION_PROTOCOL_VERSION - 1
                : ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          };
          const error = orchestrationProtocolCompatibilityError(descriptor);
          if (error !== null) return Effect.fail(error);
          return Effect.succeed({
            session,
            prepared: {
              target: route.target,
              environmentId,
              label,
              httpBaseUrl: "https://relay.example.test/",
              socketUrl: "wss://relay.example.test/ws",
              httpAuthorization: null,
              descriptor,
            },
          });
        },
      ).pipe(
        Effect.map(({ prepared }) => prepared.target._tag),
        Effect.catch((error) => Effect.succeed(error.reason)),
      ),
    );

    expect(lease).toBe("RelayConnectionTarget");
  });
  it.effect.each([
    { check: "answered", silent: false },
    { check: "silent", silent: true },
  ])("connects over relay after an incompatible $check route", ({ silent }) =>
    connectWithOlderPreferredServer(silent),
  );
});
