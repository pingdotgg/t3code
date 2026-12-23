import { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type BrokerSandboxList,
  type BrokerSandboxResource,
} from "@t3tools/contracts/brokerSandbox";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import type { EnvironmentPresentation } from "../../state/environments";
import { BrokerSandboxesSettings } from "./BrokerSandboxesSettings";

const server = vi.hoisted(() => ({
  inventory: null as BrokerSandboxList | null,
  generation: 0,
  failList: false,
  canOperate: true,
  canExec: true,
  create: vi.fn(),
  remove: vi.fn(),
  exec: vi.fn(),
  startConversation: vi.fn(),
  listConversations: vi.fn(),
  now: "2026-12-05T01:07",
  clockListeners: new Set<() => void>(),
}));
const environment = {
  environmentId: EnvironmentId.make("broker-controller"),
  label: "Controller",
  connection: { phase: "connected" },
  serverConfig: { environment: { capabilities: { brokerSandboxes: true } } },
} as EnvironmentPresentation;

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
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: (() => "locale") as never,
}));
vi.mock(import("../../state/sandboxes"), () => {
  const resources = Atom.family((_key: string) =>
    Atom.make(
      Effect.suspend(() =>
        server.failList
          ? Effect.fail({ _tag: "InventoryTestError", message: "Broker unavailable" } as const)
          : Effect.succeed(server.inventory!),
      ),
    ),
  );
  const conversations = Atom.family((key: string) =>
    Atom.make(Effect.sync(() => server.listConversations(JSON.parse(key)[1]))),
  );
  return {
    sandboxEnvironment: {
      conversations: (args: unknown) => conversations(JSON.stringify([server.generation, args])),
      resources: ({ environmentId }: { environmentId: string }) =>
        resources(`${environmentId}:${server.generation}`),
      create: { label: "create", permissionAtom: () => Atom.make(server.canOperate) },
      remove: { label: "remove", permissionAtom: () => Atom.make(server.canOperate) },
      exec: { label: "exec", permissionAtom: () => Atom.make(server.canExec) },
      startConversation: {
        label: "startConversation",
        permissionAtom: () => Atom.make(server.canOperate && server.canExec),
      },
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: "create" | "remove" | "exec" | "startConversation" }) =>
    server[command.label]) as never,
}));

function setup(resources: ReadonlyArray<BrokerSandboxResource> = []) {
  server.generation += 1;
  server.failList = false;
  server.now = "2026-12-05T01:07";
  server.canOperate = true;
  server.canExec = true;
  server.inventory = { configured: true, resources };
  server.create.mockReset();
  server.remove.mockReset();
  server.exec.mockReset();
  server.startConversation.mockReset();
  server.listConversations.mockReset();
  server.listConversations.mockReturnValue({ conversations: [], nextCursor: null });
  server.startConversation.mockResolvedValue(
    AsyncResult.success({
      threadId: ThreadId.make("sandbox-conversation"),
      projectId: ProjectId.make("sandbox-control"),
    }),
  );
  server.create.mockImplementation(async ({ input }) => {
    const resource = { ...running, name: input.name };
    server.inventory = { configured: true, resources: [resource] };
    return AsyncResult.success(resource);
  });
  server.exec.mockResolvedValue(
    AsyncResult.success({ stdout: "hello\n", stderr: "", exitCode: 0, truncated: false }),
  );
  server.remove.mockImplementation(async () => {
    const resource = { ...running, state: "stopped" as const };
    server.inventory = { configured: true, resources: [resource] };
    return AsyncResult.success(resource);
  });
}
const running = {
  id: "owned-resource",
  name: "review-sandbox",
  provider: "e2b",
  conversationCount: 0,
  leaseId: "broker-lease",
  state: "running",
  deadlineMs: 1922788800000,
  createdAtMs: 1796400000000,
  observedAtMs: 1796400001000,
} as BrokerSandboxResource;

describe("Broker sandbox controls", () => {
  it("lists multiple conversations while allowing another deliberate creation", async () => {
    setup([{ ...running, conversationCount: 2 } as BrokerSandboxResource]);
    server.inventory = { ...server.inventory!, conversationConfigured: true };
    server.listConversations.mockReturnValue({
      conversations: [
        {
          threadId: ThreadId.make("first-conversation"),
          title: "Review changes",
          active: true,
          createdAtMs: 1796400000000,
        },
        {
          threadId: ThreadId.make("second-conversation"),
          title: "Write documentation",
          active: false,
          createdAtMs: 1796400001000,
        },
      ],
      nextCursor: null,
    });
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await expect
      .element(screen.getByRole("button", { name: "New conversation", exact: true }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Conversations (2)", exact: true }));
    const history = page.getByRole("dialog", { name: "Conversations in review-sandbox" });
    await expect
      .element(history.getByRole("link", { name: "Review changes" }))
      .toHaveAttribute("href", "/broker-controller/first-conversation");
    await expect
      .element(history.getByRole("link", { name: "Write documentation" }))
      .toHaveAttribute("href", "/broker-controller/second-conversation");
    await expect.element(history.getByText("Active", { exact: true })).toBeVisible();
    await expect.element(history.getByText("Idle", { exact: true })).toBeVisible();
    expect(history.element().querySelectorAll("time")).toHaveLength(2);
    expect(history.element().querySelector("time")?.dateTime).toBe("2026-12-04T16:00:00.000Z");
    await expect
      .element(history.getByText("Conversations share this sandbox’s files and lifetime."))
      .toBeVisible();
    await userEvent.click(history.getByRole("button", { name: "Close", exact: true }).last());
    await userEvent.click(screen.getByRole("button", { name: "New conversation", exact: true }));
    await vi.waitFor(() => expect(server.startConversation).toHaveBeenCalledTimes(1));
    const firstRequest = server.startConversation.mock.calls[0]?.[0];
    await act(() => screen.router!.navigate({ to: "/settings/sandboxes" }));
    await userEvent.click(screen.getByRole("button", { name: "New conversation", exact: true }));
    await vi.waitFor(() => expect(server.startConversation).toHaveBeenCalledTimes(2));
    expect(server.startConversation.mock.calls[1]?.[0].input.requestId).not.toBe(
      firstRequest.input.requestId,
    );
    expect(server.startConversation.mock.calls[1]?.[0].input.id).toBe(running.id);
  });

  it("pages conversation history without accumulating earlier results", async () => {
    setup([{ ...running, conversationCount: 3 }]);
    server.listConversations.mockImplementation(({ input }) =>
      input.cursor === undefined
        ? {
            conversations: [
              {
                threadId: ThreadId.make("newest"),
                title: "Newest conversation",
                active: true,
                createdAtMs: 1796407200000,
              },
              {
                threadId: ThreadId.make("middle"),
                title: "Middle conversation",
                active: false,
                createdAtMs: 1796403600000,
              },
            ],
            nextCursor: ThreadId.make("middle"),
          }
        : {
            conversations: [
              {
                threadId: ThreadId.make("oldest"),
                title: "Oldest conversation",
                active: false,
                createdAtMs: 1796400000000,
              },
            ],
            nextCursor: null,
          },
    );
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await userEvent.click(screen.getByRole("button", { name: "Conversations (3)" }));
    const history = page.getByRole("dialog", { name: "Conversations in review-sandbox" });
    await expect.element(history.getByRole("link", { name: "Newest conversation" })).toBeVisible();
    await expect
      .element(history.getByRole("button", { name: "Previous", exact: true }))
      .toBeDisabled();
    await userEvent.click(history.getByRole("button", { name: "Next", exact: true }));
    await expect.element(history.getByRole("link", { name: "Oldest conversation" })).toBeVisible();
    await expect
      .element(history.getByRole("link", { name: "Newest conversation" }))
      .not.toBeInTheDocument();
    await expect.element(history.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    expect(server.listConversations).toHaveBeenCalledWith({
      environmentId: environment.environmentId,
      input: { id: running.id, cursor: "middle", limit: 20 },
    });
    await userEvent.click(history.getByRole("button", { name: "Previous", exact: true }));
    await expect.element(history.getByRole("link", { name: "Newest conversation" })).toBeVisible();
    await expect
      .element(history.getByRole("link", { name: "Oldest conversation" }))
      .not.toBeInTheDocument();
  });

  it("retries a conversation start with the same request and opens its normal thread route", async () => {
    setup([running]);
    server.inventory = { ...server.inventory!, conversationConfigured: true };
    server.startConversation.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Bridge unavailable"))),
    );
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    const start = screen.getByRole("button", { name: "New conversation", exact: true });
    await userEvent.click(start);
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Bridge unavailable");
    await userEvent.click(start);
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(
        "/broker-controller/sandbox-conversation",
      ),
    );
    expect(server.startConversation).toHaveBeenCalledTimes(2);
    const request = server.startConversation.mock.calls[0]?.[0];
    expect(request).toEqual({
      environmentId: environment.environmentId,
      input: { id: running.id, requestId: expect.any(String) },
    });
    expect(server.startConversation.mock.calls[1]?.[0]).toEqual(request);
  });

  it.each([
    { canOperate: false, canExec: true, configured: true },
    { canOperate: true, canExec: false, configured: true },
    { canOperate: true, canExec: true, configured: false },
  ])("gates conversation creation on configuration and both grants: %j", async (access) => {
    setup([running]);
    server.canOperate = access.canOperate;
    server.canExec = access.canExec;
    server.inventory = { ...server.inventory!, conversationConfigured: access.configured };
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await expect.element(screen.getByText(running.name, { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "New conversation" }))
      .not.toBeInTheDocument();
    expect(server.startConversation).not.toHaveBeenCalled();
  });

  it.each([
    { state: "running" as const, deadlineMs: Date.parse("2026-12-05T01:00:00Z") },
    { state: "stopped" as const, deadlineMs: running.deadlineMs },
  ])("opens retained conversation history for a read-only $state sandbox", async (status) => {
    setup([{ ...running, ...status, conversationCount: 2 }]);
    server.inventory = { ...server.inventory!, configured: false };
    server.listConversations.mockReturnValue({
      conversations: [
        {
          threadId: ThreadId.make("retained-history"),
          title: "Retained history",
          active: false,
          createdAtMs: 1796400000000,
        },
        {
          threadId: ThreadId.make("another-history"),
          title: "Another history",
          active: false,
          createdAtMs: 1796403600000,
        },
      ],
      nextCursor: null,
    });
    server.canOperate = false;
    server.canExec = false;
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await userEvent.click(screen.getByRole("button", { name: "Conversations (2)" }));
    const history = page.getByRole("dialog", { name: "Conversations in review-sandbox" });
    await expect.element(history.getByRole("link", { name: "Another history" })).toBeVisible();
    const open = history.getByRole("link", { name: "Retained history" });
    await expect.element(open).toHaveAttribute("href", "/broker-controller/retained-history");
    await userEvent.click(open);
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/broker-controller/retained-history"),
    );
    expect(server.startConversation).not.toHaveBeenCalled();
  });

  it.each([
    { state: "running" as const, deadlineMs: Date.parse("2026-12-05T01:00:00Z") },
    { state: "stopped" as const, deadlineMs: running.deadlineMs },
    { state: "running" as const, deadlineMs: running.deadlineMs, observedAtMs: null },
  ])("disables new conversations for an unusable $state sandbox", async (status) => {
    setup([{ ...running, ...status }]);
    server.inventory = { ...server.inventory!, conversationConfigured: true };
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await expect.element(screen.getByRole("button", { name: "New conversation" })).toBeDisabled();
    expect(server.startConversation).not.toHaveBeenCalled();
  });

  it("retains conversation history and shows refusal while a turn is active", async () => {
    setup([{ ...running, conversationCount: 2 }]);
    server.remove.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new Error("Stop the active conversation turn before deleting this sandbox.")),
      ),
    );
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await userEvent.click(screen.getByRole("button", { name: "Delete", exact: true }));
    const deletion = page.getByRole("alertdialog", { name: "Delete sandbox?" });
    await expect
      .element(
        deletion.getByText(
          "Conversation history is kept. Stop all active turns before deleting the shared sandbox and its files.",
          { exact: false },
        ),
      )
      .toBeVisible();
    await expect
      .element(deletion.getByText("Attached conversations: 2.", { exact: false }))
      .toBeVisible();
    await userEvent.click(deletion.getByRole("button", { name: "Delete sandbox", exact: true }));
    await expect
      .element(deletion.getByRole("alert"))
      .toHaveTextContent("Stop the active conversation turn before deleting this sandbox.");
    await expect.element(deletion).toBeVisible();
    await userEvent.click(deletion.getByRole("button", { name: "Cancel" }));
    await expect
      .element(screen.getByRole("button", { name: "Conversations (2)" }))
      .toBeInTheDocument();
  });

  it("creates a resource, runs a bounded command and waits for deletion confirmation", async () => {
    setup();
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await expect.element(screen.getByText("No E2B sandboxes yet")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Create sandbox" }));
    const create = page.getByRole("dialog", { name: "Create E2B sandbox" });
    await userEvent.fill(
      create.getByRole("textbox", { name: "Name", exact: true }),
      "review-sandbox",
    );
    await userEvent.click(create.getByRole("button", { name: "Create sandbox" }));
    await expect.element(create).not.toBeInTheDocument();
    expect(server.create).toHaveBeenCalledWith({
      environmentId: environment.environmentId,
      input: { requestId: expect.any(String), name: "review-sandbox", timeoutMs: 900_000 },
    });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await expect.element(screen.getByText("review-sandbox", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Run command" }));
    const command = page.getByRole("dialog", { name: "Run command in review-sandbox" });
    await userEvent.fill(
      command.getByRole("textbox", { name: "Command", exact: true }),
      "printf hello",
    );
    await userEvent.click(command.getByRole("button", { name: "Run command" }));
    await expect.element(command.getByText("hello", { exact: true })).toBeVisible();
    expect(server.exec).toHaveBeenCalledWith({
      environmentId: environment.environmentId,
      input: { id: running.id, command: "printf hello" },
    });
    await userEvent.click(command.getByRole("button", { name: "Close", exact: true }).last());
    await userEvent.click(screen.getByRole("button", { name: "Delete", exact: true }));
    const deletion = page.getByRole("alertdialog", { name: "Delete sandbox?" });
    expect(server.remove).not.toHaveBeenCalled();
    await userEvent.click(deletion.getByRole("button", { name: "Cancel" }));
    expect(server.remove).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete", exact: true }));
    await userEvent.click(deletion.getByRole("button", { name: "Delete sandbox", exact: true }));
    await expect.element(deletion).not.toBeInTheDocument();
    expect(server.remove).toHaveBeenCalledWith({
      environmentId: environment.environmentId,
      input: { id: running.id },
    });
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await expect.element(screen.getByText("Stopped", { exact: true })).toBeVisible();
  });

  it.each([
    { canOperate: false, canExec: false },
    { canOperate: false, canExec: true },
    { canOperate: true, canExec: false },
  ])("honors resource and terminal grants separately: %j", async ({ canOperate, canExec }) => {
    setup([running]);
    server.canOperate = canOperate;
    server.canExec = canExec;
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await expect.element(screen.getByText("review-sandbox", { exact: true })).toBeVisible();
    const create = screen.getByRole("button", { name: "Create sandbox" });
    const remove = screen.getByRole("button", { name: "Delete", exact: true });
    const exec = screen.getByRole("button", { name: "Run command" });
    if (canOperate) {
      await expect.element(create).toBeVisible();
      await expect.element(remove).toBeVisible();
    } else {
      await expect.element(create).not.toBeInTheDocument();
      await expect.element(remove).not.toBeInTheDocument();
    }
    if (canExec) await expect.element(exec).toBeVisible();
    else await expect.element(exec).not.toBeInTheDocument();
  });

  it("hides stale running status when refreshing inventory fails", async () => {
    setup([running]);
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await expect.element(screen.getByText("Running", { exact: true })).toBeVisible();
    server.failList = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await expect.element(screen.getByText("Could not load sandboxes")).toBeVisible();
    await expect.element(screen.getByText("Running", { exact: true })).not.toBeInTheDocument();
  });

  it("keeps a near-term UTC lease executable in a non-UTC browser and labels real expiry", async () => {
    await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
    await using _timezone = {
      [Symbol.asyncDispose]: async () => {
        await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "" });
      },
    };
    expect(new Date("2026-12-05T01:07:00Z").getTimezoneOffset()).toBe(300);
    setup([
      {
        ...running,
        deadlineMs: Date.parse("2026-12-05T01:16:35Z"),
        observedAtMs: Date.parse("2026-12-05T01:07:00Z"),
      },
    ]);
    await using screen = await render(<BrokerSandboxesSettings environment={environment} />);
    await expect.element(screen.getByText("review-sandbox", { exact: true })).toBeVisible();
    const run = screen.getByRole("button", { name: "Run command", exact: true });
    expect(run.element()).toBeEnabled();
    await userEvent.click(run);
    const command = page.getByRole("dialog", { name: "Run command in review-sandbox" });
    await userEvent.click(command.getByRole("button", { name: "Run command", exact: true }));
    await expect.element(command.getByText("hello", { exact: true })).toBeVisible();
    expect(server.exec).toHaveBeenCalledWith({
      environmentId: environment.environmentId,
      input: { id: running.id, command: "uname -a" },
    });
    await userEvent.click(command.getByRole("button", { name: "Close", exact: true }).last());
    await act(() => {
      server.now = "2026-12-05T01:17";
      for (const listener of server.clockListeners) listener();
    });
    await expect.element(run).toBeDisabled();
    await expect.element(screen.getByText("Lease deadline passed", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Running", { exact: true })).not.toBeInTheDocument();
  });
});
