import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";

const ENV_ID = EnvironmentId.make("env-local");

const state = vi.hoisted(() => ({
  providers: [] as ServerProvider[],
  primaryEnvironmentId: "env-local" as EnvironmentId | null,
  canManageProviders: true,
  cancelCalls: [] as Array<unknown>,
}));
const mocks = vi.hoisted(() => ({
  primaryEnvironmentIdAtom: { _tag: "primaryEnvironmentIdAtom" },
  primaryServerProvidersAtom: { _tag: "primaryServerProvidersAtom" },
  primaryServerProvidersIgnoringCheckedAtAtom: {
    _tag: "primaryServerProvidersIgnoringCheckedAtAtom",
  },
  cancelProviderUpdateCommand: { _tag: "cancelProviderUpdate" },
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => {
    if (atom === mocks.primaryEnvironmentIdAtom) return state.primaryEnvironmentId;
    return state.providers;
  },
}));
vi.mock("../../state/primaryEnvironment", () => ({
  primaryEnvironmentIdAtom: mocks.primaryEnvironmentIdAtom,
}));
vi.mock("../../state/server", () => ({
  primaryServerProvidersAtom: mocks.primaryServerProvidersAtom,
  primaryServerProvidersIgnoringCheckedAtAtom: mocks.primaryServerProvidersIgnoringCheckedAtAtom,
  serverEnvironment: {
    cancelProviderUpdate: mocks.cancelProviderUpdateCommand,
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => state.canManageProviders,
  readEnvironmentScope: () => state.canManageProviders,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (payload: unknown) => {
    state.cancelCalls.push(payload);
    return { _tag: "Success" as const, waiting: false, value: { cancelled: true, providers: [] } };
  },
}));

const checkedAt = "2026-10-19T03:00:00.000Z";

function provider(
  status: "running" | "succeeded" | "failed",
  extra?: Partial<NonNullable<ServerProvider["updateState"]>>,
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claude"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.303",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    updateState: {
      status,
      startedAt: checkedAt,
      finishedAt: status === "running" ? null : "2026-10-19T04:00:00.000Z",
      message: status === "failed" ? "Update failed." : "Provider updated.",
      output: null,
      ...extra,
    },
  };
}

function setup(providers: ServerProvider[], options?: { readonly canManageProviders?: boolean }) {
  state.providers = providers;
  state.primaryEnvironmentId = ENV_ID;
  state.canManageProviders = options?.canManageProviders ?? true;
  state.cancelCalls = [];
}

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

// Fake timers move past the exit before any real transitionend can fire, like a skipped or
// cancelled transition in the app.
describe("SidebarProviderUpdatePill exit", () => {
  it("replaces a finished update's spinner with success, then dismisses it", async () => {
    setup([provider("running")]);
    await using screen = await render(<SidebarProviderUpdatePill />);
    using _timers = fakeTimers();
    expect(screen.container.querySelector('[role="status"]')).not.toBeNull();

    setup([provider("succeeded")]);
    await screen.rerender(<SidebarProviderUpdatePill />);
    await advance(180);
    expect(screen.container.textContent).toContain("Claude updated: v2.1.303");
    expect(screen.container.querySelector('[role="status"]')).toBeNull();

    await advance(3_000);
    await advance(180);
    expect(screen.container.textContent).toBe("");
  });

  it("shows the drain wait reason and permission-gated Cancel button only while cancellable", async () => {
    setup([
      provider("running", {
        message: "Waiting for a background server to stop.",
        canCancel: true,
        waitReason: "listening_server",
      }),
    ]);
    await using screen = await render(<SidebarProviderUpdatePill />);
    await expect
      .element(screen.getByText("Waiting for a background server to stop."))
      .toBeVisible();
    const cancelButton = screen.getByRole("button", { name: "Cancel" });
    await expect.element(cancelButton).toBeVisible();
    await userEvent.click(cancelButton);
    expect(state.cancelCalls).toEqual([
      {
        environmentId: ENV_ID,
        input: { provider: "claudeAgent", instanceId: "claude" },
      },
    ]);

    // Once the installer starts (canCancel removed), Cancel disappears.
    setup([
      provider("running", {
        message: "Running claude update",
      }),
    ]);
    await screen.rerender(<SidebarProviderUpdatePill />);
    await expect.element(screen.getByRole("button", { name: "Cancel" })).not.toBeInTheDocument();

    // Without providers:manage scope, Cancel stays hidden even while waiting.
    setup(
      [
        provider("running", {
          message: "Waiting for active turns to finish.",
          canCancel: true,
          waitReason: "active_turns",
        }),
      ],
      { canManageProviders: false },
    );
    await screen.rerender(<SidebarProviderUpdatePill />);
    await expect.element(screen.getByText("Waiting for active turns to finish.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });
});
