import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { DiscoveredProvisionedEnvironment } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { act, render } from "../../../test/render";
import { ProvisionedEnvironmentConnections } from "./ProvisionedEnvironmentConnections";

const state = vi.hoisted(() => ({
  rows: [] as ReadonlyArray<DiscoveredProvisionedEnvironment>,
  title: null as string | null,
  refresh: vi.fn(),
  resume: vi.fn(),
  dispose: vi.fn(),
  keep: vi.fn(),
  restore: vi.fn(),
  confirm: vi.fn(),
  forget: vi.fn(),
  removeSaved: vi.fn(),
  saved: new Map<string, unknown>(),
  forgotten: new Set<string>(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ environmentControl: true, entries: state.saved }),
}));
vi.mock("../../cloud/forgottenProvisions", () => ({
  forgottenProvisions: {
    ids: () => state.forgotten,
    forget: (requestId: string) => (state.forgotten = new Set(state.forgotten).add(requestId)),
  },
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { remove: "removeSaved", catalogValueAtom: "catalog" },
}));
vi.mock("../../cloud/provisionedSandboxLeases", () => ({
  forgetProvisionedSandbox: (...args: unknown[]) => state.forget(...args),
}));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-03-01T12:00" }));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => (state.title ? { title: state.title } : null),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: state.rows,
    error: null,
    isPending: false,
    refresh: state.refresh,
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => "config",
    provisionedEnvironments: () => "discovery",
    resumeProvisionedEnvironment: "resume",
    disposeProvisionedEnvironment: "dispose",
    keepProvisionedEnvironment: "keep",
    restoreProvisionedEnvironment: "restore",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "resume"
      ? state.resume
      : command === "keep"
        ? state.keep
        : command === "restore"
          ? state.restore
          : command === "removeSaved"
            ? state.removeSaved
            : state.dispose,
}));
vi.mock("../ui/button", () => ({
  Button: (props: ComponentProps<"button">) => <button {...props} />,
}));

const decodeMachine = Schema.decodeSync(DiscoveredProvisionedEnvironment);
const machine = (lifecycle: DiscoveredProvisionedEnvironment["lifecycle"]) =>
  decodeMachine({
    requestId: "11111111-1111-4111-a111-111111111111",
    leaseId: "11111111-1111-4111-a111-111111111112",
    sandboxId: "sandbox-1",
    lifecycle,
    environmentId: "box",
    provider: "e2b",
    label: "proof/repo",
    repository: "proof/repo",
    projectDir: "/private/project",
    threadId: "existing-thread",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2100-01-01T00:00:00.000Z",
  });
function setup() {
  vi.clearAllMocks();
  state.rows = [machine("active")];
  state.title = null;
  state.saved = new Map();
  state.forgotten = new Set();
  state.removeSaved.mockResolvedValue(AsyncResult.success(undefined));
  state.resume.mockResolvedValue(AsyncResult.success({ kind: "resumed" }));
  state.dispose.mockResolvedValue(AsyncResult.success({ kind: "disposed" }));
  state.keep.mockResolvedValue(AsyncResult.success({ kind: "updated" }));
  state.restore.mockResolvedValue(AsyncResult.success({ kind: "restored" }));
}
const mount = () =>
  render(
    <ProvisionedEnvironmentConnections
      managerId={"host" as never}
      managerLabel="andrew.megpt.app"
    />,
  );
const buttons = (view: HTMLElement) =>
  [...view.querySelectorAll("button")].map((button) => button.textContent);
const click = async (view: HTMLElement, label: string) => {
  const button = [...view.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  expect(button, `no button labelled ${label}`).toBeDefined();
  await act(async () => button?.click());
};
const paragraphs = (view: HTMLElement) =>
  [...view.querySelectorAll("p")].map((paragraph) => paragraph.textContent);

it("opens a machine through its chat when that chat is on this device, never by joining", async () => {
  setup();
  state.title = "Fix the login flow";
  await using screen = await mount();
  const view = screen.container;
  expect(paragraphs(view)).toContain("Fix the login flow");
  expect(buttons(view)).toEqual(["Refresh", "Open chat", "Delete"]);
  await click(view, "Open chat");
  await expect.poll(() => screen.router?.state.location.pathname).toBe("/box/existing-thread");
});

it("offers no way in to a machine whose chat is on another device", async () => {
  setup();
  await using screen = await mount();
  const view = screen.container;
  expect(paragraphs(view)).toContain("proof/repo");
  expect(buttons(view)).toEqual(["Refresh", "Delete"]);
});

it("resumes a paused machine through its host", async () => {
  setup();
  state.rows = [machine("paused")];
  await using screen = await mount();
  const view = screen.container;
  await click(view, "Resume");
  expect(state.resume).toHaveBeenCalledWith({
    environmentId: "host",
    input: { environmentId: "box" },
  });
  expect(state.refresh).toHaveBeenCalledTimes(2);
});

it("deletes a machine through its host once confirmed, and forgets its lease", async () => {
  setup();
  state.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await using screen = await mount();
  const view = screen.container;
  await click(view, "Delete");
  expect(state.dispose).not.toHaveBeenCalled();
  await click(view, "Delete");
  expect(state.dispose).toHaveBeenCalledWith({
    environmentId: "host",
    input: { requestId: "11111111-1111-4111-a111-111111111111" },
  });
  expect(state.forget).toHaveBeenCalledWith({ environmentId: "box", threadId: "existing-thread" });
});

it("keeps a refused delete visible", async () => {
  setup();
  state.confirm.mockResolvedValue(true);
  state.dispose.mockResolvedValue(AsyncResult.success({ kind: "refused", message: "busy" }));
  await using screen = await mount();
  const view = screen.container;
  await click(view, "Delete");
  expect(paragraphs(view)).toContain("The host could not delete this machine.");
  expect(state.forget).not.toHaveBeenCalled();
});

it("shows when a paused machine will be removed and keeps it on request", async () => {
  setup();
  state.rows = [
    {
      ...machine("paused"),
      cleanup: { kind: "scheduled", at: "2026-03-07T12:00:00.000Z", reason: "idle" },
    },
  ];
  await using screen = await mount();
  const view = screen.container;
  expect(paragraphs(view)).toContain("proof/repo · E2B · Paused · Removed in 6 days");
  await click(view, "Keep");
  expect(state.keep).toHaveBeenCalledWith({
    environmentId: "host",
    input: { requestId: "11111111-1111-4111-a111-111111111111", keep: true },
  });
});

it("allows cleanup again of a machine the user kept", async () => {
  setup();
  state.rows = [{ ...machine("paused"), cleanup: { kind: "kept", reason: "user" } }];
  await using screen = await mount();
  const view = screen.container;
  expect(paragraphs(view)).toContain("proof/repo · E2B · Paused · Kept");
  await click(view, "Allow cleanup");
  expect(state.keep).toHaveBeenCalledWith({
    environmentId: "host",
    input: { requestId: "11111111-1111-4111-a111-111111111111", keep: false },
  });
});

it("keeps the lease of a deleted machine its host can still restore", async () => {
  setup();
  state.confirm.mockResolvedValue(true);
  state.dispose.mockResolvedValue(
    AsyncResult.success({ kind: "disposed", restorableUntil: "2026-03-31T12:00:00.000Z" }),
  );
  await using screen = await mount();
  const view = screen.container;
  await click(view, "Delete");
  expect(state.forget).not.toHaveBeenCalled();
  expect(paragraphs(view)).not.toContain("The host could not delete this machine.");
});

it("shows until when a deleted machine can be restored, and restores it through its host", async () => {
  setup();
  state.rows = [{ ...machine("disposed"), restorableUntil: "2026-03-31T12:00:00.000Z" }];
  await using screen = await mount();
  const view = screen.container;
  expect(paragraphs(view)).toContain("proof/repo · E2B · Deleted · Restorable until Mar 31");
  expect(buttons(view)).toEqual(["Refresh", "Restore", "Remove"]);
  await click(view, "Restore");
  expect(state.restore).toHaveBeenCalledWith({
    environmentId: "host",
    input: { leaseId: "11111111-1111-4111-a111-111111111112" },
  });
  expect(state.refresh).toHaveBeenCalledTimes(2);
});

it("removes a deleted machine from this device once confirmed, and keeps it gone", async () => {
  setup();
  state.rows = [machine("disposed")];
  state.saved = new Map([["box", {}]]);
  state.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await using screen = await mount();
  const view = screen.container;
  expect(buttons(view)).toEqual(["Refresh", "Remove"]);
  await click(view, "Remove");
  expect(state.removeSaved).not.toHaveBeenCalled();
  await click(view, "Remove");
  expect(state.removeSaved).toHaveBeenCalledWith("box");
  expect(state.forget).toHaveBeenCalledWith({ environmentId: "box", threadId: "existing-thread" });
  expect(state.forgotten.has("11111111-1111-4111-a111-111111111111")).toBe(true);
  expect(buttons(view)).toEqual([]);
  expect(state.dispose).not.toHaveBeenCalled();
});

it("lists a removed machine again once it is restored and running", async () => {
  setup();
  state.forgotten = new Set(["11111111-1111-4111-a111-111111111111"]);
  await using screen = await mount();
  expect(buttons(screen.container)).toEqual(["Refresh", "Delete"]);
});
