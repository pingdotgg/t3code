import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { AgentsDeviceHosts } from "../../domain/settings/AgentsDevicesModel.ts";
import { AgentsDevicesRequestError, type AgentsDevicesApi } from "./AgentsDevicesApi.ts";

export const makeMemory = Effect.gen(function* () {
  const hostsRef = yield* Ref.make<AgentsDeviceHosts>({
    ssh: [],
    eas: [],
    simlock: [],
    simlockEnabled: true,
    supportsEas: true,
    supportsSimlock: true,
    supportsHostRetry: true,
  });
  const copiedRef = yield* Ref.make<ReadonlyArray<string>>([]);
  const shape: AgentsDevicesApi = {
    deviceHosts: Ref.get(hostsRef),
    saveDeviceHosts: (patch) =>
      Ref.update(hostsRef, (hosts) => ({
        ...hosts,
        ssh: patch.deviceHosts ?? hosts.ssh,
        eas: patch.easDeviceHosts ?? hosts.eas,
        simlock: patch.simlockDeviceHosts ?? hosts.simlock,
      })),
    testSshDeviceHost: (host) =>
      host.target.includes("unreachable")
        ? Effect.fail(
            new AgentsDevicesRequestError({
              operation: "testSshDeviceHost",
              hostId: host.id,
              cause: new Error("ssh: connect to host timed out"),
            }),
          )
        : Effect.succeed({
            kind: host.target.includes("localhost") ? "local" : "ssh",
            platforms: [
              { platform: "ios", available: true },
              { platform: "android", available: false, reason: "No Android SDK" },
            ],
            hubInstalled: true,
            detail: null,
          }),
    checkEasAccount: () =>
      Effect.succeed({
        signedInAs: "expo-dev",
        credentialSource: "settings",
        apps: [{ id: "app-1", fullName: "@expo-dev/demo" }],
      }),
    checkSimlockIdentity: (input) =>
      Effect.succeed({
        gatewayUrl: input.gatewayUrl ?? "https://gateway.example.ts.net:4700",
        signedInAs: "agent",
        tokenSource: input.agentToken === undefined ? "env" : "entered",
      }),
    retryDeviceHost: () => Effect.void,
    copyText: (text) => Ref.update(copiedRef, (copied) => [...copied, text]),
  };
  return shape;
});
