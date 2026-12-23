import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ServerSandboxInventoryError,
  type ServerSandboxInventory,
} from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SandboxesSettings, EnvironmentSandboxSummary } from "./SandboxesSettings";
import SandboxesDemo from "./SandboxesDemo";
import type { EnvironmentPresentation } from "../../state/environments";

const server = vi.hoisted(() => ({
  inventory: null as ServerSandboxInventory | null,
  failure: false,
  reads: 0,
  allowed: true,
}));

const environment = {
  environmentId: EnvironmentId.make("sandbox-host"),
  label: "Test host",
  connection: { phase: "connected" },
  serverConfig: { environment: { capabilities: { sandboxInventory: true } } },
} as EnvironmentPresentation;

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [environment],
    isReady: true,
    networkStatus: "online",
    presentationById: new Map(),
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => server.allowed,
  useEnvironmentScopeDenied: () => !server.allowed,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: () => null,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: (() => "locale") as never,
}));
vi.mock(import("../../state/sandboxes"), () => ({
  sandboxEnvironment: {
    inventory: Atom.family(({ environmentId }: { environmentId: EnvironmentId }) =>
      Atom.make(
        Effect.suspend(() => {
          server.reads += 1;
          return server.failure
            ? Effect.fail(new ServerSandboxInventoryError({ cause: undefined }))
            : Effect.succeed(server.inventory!);
        }),
      ).pipe(Atom.withLabel(`test-sandbox-inventory:${environmentId}`)),
    ),
  } as never,
}));

function setup() {
  server.failure = false;
  server.reads = 0;
  server.allowed = true;
  server.inventory = {
    configured: true,
    configurationStatus: "ready",
    projects: [
      {
        projectRoot: "/projects/example",
        repository: "example",
        poolRoot: "/workspaces/pool",
        slotCount: 4,
        execution: "darwin_vm",
        profile: "worker",
        providerInstanceId: null,
      },
    ],
    workspaces: [
      {
        threadId: ThreadId.make("sandbox-thread"),
        projectRoot: "/projects/example",
        repository: "example",
        branch: "feature/test",
        path: "/workspaces/pool/slots/1",
        execution: "darwin_vm",
        guestState: "ready",
        leaseId: "lease-test",
        deadlineMs: 1922788800000,
        expired: false,
      },
    ],
  };
}

describe("SandboxesSettings", () => {
  it("refreshes a reservation without hiding its cleanup state after the deadline", async () => {
    setup();
    await using screen = await render(<SandboxesSettings />);
    await expect.element(screen.getByText("Ready (recorded)", { exact: true })).toBeVisible();
    const link = screen.getByRole("link", { name: "Open thread" });
    await expect.element(link).toHaveAttribute("href", "/sandbox-host/sandbox-thread");
    await expect.element(screen.getByText("/workspaces/pool/slots/1")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Details", exact: true }));
    await expect.element(screen.getByText("/workspaces/pool/slots/1")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Workspace pools managed by/ }));
    await expect.element(screen.getByText("Sandbox connection profile")).toBeVisible();
    server.inventory = {
      ...server.inventory!,
      workspaces: [
        {
          ...server.inventory!.workspaces[0]!,
          guestState: "stopping",
          expired: true,
          deadlineMs: 1796400000000,
        },
      ],
    };
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await expect.element(screen.getByText("Stopping", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Lease expired", { exact: true })).toBeVisible();
    expect(server.reads).toBe(2);
  });

  it("hides an old reservation after a failed refresh and allows a retry", async () => {
    setup();
    await using screen = await render(<SandboxesSettings />);
    await expect.element(screen.getByRole("link", { name: "Open thread" })).toBeVisible();
    server.failure = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await expect.element(screen.getByText("Could not load sandbox inventory")).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Open thread" })).not.toBeInTheDocument();
    server.failure = false;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await expect.element(screen.getByRole("link", { name: "Open thread" })).toBeVisible();
  });

  it("does not load reservations without thread read access", async () => {
    setup();
    server.allowed = false;
    await using screen = await render(<SandboxesSettings />);
    await expect.element(screen.getByText("Permission required")).toBeVisible();
    expect(server.reads).toBe(0);
  });

  it("links an environment summary to its own host section", async () => {
    setup();
    server.inventory = {
      ...server.inventory!,
      projects: [
        ...server.inventory!.projects,
        {
          ...server.inventory!.projects[0]!,
          projectRoot: "/projects/second",
          repository: "second",
        },
      ],
    };
    await using screen = await render(<EnvironmentSandboxSummary environment={environment} />);
    await expect.element(screen.getByText("· 1 pool")).toBeVisible();
    const link = screen.getByRole("link", { name: "1 thread sandbox" });
    await userEvent.click(link);
    expect(screen.router?.state.location.pathname).toBe("/settings/sandboxes");
    expect(screen.router?.state.location.hash).toBe("sandbox-environment-sandbox-host");
  });
});

describe("SandboxesDemo", () => {
  it("switches sample states and refreshes without requesting server inventory", async () => {
    setup();
    await using screen = await render(<SandboxesDemo initialScenario="ready" />);
    await expect
      .element(screen.getByText("Sample data. This preview does not start a sandbox."))
      .toBeVisible();
    await expect.element(screen.getByText("Ready", { exact: true }).last()).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Open thread" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }).first());
    await expect.element(screen.getByText("Sample refreshes: 1")).toBeVisible();
    await userEvent.click(screen.getByRole("combobox", { name: "Sample state" }));
    await userEvent.click(page.getByRole("option", { name: "Creating", exact: true }));
    await expect.element(screen.getByText("Creating", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText("Sample refreshes: 0")).toBeVisible();
    await userEvent.click(screen.getByRole("combobox", { name: "Sample state" }));
    await userEvent.click(page.getByRole("option", { name: "Permission required", exact: true }));
    await expect
      .element(
        screen
          .getByText("Pair this connection with permission to view threads to see its sandboxes.")
          .first(),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    expect(server.reads).toBe(0);
  });
});
