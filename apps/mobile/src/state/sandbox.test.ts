import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type SandboxEnsureEvent } from "@t3tools/contracts/sandbox";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-react-native";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  session: null as null | { token: string; accessToken?: string },
  hostSleep: vi.fn(),
  setEnabled: vi.fn(),
  hostRemove: vi.fn(),
  hostStatusAtom: { host: "status" },
  registry: null as unknown,
  preferences: { sandboxControlPlaneUrl: "https://sbx.example.com/" } as Record<string, unknown>,
  preferencesAtom: null as unknown as Atom.Writable<
    AsyncResult.AsyncResult<Record<string, unknown>, unknown>
  >,
  catalogEntries: new Map<EnvironmentId, unknown>(),
  catalogAtom: null as unknown as Atom.Writable<{
    readonly entries: ReadonlyMap<EnvironmentId, unknown>;
  }>,
  removedEnvironments: [] as EnvironmentId[],
  presentations: new Map<EnvironmentId, unknown>(),
  shellSnapshots: new Map<EnvironmentId, { threads: unknown[]; archivedThreads: unknown[] }>(),
  threadIndices: new Map<EnvironmentId, Set<unknown>>(),
}));

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
// This device's sign-in to the control plane: `mocks.session`, or none.
vi.mock("./sandboxControlPlaneSignIn", () => ({
  controlPlaneSignIns: {
    state: async (url: string) => ({
      url,
      signedIn: mocks.session !== null,
      email: mocks.session ? "ada@example.com" : null,
      person: mocks.session ? "ada" : null,
    }),
    controlPlane: async (url: string) => (mocks.session ? { url, ...mocks.session } : null),
    signOut: async (url: string) => {
      mocks.session = null;
      return { url, signedIn: false, email: null, person: null };
    },
  },
}));
vi.mock("./atom-registry", async () => {
  const { AtomRegistry: Registry } = await import("effect/reactivity");
  const registry = Registry.make();
  mocks.registry = registry;
  return { appAtomRegistry: registry };
});
vi.mock("./preferences", async () => {
  const { Atom: A, AsyncResult: R } = await import("effect/reactivity");
  const { Effect: E } = await import("effect");
  mocks.preferencesAtom = A.make<AsyncResult.AsyncResult<Record<string, unknown>, unknown>>(
    R.success(mocks.preferences),
  );
  return {
    mobilePreferencesAtom: mocks.preferencesAtom,
    sandboxNameScriptAtom: A.make("latin"),
    saveMobilePreferences: {
      label: "save",
      run: (
        _registry: unknown,
        input: { transform: (current: Record<string, unknown>) => Record<string, unknown> },
      ) =>
        E.sync(() => {
          mocks.preferences = { ...mocks.preferences, ...input.transform(mocks.preferences) };
          registry().set(mocks.preferencesAtom, R.success(mocks.preferences));
        }),
    },
  };
});
vi.mock("@t3tools/client-runtime/state/sandbox", async (importOriginal) => {
  const { Atom: A } = await import("effect/reactivity");
  const { Effect: E } = await import("effect");
  const hostCommand = (run: (target: unknown) => unknown) => ({
    label: "host",
    run: (_registry: unknown, target: unknown) => E.promise(async () => run(target)),
    permissionAtom: () => A.make(false),
  });
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/state/sandbox")>()),
    createSandboxEnvironmentAtoms: () => ({
      invalidateStatus: vi.fn(),
      status: () => mocks.hostStatusAtom,
      profileSettings: () => mocks.hostStatusAtom,
      team: () => mocks.hostStatusAtom,
      sleep: hostCommand(mocks.hostSleep),
      remove: hostCommand(mocks.hostRemove),
      setProfileSetting: hostCommand(vi.fn()),
      createProfile: hostCommand(vi.fn()),
      removeProfile: hostCommand(vi.fn()),
      addTeamMember: hostCommand(vi.fn()),
      removeTeamMember: hostCommand(vi.fn()),
      ensure: hostCommand(vi.fn()),
    }),
  };
});
vi.mock("../connection/catalog", async () => {
  const { Atom: A } = await import("effect/reactivity");
  const { Effect: E } = await import("effect");
  mocks.catalogAtom = A.make<{ readonly entries: ReadonlyMap<EnvironmentId, unknown> }>({
    entries: mocks.catalogEntries,
  });
  return {
    environmentCatalog: {
      catalogValueAtom: mocks.catalogAtom,
      setEnabled: {
        label: "enable",
        run: (_registry: unknown, input: { environmentId: EnvironmentId; enabled: boolean }) =>
          E.sync(() => {
            mocks.setEnabled(input);
            mocks.presentations.set(input.environmentId, {
              entry: mocks.catalogEntries.get(input.environmentId),
              connection: { phase: "connected" },
            });
            registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
          }),
      },
      retryNow: {
        label: "retry",
        run: (_registry: unknown, environmentId: EnvironmentId) =>
          E.sync(() => {
            mocks.presentations.set(environmentId, {
              entry: mocks.catalogEntries.get(environmentId),
              connection: { phase: "connected" },
            });
            registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
          }),
      },
      pruneStaleSandboxConnections: {
        label: "prune",
        run: () => E.succeed([]),
      },
      remove: {
        label: "remove",
        run: (_registry: unknown, environmentId: EnvironmentId) =>
          E.sync(() => {
            mocks.removedEnvironments.push(environmentId);
            mocks.catalogEntries.delete(environmentId);
            registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
          }),
      },
    },
  };
});
vi.mock("./presentation", async () => {
  const { Atom: A } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      presentationsAtom: A.make(() => mocks.presentations),
      presentationAtom: (environmentId: EnvironmentId) =>
        A.make(() => mocks.presentations.get(environmentId) ?? null),
    },
  };
});
vi.mock("../connection/onboarding", () => ({ connectPairingUrl: {} }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "c0ffee00-0000-4000-8000-000000000000" }));
vi.mock("./entities", () => ({ waitForProject: vi.fn() }));
vi.mock("./projects", () => ({ environmentProjects: {}, projectEnvironment: {} }));
vi.mock("./relay", async () => {
  const E = await import("effect/Effect");
  return { relayEnvironmentDiscovery: { refresh: { label: "refresh", run: () => E.void } } };
});
vi.mock("./server", async () => {
  const { Atom: A } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: A.make(new Map()),
    serverEnvironment: { configValueAtom: () => A.make({}) },
  };
});
vi.mock("./session", async () => {
  const { Atom: A } = await import("effect/reactivity");
  return {
    environmentSession: { sessionStateAtom: () => A.make({}) },
    sessionHasScope: () => true,
  };
});
vi.mock("./shell", async () => {
  const { Atom: A } = await import("effect/reactivity");
  return {
    environmentShell: {
      statusAtom: () => A.make("live"),
      stateValueAtom: (environmentId: EnvironmentId) =>
        A.make(() => ({
          snapshot: mocks.shellSnapshots.has(environmentId)
            ? Option.some(mocks.shellSnapshots.get(environmentId))
            : Option.none(),
        })),
    },
  };
});
vi.mock("./threads", async () => {
  const { Atom: A } = await import("effect/reactivity");
  return {
    environmentThreadShells: {
      environmentThreadIndexAtom: (environmentId: EnvironmentId) =>
        A.make(() => mocks.threadIndices.get(environmentId) ?? new Set()),
    },
  };
});

import {
  controlPlaneSignedInAtom,
  forgetRemovedSandbox,
  isDeletedSandboxEnvironment,
  liveSandboxNamesByEnvironmentIdAtom,
  liveSandboxSleepStatusByEnvironmentIdAtom,
  liveSandboxSleepThreadsByEnvironmentIdAtom,
  sandboxHostCommands,
  sandboxStatusAtom,
  signOutOfControlPlane,
  streamSandboxEnsure,
} from "./sandbox";
import * as Dialog from "../components/ui/Dialog";
import {
  threadSandboxAtom,
  threadSandboxMenuActions,
  wakeSandboxForSend,
  wakeThreadSandbox,
} from "../features/sandboxes/threadSandboxMenu";
import { resolveWakeableSandboxTarget } from "../features/sandboxes/wakeSandboxEnvironment";
import { CONTROL_PLANE_SANDBOX_HOST } from "./sandbox-host";

const registry = () => mocks.registry as AtomRegistry.AtomRegistry;
const hostId = EnvironmentId.make("mac");

const called = (exit: number, stdout: string, stderr = "") =>
  new Response(JSON.stringify({ exit, stdout, stderr }));
const streamed = (events: ReadonlyArray<object>) =>
  new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(""));

/** What the control plane was asked: the path, the token, and the command. */
const asked = () =>
  mocks.fetch.mock.calls.map((call) => {
    const [url, init] = call as [string, RequestInit];
    return [
      new URL(url).pathname,
      new Headers(init.headers).get("authorization"),
      (JSON.parse(String(init.body)) as { argv: string[] }).argv,
    ];
  });

/** The settled value of a query atom, kept mounted until it settles. */
const settle = async <A>(atom: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>) => {
  const result = await executeAtomQuery(registry(), atom);
  if (result._tag !== "Success") throw new Error("The query failed.");
  return result.value;
};

describe("sandboxes in direct mode", () => {
  beforeEach(async () => {
    const { AsyncResult: R } = await import("effect/reactivity");
    mocks.fetch.mockReset();
    mocks.hostSleep.mockReset();
    mocks.setEnabled.mockReset();
    mocks.hostRemove.mockReset();
    mocks.session = { token: "id-token", accessToken: "access-token" };
    mocks.preferences = { sandboxControlPlaneUrl: "https://sbx.example.com/" };
    registry().set(mocks.preferencesAtom, R.success(mocks.preferences));
    mocks.catalogEntries.clear();
    registry().set(mocks.catalogAtom, { entries: new Map() });
    mocks.removedEnvironments = [];
    mocks.presentations.clear();
    mocks.shellSnapshots.clear();
    mocks.threadIndices.clear();
  });

  it("lists sandboxes by asking the control plane itself, with the person's token", async () => {
    mocks.fetch.mockImplementation(async (_url: string, init: RequestInit) =>
      String(init.body).includes('"profile","ls"')
        ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
        : called(0, JSON.stringify([{ name: "api", profile: "team", status: "asleep" }])),
    );
    const status = await settle(sandboxStatusAtom(CONTROL_PLANE_SANDBOX_HOST));
    expect(status.sandboxes.map((sandbox) => sandbox.name)).toEqual(["api"]);
    expect(status.sbxPath).toBe("https://sbx.example.com");
    expect(asked()).toEqual([
      ["/v1/call", "Bearer id-token", ["profile", "ls", "--json"]],
      ["/v1/call", "Bearer id-token", ["ls", "--json"]],
    ]);
  });

  it("still asks a host's server for an environment", () => {
    expect(sandboxStatusAtom(hostId)).toBe(mocks.hostStatusAtom);
  });

  it("sends a command to the control plane in direct mode, and to the host otherwise", async () => {
    mocks.fetch.mockResolvedValue(streamed([{ err: "sbx: api is asleep\n" }, { exit: 0 }]));
    mocks.hostSleep.mockResolvedValue({ ok: true, message: "host" });
    mocks.hostRemove.mockResolvedValue({ ok: true, message: "removed" });
    const direct = await runAtomCommand(registry(), sandboxHostCommands.sleep, {
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      input: { name: "api", profile: "team" },
    });
    expect(direct).toMatchObject({
      _tag: "Success",
      value: { ok: true, message: "api is asleep" },
    });
    expect(asked()).toEqual([["/v1/run", "Bearer id-token", ["sleep", "api", "--json"]]]);
    expect(
      JSON.parse(String((mocks.fetch.mock.calls[0] as [string, RequestInit])[1].body)),
    ).toEqual({
      profile: "team",
      argv: ["sleep", "api", "--json"],
    });

    mocks.fetch.mockResolvedValueOnce(streamed([{ err: "sbx: removed api\n" }, { exit: 0 }]));
    const directRemove = await runAtomCommand(registry(), sandboxHostCommands.remove, {
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      input: { name: "api", profile: "team", force: true },
    });
    expect(directRemove).toMatchObject({
      _tag: "Success",
      value: { ok: true, message: "removed api" },
    });
    expect(
      JSON.parse(String((mocks.fetch.mock.calls[1] as [string, RequestInit])[1].body)),
    ).toEqual({
      profile: "team",
      argv: ["rm", "api", "--force", "--json"],
    });

    const viaHost = await runAtomCommand(registry(), sandboxHostCommands.sleep, {
      environmentId: hostId,
      input: { name: "api", profile: "team" },
    });
    expect(viaHost).toMatchObject({ _tag: "Success", value: { message: "host" } });
    expect(mocks.hostSleep).toHaveBeenCalledWith({
      environmentId: hostId,
      input: { name: "api", profile: "team" },
    });

    const viaHostRemove = await runAtomCommand(registry(), sandboxHostCommands.remove, {
      environmentId: hostId,
      input: { name: "api", profile: "team", force: true },
    });
    expect(viaHostRemove).toMatchObject({ _tag: "Success", value: { message: "removed" } });
    expect(mocks.hostRemove).toHaveBeenCalledWith({
      environmentId: hostId,
      input: { name: "api", profile: "team", force: true },
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("lets a signed-in person run commands in direct mode", async () => {
    const permission = sandboxHostCommands.sleep.permissionAtom(CONTROL_PLANE_SANDBOX_HOST);
    expect(permission).toBe(controlPlaneSignedInAtom);
    const id = EnvironmentId.make("sleeping");
    mocks.catalogEntries.set(id, {
      profile: Option.none(),
      alternateRoutes: [],
      target: { _tag: "RelayConnectionTarget", environmentId: id, label: "sbx api-box" },
    });
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
    const menu = threadSandboxAtom(id);
    await vi.waitFor(() => expect(registry().get(permission)).toBe(true));
    expect(registry().get(menu)).toMatchObject({ name: "api-box", canWake: true });
    await signOutOfControlPlane();
    await vi.waitFor(() => expect(registry().get(permission)).toBe(false));
    expect(registry().get(menu)?.canWake).toBe(false);
  });

  it.each([
    ["available", false, true],
    ["error", false, true],
    ["reconnecting", false, true],
    ["connecting", true, false],
    ["connected", false, false],
    ["offline", false, false],
    ["unsupported", false, false],
  ] as const)(
    "keeps sandbox controls independent of the thread session in %s",
    async (phase, awaitingApproval, canWake) => {
      const { AsyncResult: R } = await import("effect/reactivity");
      const id = EnvironmentId.make(`saved-${phase}`);
      const entry = {
        enabled: phase !== "available",
        profile: Option.none(),
        alternateRoutes: [],
        target: { _tag: "RelayConnectionTarget", environmentId: id, label: "Custom Label" },
      };
      mocks.catalogEntries.set(id, entry);
      mocks.presentations.set(id, { entry, connection: { phase, awaitingApproval } });
      registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
      registry().set(
        mocks.preferencesAtom,
        R.success({ ...mocks.preferences, sandboxEnvironments: { [id]: "quiet-otter" } }),
      );
      await vi.waitFor(() => expect(registry().get(controlPlaneSignedInAtom)).toBe(true));
      const sandbox = registry().get(threadSandboxAtom(id));
      expect(sandbox).toMatchObject({
        name: "quiet-otter",
        disconnected: phase !== "connected",
        canWake,
        canShowDetails: true,
      });
      expect(threadSandboxMenuActions(sandbox, mSource).map((item) => item.id)).toEqual(
        canWake ? ["wake-sandbox", "manage-sandbox"] : ["manage-sandbox"],
      );
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );

  it("sends the access token beside the ID token", async () => {
    mocks.fetch.mockResolvedValue(streamed([{ exit: 0 }]));
    await runAtomCommand(registry(), sandboxHostCommands.sleep, {
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      input: { name: "api" },
    });
    const [, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get("x-sbx-access-token")).toBe("access-token");
  });

  it("says to sign in when nobody is", async () => {
    mocks.session = null;
    const result = await runAtomCommand(registry(), sandboxHostCommands.sleep, {
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      input: { name: "api" },
    });
    expect(result._tag).toBe("Failure");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("wakes a sandbox through the control plane and reaches it through S3 Connect", async () => {
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) =>
      url.endsWith("/v1/run")
        ? streamed([
            { err: "sbx: waking api\n" },
            { out: '{"sandbox":{"workdir":"/work/api","s3EnvironmentId":"env-api"}}' },
            { exit: 0 },
          ])
        : String(init.body).includes('"profile","ls"')
          ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
          : called(0, JSON.stringify([{ name: "api", profile: "team", status: "asleep" }])),
    );
    const events: SandboxEnsureEvent[] = [];
    const ready = await streamSandboxEnsure({
      environmentId: CONTROL_PLANE_SANDBOX_HOST,
      rpcInput: { mode: "existing", name: "api" },
      onEvent: (event) => events.push(event),
    });
    expect(ready.connection).toEqual({
      kind: "relay",
      environmentId: "env-api",
      sandboxWorkdir: "/work/api",
    });
    expect(events.map((event) => event.stage)).toEqual([
      "checking",
      "waking",
      "waking",
      "connecting",
      "ready",
    ]);
    expect(asked().at(-1)).toEqual([
      "/v1/run",
      "Bearer id-token",
      ["up", "api", "--no-open", "--json"],
    ]);
  });

  it("wakes a switched-off sandbox once and enables its saved relay without opening another workspace", async () => {
    const id = EnvironmentId.make("env-api");
    const entry = {
      enabled: false,
      profile: Option.none(),
      alternateRoutes: [],
      target: { _tag: "RelayConnectionTarget", environmentId: id, label: "sbx api" },
    };
    mocks.catalogEntries.set(id, entry);
    mocks.presentations.set(id, { entry, connection: { phase: "available" } });
    mocks.shellSnapshots.set(id, { threads: [], archivedThreads: [] });
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
    await vi.waitFor(() => expect(registry().get(threadSandboxAtom(id))?.canWake).toBe(true));
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) =>
      url.endsWith("/v1/run")
        ? streamed([
            { out: '{"sandbox":{"workdir":"/work/api","s3EnvironmentId":"env-api"}}' },
            { exit: 0 },
          ])
        : String(init.body).includes('"profile","ls"')
          ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
          : called(
              0,
              JSON.stringify([
                { name: "api", profile: "team", status: "asleep", s3EnvironmentId: id },
              ]),
            ),
    );
    const wake = wakeThreadSandbox(id);
    expect(registry().get(threadSandboxAtom(id))?.waking).toBe(true);
    await wakeThreadSandbox(id);
    expect(await wake).toBe(true);
    expect(asked().filter(([path]) => path === "/v1/run")).toEqual([
      ["/v1/run", "Bearer id-token", ["up", "api", "--no-open", "--json"]],
    ]);
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith({ environmentId: id, enabled: true });
    expect(registry().get(threadSandboxAtom(id))).toMatchObject({
      waking: false,
      canWake: false,
      disconnected: false,
    });
  });

  it("records deleted sandboxes when only archived threads remain and forgets them when empty", async () => {
    const envWithArchived = EnvironmentId.make("sbx-archived-only");
    const envEmpty = EnvironmentId.make("sbx-empty");
    const makeEntry = (environmentId: EnvironmentId, name: string) => ({
      profile: Option.none(),
      alternateRoutes: [],
      target: {
        _tag: "RelayConnectionTarget",
        environmentId,
        label: `sbx ${name}`,
      },
    });
    const { AsyncResult: R } = await import("effect/reactivity");
    mocks.catalogEntries.set(envWithArchived, makeEntry(envWithArchived, "archived-box"));
    mocks.catalogEntries.set(envEmpty, makeEntry(envEmpty, "empty-box"));
    mocks.preferences = {
      sandboxControlPlaneUrl: "https://sbx.example.com/",
      sandboxEnvironments: {
        [envWithArchived]: "archived-box",
        [envEmpty]: "empty-box",
      },
    };
    registry().set(mocks.preferencesAtom, R.success(mocks.preferences));
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });

    mocks.shellSnapshots.set(envWithArchived, {
      threads: [],
      archivedThreads: [{ id: ThreadId.make("arch-1"), projectId: ProjectId.make("p1") }],
    });
    await forgetRemovedSandbox({
      name: "archived-box",
      sshHost: null,
      s3EnvironmentId: envWithArchived,
    });
    expect(mocks.removedEnvironments).toEqual([]);
    expect(isDeletedSandboxEnvironment(envWithArchived)).toBe(true);
    expect(registry().get(threadSandboxAtom(envWithArchived))).toBeNull();
    expect(mocks.preferences.deletedSandboxEnvironmentIds).toEqual([envWithArchived]);

    mocks.shellSnapshots.set(envEmpty, { threads: [], archivedThreads: [] });
    await forgetRemovedSandbox({ name: "empty-box", sshHost: null, s3EnvironmentId: envEmpty });
    expect(mocks.removedEnvironments).toEqual([envEmpty]);
    expect(isDeletedSandboxEnvironment(envEmpty)).toBe(false);
    expect(mocks.preferences.sandboxEnvironments).toEqual({ [envWithArchived]: "archived-box" });
  });

  it("drops deleted sandboxes that never loaded a shell, and keeps ones holding threads", async () => {
    const neverLoaded = EnvironmentId.make("sbx-never-loaded");
    const withThreads = EnvironmentId.make("sbx-with-threads");
    const entry = (environmentId: EnvironmentId, name: string) => ({
      profile: Option.none(),
      alternateRoutes: [],
      enabled: true,
      target: { _tag: "RelayConnectionTarget", environmentId, label: `sbx ${name}` },
    });
    mocks.catalogEntries.set(neverLoaded, entry(neverLoaded, "gone-box"));
    mocks.catalogEntries.set(withThreads, entry(withThreads, "history-box"));
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
    mocks.shellSnapshots.set(withThreads, {
      threads: [{ id: ThreadId.make("t-1"), projectId: ProjectId.make("p1") }],
      archivedThreads: [],
    });
    mocks.fetch.mockImplementation(async (_url: string, init: RequestInit) =>
      String(init.body).includes('"profile","ls"')
        ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
        : called(0, JSON.stringify([])),
    );

    await settle(sandboxStatusAtom(CONTROL_PLANE_SANDBOX_HOST));
    await vi.waitFor(() => {
      expect(mocks.removedEnvironments).toEqual([neverLoaded]);
      expect(mocks.preferences.deletedSandboxEnvironmentIds).toEqual([withThreads]);
    });
    expect(isDeletedSandboxEnvironment(withThreads)).toBe(true);
  });

  it("reconciles relay sandboxes by s3EnvironmentId and persists discovered names", async () => {
    const relayEnv = EnvironmentId.make("env-relay-s3");
    mocks.catalogEntries.set(relayEnv, {
      profile: Option.none(),
      alternateRoutes: [],
      target: {
        _tag: "RelayConnectionTarget",
        environmentId: relayEnv,
        label: "Custom Label",
      },
    });
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
    mocks.fetch.mockImplementation(async (_url: string, init: RequestInit) =>
      String(init.body).includes('"profile","ls"')
        ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
        : called(
            0,
            JSON.stringify([
              {
                name: "api-box",
                profile: "team",
                status: "asleep",
                s3EnvironmentId: relayEnv,
                sleepThreads: [{ threadId: "t-1", status: "paused" }],
              },
            ]),
          ),
    );

    await settle(sandboxStatusAtom(CONTROL_PLANE_SANDBOX_HOST));
    expect(registry().get(liveSandboxNamesByEnvironmentIdAtom).get(relayEnv)).toBe("api-box");
    expect(resolveWakeableSandboxTarget(relayEnv)).toEqual({
      hostEnvironmentId: CONTROL_PLANE_SANDBOX_HOST,
      sandboxEnvironmentId: relayEnv,
      sandboxName: "api-box",
      sandboxProfile: "team",
    });
    expect(registry().get(liveSandboxSleepStatusByEnvironmentIdAtom).get(relayEnv)).toBe("asleep");
    expect(
      registry().get(liveSandboxSleepThreadsByEnvironmentIdAtom).get(relayEnv)?.get("t-1")?.status,
    ).toBe("paused");
    await vi.waitFor(() => {
      expect(mocks.preferences.sandboxEnvironments).toEqual({ [relayEnv]: "api-box" });
    });
  });

  it("wakes a sleeping sandbox on send, deduplicates concurrent calls, and alerts once on failure", async () => {
    vi.mocked(Dialog.alert).mockClear();
    const id = EnvironmentId.make("env-send-wake");
    const entry = {
      enabled: false,
      profile: Option.none(),
      alternateRoutes: [],
      target: { _tag: "RelayConnectionTarget", environmentId: id, label: "sbx send-box" },
    };
    mocks.catalogEntries.set(id, entry);
    mocks.presentations.set(id, { entry, connection: { phase: "available" } });
    mocks.shellSnapshots.set(id, { threads: [], archivedThreads: [] });
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });

    const runGate = Promise.withResolvers<Response>();
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) =>
      url.endsWith("/v1/run")
        ? runGate.promise
        : String(init.body).includes('"profile","ls"')
          ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
          : called(
              0,
              JSON.stringify([
                { name: "send-box", profile: "team", status: "asleep", s3EnvironmentId: id },
              ]),
            ),
    );

    const first = wakeSandboxForSend(id, { alertOnFailure: false });
    const second = wakeSandboxForSend(id, { alertOnFailure: true });
    await vi.waitFor(() => expect(registry().get(threadSandboxAtom(id))?.waking).toBe(true));

    runGate.resolve(
      streamed([
        { out: '{"sandbox":{"workdir":"/work/send-box","s3EnvironmentId":"env-send-wake"}}' },
        { exit: 0 },
      ]),
    );
    expect(await Promise.all([first, second])).toEqual([{ status: "woken" }, { status: "woken" }]);
    expect(asked().filter(([path]) => path === "/v1/run")).toEqual([
      ["/v1/run", "Bearer id-token", ["up", "send-box", "--no-open", "--json"]],
    ]);
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith({ environmentId: id, enabled: true });
    expect(registry().get(threadSandboxAtom(id))?.waking).toBe(false);
    expect(Dialog.alert).not.toHaveBeenCalled();

    const failId = EnvironmentId.make("env-send-fail");
    const failEntry = {
      enabled: false,
      profile: Option.none(),
      alternateRoutes: [],
      target: { _tag: "RelayConnectionTarget", environmentId: failId, label: "sbx fail-box" },
    };
    mocks.catalogEntries.set(failId, failEntry);
    mocks.presentations.set(failId, { entry: failEntry, connection: { phase: "available" } });
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });
    const failGate = Promise.withResolvers<Response>();
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) =>
      url.endsWith("/v1/run")
        ? failGate.promise
        : String(init.body).includes('"profile","ls"')
          ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
          : called(
              0,
              JSON.stringify([
                { name: "fail-box", profile: "team", status: "asleep", s3EnvironmentId: failId },
              ]),
            ),
    );
    const failA = wakeSandboxForSend(failId, { alertOnFailure: true });
    const failB = wakeSandboxForSend(failId, { alertOnFailure: true });
    await vi.waitFor(() => expect(registry().get(threadSandboxAtom(failId))?.waking).toBe(true));
    failGate.resolve(streamed([{ err: "sbx: boom\n" }, { exit: 1 }]));
    const [resultA, resultB] = await Promise.all([failA, failB]);
    expect(resultA.status).toBe("failed");
    expect(resultB).toEqual(resultA);
    expect(Dialog.alert).toHaveBeenCalledOnce();
  });

  it("discovers custom-labeled relay sandboxes, ignores non-sandboxes, and defers when offline", async () => {
    vi.mocked(Dialog.alert).mockClear();
    const relayId = EnvironmentId.make("env-custom-relay");
    const regularId = EnvironmentId.make("env-regular-mac");
    const offlineId = EnvironmentId.make("env-offline");
    for (const [id, label] of [
      [relayId, "My Cloud Workspace"],
      [regularId, "Work Laptop"],
      [offlineId, "sbx offline-box"],
    ] as const) {
      const entry = {
        enabled: true,
        profile: Option.none(),
        alternateRoutes: [],
        target: { _tag: "RelayConnectionTarget", environmentId: id, label },
      };
      mocks.catalogEntries.set(id, entry);
      mocks.presentations.set(id, {
        entry,
        connection: { phase: id === offlineId ? "offline" : "error" },
      });
      mocks.shellSnapshots.set(id, { threads: [], archivedThreads: [] });
    }
    registry().set(mocks.catalogAtom, { entries: new Map(mocks.catalogEntries) });

    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) =>
      url.endsWith("/v1/run")
        ? streamed([
            { out: '{"sandbox":{"workdir":"/work/custom","s3EnvironmentId":"env-custom-relay"}}' },
            { exit: 0 },
          ])
        : String(init.body).includes('"profile","ls"')
          ? called(0, JSON.stringify({ defaultProfile: "team", profiles: [{ name: "team" }] }))
          : called(
              0,
              JSON.stringify([
                {
                  name: "custom-box",
                  profile: "team",
                  status: "asleep",
                  s3EnvironmentId: relayId,
                },
              ]),
            ),
    );

    expect(await wakeSandboxForSend(offlineId, { alertOnFailure: true })).toEqual({
      status: "deferred",
    });
    expect(mocks.fetch).not.toHaveBeenCalled();

    expect(await wakeSandboxForSend(regularId, { alertOnFailure: true })).toEqual({
      status: "not-wakeable",
    });
    expect(asked().filter(([path]) => path === "/v1/run")).toEqual([]);
    expect(Dialog.alert).not.toHaveBeenCalled();

    expect(await wakeSandboxForSend(relayId, { alertOnFailure: true })).toEqual({
      status: "woken",
    });
    expect(asked().filter(([path]) => path === "/v1/run")).toEqual([
      ["/v1/run", "Bearer id-token", ["up", "custom-box", "--no-open", "--json"]],
    ]);
  });
});
