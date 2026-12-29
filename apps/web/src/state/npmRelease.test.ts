import * as NodeAssert from "node:assert/strict";

import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { npmReleaseAtom, servedAppUpdateAtom } from "./npmRelease";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";

vi.mock("./server", () => ({
  serverEnvironment: { npmRelease: vi.fn(), configValueAtom: vi.fn() },
}));
vi.mock("./presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: Atom.make(["first", "second"]) },
}));
vi.mock("./primaryEnvironment", () => ({
  primaryEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null),
}));
vi.mock("./session", () => ({
  environmentSession: { sessionStateAtom: () => Atom.make(null) },
  sessionHasScope: (_: unknown, scope: string) => scope === AuthEnvironmentMaintainScope,
}));

const version = "0.0.46-nightly.20261012.3021";
const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);

const configFor = (
  environmentId: EnvironmentId | null,
  supported = true,
  serverSelfUpdate?: "boot-service",
) =>
  decodeServerConfig({
    environment: {
      environmentId,
      label: environmentId,
      platform: { os: "linux", arch: "x64" },
      serverVersion: version,
      capabilities: {
        repositoryIdentity: true,
        ...(supported ? { npmReleaseLookup: true } : {}),
        ...(serverSelfUpdate ? { serverSelfUpdate } : {}),
      },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    cwd: "/test",
    keybindingsConfigPath: "/test/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/test/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
  });

function setup(supported = true) {
  vi.mocked(serverEnvironment.configValueAtom)
    .mockReset()
    .mockImplementation((environmentId) => Atom.make(configFor(environmentId, supported)));
  return vi.mocked(serverEnvironment.npmRelease).mockReset();
}

function mountServedAppUpdate() {
  const registry = AtomRegistry.make();
  NodeAssert.ok(
    Atom.isWritable<EnvironmentId | null, EnvironmentId | null>(primaryEnvironmentIdAtom),
  );
  registry.set(primaryEnvironmentIdAtom, first);
  registry.mount(servedAppUpdateAtom);
  return {
    registry,
    read: () => registry.get(servedAppUpdateAtom),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it.effect(
  "resolves track metadata through the primary environment and follows primary changes",
  () =>
    Effect.gen(function* () {
      const query = setup();
      query.mockImplementation(({ environmentId }) =>
        Atom.make(
          AsyncResult.success({ version, databaseMigration: environmentId === first ? 42 : 43 }),
        ),
      );
      const registry = AtomRegistry.make();
      const release = npmReleaseAtom("nightly");
      NodeAssert.ok(
        Atom.isWritable<EnvironmentId | null, EnvironmentId | null>(primaryEnvironmentIdAtom),
        "Expected the mocked primary environment atom to be writable.",
      );
      registry.set(primaryEnvironmentIdAtom, first);
      const unmount = registry.mount(release);
      try {
        expect(
          yield* AtomRegistry.getResult(registry, release, { suspendOnWaiting: true }),
        ).toEqual({
          version,
          databaseMigration: 42,
        });
        registry.set(primaryEnvironmentIdAtom, second);
        expect(
          yield* AtomRegistry.getResult(registry, release, { suspendOnWaiting: true }),
        ).toEqual({
          version,
          databaseMigration: 43,
        });
      } finally {
        unmount();
        registry.dispose();
      }
    }),
);

it("offers a browser the newer build its self-updating primary server can install", () => {
  type Release = AsyncResult.AsyncResult<{ readonly version: string }>;
  const newer = "0.0.46-nightly.20261013.3040";
  const query = setup();
  const answer = Atom.make<Release>(AsyncResult.success({ version: newer })).pipe(Atom.keepAlive);
  query.mockImplementation(() => answer);
  using manual = mountServedAppUpdate();
  expect(manual.read()).toBeNull();
  expect(query).not.toHaveBeenCalled();

  vi.mocked(serverEnvironment.configValueAtom).mockImplementation((id) =>
    Atom.make(configFor(id, true, "boot-service")),
  );
  using served = mountServedAppUpdate();
  expect(served.read()).toBe(newer);
  expect(query).toHaveBeenCalledWith({ environmentId: first, input: { spec: "nightly" } });

  served.registry.set(answer, AsyncResult.failure(Cause.die("offline")));
  expect(served.read()).toBe(newer);
  served.registry.set(answer, AsyncResult.success({ version }));
  expect(served.read()).toBeNull();
});
