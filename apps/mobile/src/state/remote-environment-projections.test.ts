import type {
  EnvironmentPresentation,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import {
  PrimaryConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  createRemoteEnvironmentProjectionAtoms,
  createSavedEnvironmentLabelsAtom,
} from "./remote-environment-projections";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const OTHER_ENVIRONMENT_ID = EnvironmentId.make("environment-2");

function target(environmentId: EnvironmentId, endpoint: string = environmentId) {
  return new PrimaryConnectionTarget({
    environmentId,
    label: `Environment ${environmentId}`,
    httpBaseUrl: `https://${endpoint}.example.test`,
    wsBaseUrl: `wss://${endpoint}.example.test`,
  });
}

function presentation(
  environmentId: EnvironmentId,
  endpoint: string = environmentId,
  serverConfig: ServerConfig | null = null,
): EnvironmentPresentation {
  return {
    entry: { target: target(environmentId, endpoint), profile: Option.none(), enabled: true },
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig,
    refusedRouteIds: [],
  };
}

function prepared(
  environmentId: EnvironmentId,
  endpoint: string,
  token: string,
): PreparedConnection {
  return {
    environmentId,
    label: `Environment ${environmentId}`,
    httpBaseUrl: `https://${endpoint}.example.test`,
    socketUrl: `wss://${endpoint}.example.test/ws?token=redacted`,
    httpAuthorization: { _tag: "Bearer", token },
    target: target(environmentId, endpoint),
  };
}

function makeHarness() {
  const presentationAtoms = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<EnvironmentPresentation | null>(presentation(environmentId)),
  );
  const preparedConnectionAtoms = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Option.Option<PreparedConnection>>(Option.none()),
  );
  const serverConfigAtoms = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ServerConfig | null>(null),
  );
  const projections = createRemoteEnvironmentProjectionAtoms({
    presentationAtom: presentationAtoms,
    preparedConnectionAtom: preparedConnectionAtoms,
    serverConfigAtom: serverConfigAtoms,
  });

  return {
    registry: AtomRegistry.make(),
    presentationAtom: presentationAtoms,
    preparedConnectionAtom: preparedConnectionAtoms,
    serverConfigAtom: serverConfigAtoms,
    projections,
  };
}

describe("remote environment projections", () => {
  it("shares each environment projection and invalidates only changed inputs", () => {
    const harness = makeHarness();
    const firstConsumer = Atom.make((get) =>
      get(harness.projections.savedConnectionAtom(ENVIRONMENT_ID)),
    );
    const secondConsumer = Atom.make((get) =>
      get(harness.projections.savedConnectionAtom(ENVIRONMENT_ID)),
    );
    const otherConsumer = Atom.make((get) =>
      get(harness.projections.savedConnectionAtom(OTHER_ENVIRONMENT_ID)),
    );
    const initial = harness.registry.get(firstConsumer);
    const otherInitial = harness.registry.get(otherConsumer);

    expect(harness.registry.get(secondConsumer)).toBe(initial);
    expect(initial).toMatchObject({
      environmentLabel: "Environment environment-1",
      pairingUrl: "https://environment-1.example.test",
      displayUrl: "https://environment-1.example.test",
      httpBaseUrl: "https://environment-1.example.test",
      wsBaseUrl: "wss://environment-1.example.test",
      bearerToken: null,
    });

    harness.registry.set(
      harness.preparedConnectionAtom(ENVIRONMENT_ID),
      Option.some(prepared(ENVIRONMENT_ID, "rotated", "rotated-token")),
    );
    const rotated = harness.registry.get(firstConsumer);

    expect(rotated).not.toBe(initial);
    expect(rotated).toMatchObject({
      httpBaseUrl: "https://rotated.example.test",
      wsBaseUrl: "wss://rotated.example.test",
      bearerToken: "rotated-token",
    });
    expect(harness.registry.get(secondConsumer)).toBe(rotated);
    expect(harness.registry.get(otherConsumer)).toBe(otherInitial);

    harness.registry.set(harness.preparedConnectionAtom(ENVIRONMENT_ID), Option.none());
    harness.registry.set(
      harness.presentationAtom(ENVIRONMENT_ID),
      presentation(ENVIRONMENT_ID, "catalog-updated"),
    );

    expect(harness.registry.get(firstConsumer)).toMatchObject({
      displayUrl: "https://catalog-updated.example.test",
      httpBaseUrl: "https://catalog-updated.example.test",
      wsBaseUrl: "wss://catalog-updated.example.test",
      bearerToken: null,
    });
  });

  it("keeps saved environment labels stable across prepared connection and non-label churn while updating on rename and membership changes", () => {
    const registry = AtomRegistry.make();
    const makeEntry = (
      environmentId: EnvironmentId,
      label: string,
      endpoint: string = environmentId,
      enabled = true,
    ) => ({
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl: `https://${endpoint}.example.test`,
        wsBaseUrl: `wss://${endpoint}.example.test`,
      }),
      profile: Option.none(),
      enabled,
    });
    const catalogValueAtom = Atom.make({
      isReady: true,
      entries: new Map([
        [ENVIRONMENT_ID, makeEntry(ENVIRONMENT_ID, "Work Mac")],
        [OTHER_ENVIRONMENT_ID, makeEntry(OTHER_ENVIRONMENT_ID, "Linux Box")],
      ]),
    });
    const preparedConnectionAtoms = Atom.family((_environmentId: EnvironmentId) =>
      Atom.make<Option.Option<PreparedConnection>>(Option.none()),
    );
    const presentationAtoms = Atom.family((environmentId: EnvironmentId) =>
      Atom.make<EnvironmentPresentation | null>((get) => {
        const entry = get(catalogValueAtom).entries.get(environmentId);
        return entry === undefined
          ? null
          : {
              entry,
              connection: { phase: "connected", error: null, traceId: null },
              serverConfig: null,
              refusedRouteIds: [],
            };
      }),
    );
    const serverConfigAtoms = Atom.family((_environmentId: EnvironmentId) =>
      Atom.make<ServerConfig | null>(null),
    );
    const projections = createRemoteEnvironmentProjectionAtoms({
      presentationAtom: presentationAtoms,
      preparedConnectionAtom: preparedConnectionAtoms,
      serverConfigAtom: serverConfigAtoms,
    });
    const labelsAtom = createSavedEnvironmentLabelsAtom(catalogValueAtom);

    const initialLabels = registry.get(labelsAtom);
    const initialSavedConnection = registry.get(projections.savedConnectionAtom(ENVIRONMENT_ID));
    expect(initialLabels).toEqual(
      new Map([
        [ENVIRONMENT_ID, "Work Mac"],
        [OTHER_ENVIRONMENT_ID, "Linux Box"],
      ]),
    );

    // Prepared connection churn updates the live saved connection without invalidating labels.
    registry.set(
      preparedConnectionAtoms(ENVIRONMENT_ID),
      Option.some(prepared(ENVIRONMENT_ID, "rotated", "token-1")),
    );
    expect(registry.get(projections.savedConnectionAtom(ENVIRONMENT_ID))).not.toBe(
      initialSavedConnection,
    );
    expect(registry.get(projections.savedConnectionAtom(ENVIRONMENT_ID))?.bearerToken).toBe(
      "token-1",
    );
    expect(registry.get(labelsAtom)).toBe(initialLabels);

    registry.set(preparedConnectionAtoms(ENVIRONMENT_ID), Option.none());
    expect(registry.get(projections.savedConnectionAtom(ENVIRONMENT_ID))?.bearerToken).toBeNull();
    expect(registry.get(labelsAtom)).toBe(initialLabels);

    // Non-label catalog updates (endpoint or enabled flag) keep labels stable.
    registry.set(catalogValueAtom, {
      isReady: true,
      entries: new Map([
        [ENVIRONMENT_ID, makeEntry(ENVIRONMENT_ID, "Work Mac", "new-endpoint", false)],
        [OTHER_ENVIRONMENT_ID, makeEntry(OTHER_ENVIRONMENT_ID, "Linux Box")],
      ]),
    });
    expect(registry.get(labelsAtom)).toBe(initialLabels);

    // Renaming an environment invalidates labels immediately.
    registry.set(catalogValueAtom, {
      isReady: true,
      entries: new Map([
        [ENVIRONMENT_ID, makeEntry(ENVIRONMENT_ID, "Studio Mac", "new-endpoint", false)],
        [OTHER_ENVIRONMENT_ID, makeEntry(OTHER_ENVIRONMENT_ID, "Linux Box")],
      ]),
    });
    const renamed = registry.get(labelsAtom);
    expect(renamed).not.toBe(initialLabels);
    expect(renamed.get(ENVIRONMENT_ID)).toBe("Studio Mac");

    // Removing an environment updates membership and count (2 -> 1).
    registry.set(catalogValueAtom, {
      isReady: true,
      entries: new Map([[ENVIRONMENT_ID, makeEntry(ENVIRONMENT_ID, "Studio Mac")]]),
    });
    const singleHost = registry.get(labelsAtom);
    expect(singleHost).not.toBe(renamed);
    expect(singleHost.size).toBe(1);

    // Adding an environment back updates membership and count (1 -> 2).
    const thirdId = EnvironmentId.make('env:weird,\n["3"]');
    registry.set(catalogValueAtom, {
      isReady: true,
      entries: new Map([
        [ENVIRONMENT_ID, makeEntry(ENVIRONMENT_ID, "Studio Mac")],
        [thirdId, makeEntry(thirdId, "Build Box")],
      ]),
    });
    const readded = registry.get(labelsAtom);
    expect(readded).not.toBe(singleHost);
    expect(readded.get(thirdId)).toBe("Build Box");
  });

  it("projects SSH environments without a username without a null@ prefix", () => {
    const harness = makeHarness();
    const sshId = EnvironmentId.make("ssh-env-1");
    harness.registry.set(harness.presentationAtom(sshId), {
      entry: {
        target: new SshConnectionTarget({
          environmentId: sshId,
          label: "Build Box",
          connectionId: "ssh-1",
        }),
        profile: Option.some(
          new SshConnectionProfile({
            connectionId: "ssh-1",
            environmentId: sshId,
            label: "Build Box",
            target: {
              alias: "build-host",
              hostname: "build-host",
              username: null,
              port: null,
            },
          }),
        ),
        enabled: true,
      },
      connection: { phase: "available", error: null, traceId: null },
      serverConfig: null,
      refusedRouteIds: [],
    });

    expect(harness.registry.get(harness.projections.savedConnectionAtom(sshId))).toMatchObject({
      environmentLabel: "Build Box",
      pairingUrl: "build-host",
      displayUrl: "build-host",
    });
  });
});
