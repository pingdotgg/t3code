import { RegistryContext } from "@effect/atom-react";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BrokerSandboxError,
  BrokerSandboxResourceId,
  type BrokerSandboxList,
} from "@t3tools/contracts/brokerSandbox";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { APP_VERSION } from "../../branding";
import type { EnvironmentPresentation } from "../../state/environments";
import { sandboxEnvironment } from "../../state/sandboxes";
import { SavedBackendListRow } from "./SavedEnvironmentRows";
import { FleetDetails } from "./EnvironmentsMapDetails";
import { buildFleetGraph } from "@t3tools/client-runtime/environments-map";

const server = vi.hoisted(() => ({
  resources: null as BrokerSandboxList | null,
  failed: false,
  readable: true,
  reads: 0,
  generation: 0,
  now: "2026-12-05T00:00",
  answer: Promise.resolve(),
  clockListeners: new Set<() => void>(),
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => server.readable,
  useEnvironmentScopeDenied: () => !server.readable,
}));
vi.mock(import("../../hooks/useNowMinute"), () => ({
  useNowMinute: () =>
    useSyncExternalStore(
      (listener) => {
        server.clockListeners.add(listener);
        return () => server.clockListeners.delete(listener);
      },
      () => server.now,
    ),
}));
vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => false,
}));
vi.mock(import("../../state/sandboxes"), () => {
  const resources = Atom.family((_key: string) =>
    Atom.make(
      Effect.gen(function* () {
        server.reads += 1;
        yield* Effect.promise(() => server.answer);
        if (server.failed) return yield* new BrokerSandboxError({ category: "unavailable" });
        return server.resources!;
      }),
    ),
  );
  return {
    sandboxEnvironment: {
      inventory: () =>
        Atom.make(
          Effect.succeed({
            configured: false,
            configurationStatus: "not-configured",
            projects: [],
            workspaces: [],
          }),
        ),
      resources: ({ environmentId }: { environmentId: string }) =>
        resources(`${environmentId}:${server.generation}`),
    } as never,
  };
});

const id = EnvironmentId.make("e2b-controller");
const environment: EnvironmentPresentation = {
  environmentId: id,
  label: "E2B controller",
  displayUrl: "https://controller.example",
  relayManaged: false,
  pinned: false,
  entry: {
    target: new BearerConnectionTarget({
      environmentId: id,
      label: "E2B controller",
      connectionId: "saved-controller",
    }),
    profile: Option.none(),
    enabled: true,
  },
  connection: { phase: "connected", error: null, traceId: null },
  refusedRouteIds: [],
  serverConfig: Schema.decodeSync(ServerConfig)({
    environment: {
      environmentId: id,
      label: "E2B controller",
      platform: { os: "linux", arch: "x64" },
      serverVersion: APP_VERSION,
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      capabilities: { sandboxInventory: true, brokerSandboxes: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace/controller",
    keybindingsConfigPath: "/workspace/controller/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    settings: {},
    observability: {
      logsDirectoryPath: "/workspace/controller/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
  }),
};

function setup() {
  server.generation += 1;
  server.failed = false;
  server.readable = true;
  server.reads = 0;
  server.now = "2026-12-05T00:00";
  server.answer = Promise.resolve();
  server.resources = {
    configured: true,
    resources: [
      {
        id: BrokerSandboxResourceId.make("owned-e2b"),
        conversationCount: 0,
        name: "E2B workspace",
        provider: "e2b",
        leaseId: "lease-one",
        state: "running",
        deadlineMs: Date.parse("2026-12-05T00:01:00.000Z"),
        createdAtMs: 1796510000000,
        observedAtMs: 1796515200000,
      },
    ],
  };
}

function SavedManagerRow({ entry = environment }: { entry?: EnvironmentPresentation }) {
  return (
    <SavedBackendListRow
      environment={entry}
      removingEnvironmentId={null}
      onSetEnabled={() => {}}
      onSetPinned={() => {}}
      onRemove={() => {}}
      onAddRoute={() => {}}
    />
  );
}

function SelectedManagerMapDetails() {
  const graph = buildFleetGraph({
    clientLabel: "This browser",
    environments: [
      {
        environmentId: id,
        label: environment.label,
        machine: "server",
        phase: "connected",
        enabled: true,
        routes: [],
        activeRouteId: null,
        refusedRouteIds: [],
        offersLinks: false,
        canWriteAccess: false,
        hasLinkAddress: false,
        outgoing: { state: "off" },
      },
    ],
    connectMachines: [],
    now: DateTime.makeUnsafe(`${server.now}Z`),
  });
  const node = graph.nodes.find(
    (entry) => entry.kind === "environment" && entry.environmentId === id,
  )!;
  return (
    <FleetDetails
      graph={graph}
      stacks={[]}
      environments={[environment]}
      connectProblem={null}
      selection={{ kind: "node", id: node.id }}
      found={null}
      onSelect={() => {}}
      onLinkFrom={() => {}}
      onLinkBack={() => {}}
      onToggleStack={() => {}}
      renderSavedEnvironment={() => <SavedManagerRow />}
      renderConnectMachine={() => null}
      onAddEnvironment={() => {}}
    />
  );
}

describe("Environment sandbox metadata", () => {
  it.each(["list", "selected map"])(
    "shows an E2B-only manager and opens its own broker section from %s",
    async (view) => {
      setup();
      await using screen = await render(
        view === "list" ? <SavedManagerRow /> : <SelectedManagerMapDetails />,
        { router: "/settings/connections" },
      );
      await expect.element(screen.getByText("E2B controller", { exact: true })).toBeVisible();
      const link = screen.getByRole("link", { name: "1 E2B sandbox", exact: true });
      await expect.element(link).toBeVisible();
      await expect
        .element(screen.getByText("1 running at last check", { exact: true }))
        .toBeVisible();
      await userEvent.click(link);
      expect(screen.router?.state.location.pathname).toBe("/settings/sandboxes");
      expect(screen.router?.state.location.hash).toBe("broker-sandboxes-e2b-controller");
    },
  );

  it("keeps paused, unknown and expired resources linked without counting them as running", async () => {
    setup();
    const resource = server.resources!.resources[0]!;
    server.resources = {
      configured: true,
      resources: [
        { ...resource, deadlineMs: Date.parse("2026-12-04T23:59:00.000Z") },
        { ...resource, id: BrokerSandboxResourceId.make("paused"), state: "paused" },
        { ...resource, id: BrokerSandboxResourceId.make("unknown"), state: "unknown" },
        { ...resource, id: BrokerSandboxResourceId.make("deleted"), state: "stopped" },
      ],
    };
    await using screen = await render(<SavedManagerRow />);
    await expect
      .element(screen.getByRole("link", { name: "3 E2B sandboxes", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("0 running at last check", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("1 with unknown status", { exact: true })).toBeVisible();
  });

  it("updates expiry using the shared minute clock without another broker request", async () => {
    setup();
    await using screen = await render(<SavedManagerRow />);
    await expect
      .element(screen.getByText("1 running at last check", { exact: true }))
      .toBeVisible();
    await act(() => {
      server.now = "2026-12-05T00:02";
      for (const listener of server.clockListeners) listener();
    });
    await expect
      .element(screen.getByText("0 running at last check", { exact: true }))
      .toBeVisible();
    expect(server.reads).toBe(1);
  });

  it("replaces stale success with an unavailable link when the shared query fails", async () => {
    setup();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext value={registry}>
        <SavedManagerRow />
      </RegistryContext>,
    );
    await expect
      .element(screen.getByText("1 running at last check", { exact: true }))
      .toBeVisible();
    server.failed = true;
    await act(() =>
      registry.refresh(sandboxEnvironment.resources({ environmentId: id, input: {} })),
    );
    await expect
      .element(screen.getByRole("link", { name: "E2B status unavailable", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("1 running at last check", { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText("0 running at last check", { exact: true }))
      .not.toBeInTheDocument();
  });

  it("does not invent zero resources while the query is still loading", async () => {
    setup();
    let release = () => {};
    server.answer = new Promise<void>((resolve) => {
      release = resolve;
    });
    await using screen = await render(<SavedManagerRow />);
    await expect.element(screen.getByText("E2B controller", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "0 E2B sandboxes", exact: true }))
      .not.toBeInTheDocument();
    release();
    await expect
      .element(screen.getByRole("link", { name: "1 E2B sandbox", exact: true }))
      .toBeVisible();
  });

  it.each(["denied", "unsupported"])(
    "does not request resources for a %s connection",
    async (state) => {
      setup();
      server.readable = state !== "denied";
      const entry =
        state === "unsupported"
          ? {
              ...environment,
              serverConfig: {
                ...environment.serverConfig!,
                environment: {
                  ...environment.serverConfig!.environment,
                  capabilities: {
                    ...environment.serverConfig!.environment.capabilities,
                    brokerSandboxes: false,
                  },
                },
              },
            }
          : environment;
      await using screen = await render(<SavedManagerRow entry={entry} />);
      await expect.element(screen.getByText("E2B controller", { exact: true })).toBeVisible();
      await expect
        .element(screen.getByRole("link", { name: "1 E2B sandbox", exact: true }))
        .not.toBeInTheDocument();
      expect(server.reads).toBe(0);
    },
  );

  it("counts a near-term UTC lease correctly in a non-UTC browser", async () => {
    await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
    await using _timezone = {
      [Symbol.asyncDispose]: async () => {
        await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "" });
      },
    };
    expect(new Date("2026-12-05T01:07:00Z").getTimezoneOffset()).toBe(300);
    setup();
    server.now = "2026-12-05T01:07";
    server.resources = {
      configured: true,
      resources: [
        {
          ...server.resources!.resources[0]!,
          deadlineMs: Date.parse("2026-12-05T01:16:35Z"),
          observedAtMs: Date.parse("2026-12-05T01:07:00Z"),
        },
      ],
    };
    await using screen = await render(<SavedManagerRow />);
    await expect
      .element(screen.getByRole("link", { name: "1 E2B sandbox", exact: true }))
      .toBeVisible();
    expect(screen.getByText("1 running at last check", { exact: true }).query()).not.toBeNull();
    await act(() => {
      server.now = "2026-12-05T01:17";
      for (const listener of server.clockListeners) listener();
    });
    await expect
      .element(screen.getByText("0 running at last check", { exact: true }))
      .toBeVisible();
  });
});
