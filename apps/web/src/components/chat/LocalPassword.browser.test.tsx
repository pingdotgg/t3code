import { RegistryContext } from "@effect/atom-react";
import type { DesktopBridge, DesktopPasswordResult } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { LocalPassword, LoginChoice } from "./LocalPassword";

// Enough of a live card for the main window to mount the login controls. Values are synthetic.
const fixture = vi.hoisted(() => ({
  card: {
    id: "card",
    threadId: "thread",
    runId: "run",
    secretStatus: "pending" as const,
    label: "Staging password",
  },
  connection: {
    generation: 1,
    connection: {
      environmentId: "office-id",
      label: "Office",
      socketUrl: "wss://office.example/ws",
      httpBaseUrl: "https://office.example",
      target: { _tag: "BearerConnectionTarget", environmentId: "office-id" },
    },
    session: {
      authenticated: true,
      auth: { policy: "remote-reachable" },
      sessionId: "session",
      permissions: ["orchestration:operate"],
    },
  },
  shell: {
    environmentId: "office-id",
    id: "thread",
    projectId: "project",
    title: "Staging server",
    runtime: { activeRunId: "run" },
  },
}));

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  const connectionAtom = Atom.make(fixture.connection);
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      localPasswordConnectionAtom: (() => connectionAtom) as never,
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const shellAtom = Atom.make(fixture.shell);
  const threadAtom = Atom.make(
    AsyncResult.success({
      status: "live",
      data: Option.some({
        visibleTurnItems: [
          {
            visibility: "local",
            item: { ...fixture.card, type: "secret_request" },
          },
        ],
      }),
    } as never),
  );
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: (() => shellAtom) as never,
    },
    environmentThreadStateAtom: (() => threadAtom) as never,
  };
});

it("requires a click for each send and discards a result arriving after the card closes", async () => {
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const answers: string[] = [];
  const pending = Promise.withResolvers<DesktopPasswordResult>();
  let available = false;
  let revision = "1";
  let clicks = 0;
  let interrupted = 0;
  const view = (
    <LoginChoice
      destination={
        {
          label: "Office",
          threadTitle: "Staging server",
          host: "office.example",
          route: "HTTPS",
          environmentId: "env",
          projectId: "project",
        } as never
      }
      invoke={async ({ action }) => {
        if (action.type === "status")
          return available
            ? { type: "linked", label: "Staging login " + revision, revision }
            : { type: "unavailable" };
        if (action.type !== "send") throw new Error("unexpected action");
        clicks++;
        if (clicks === 1) revision = "2";
        if (action.revision !== revision) return { type: "cancelled" };
        if (clicks === 2) focus.mockReturnValue(false);
        return clicks <= 3 ? { type: "filled", value: "demo-marker" } : pending.promise;
      }}
      onInterrupted={() => interrupted++}
      onSend={(secret) => answers.push(secret)}
    />
  );
  await using screen = await render(view, { router: false });
  const button = page.getByRole("button", { name: "Send once with Touch ID" });
  await expect
    .element(page.getByRole("button", { name: "Link 1Password on this Mac" }))
    .toBeEnabled();
  available = true;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(button).toBeEnabled();
  expect(screen.container.textContent).toContain("office.example");
  expect(screen.container.textContent).toContain("Staging login");
  expect(clicks).toBe(0);
  await button.click();
  await expect.element(page.getByText("Staging login 2")).toBeVisible();
  expect(clicks).toBe(1);
  expect(answers).toEqual([]);
  await button.click();
  await expect.element(button).toBeEnabled();
  expect(interrupted).toBe(1);
  expect(answers).toEqual([]);
  focus.mockReturnValue(true);
  await button.click();
  expect(answers).toEqual(["demo-marker"]);
  expect(screen.container.textContent).not.toContain("demo-marker");
  await button.click();
  await expect.element(button).toBeDisabled();
  expect(interrupted).toBe(1);
  await screen.rerender(<div />);
  expect(interrupted).toBe(2);
  await act(async () => {
    pending.resolve({ type: "filled", value: "late-marker" });
    await pending.promise;
  });
  expect(interrupted).toBe(2);
  expect(answers).toEqual(["demo-marker"]);
});

import { MacRequestCheck } from "./SecretRequestCard";
import { StrictMode } from "react";

it("starts once for a live card, then stops the same check on settlement", async () => {
  const calls: Array<{ request: string; pending: boolean }> = [];
  const started = Promise.withResolvers<void>();
  const notify = async (input: { request: string; pending: boolean }) => {
    calls.push(input);
    if (input.pending) started.resolve();
  };
  const check = (
    <StrictMode>
      <MacRequestCheck request="card" notify={notify} />
    </StrictMode>
  );
  await using screen = await render(check, { router: false });
  await started.promise;
  expect(calls).toHaveLength(1);
  await screen.rerender(check);
  await screen.rerender(<div />);
  expect(calls).toEqual([
    { request: "card", pending: true },
    { request: "card", pending: false },
  ]);
});

it("shows instructions in a pop-out and only invokes 1Password in the main window", async () => {
  const invoke = vi.fn<NonNullable<DesktopBridge["localPassword"]>>().mockResolvedValue({
    type: "unavailable",
  });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const view = (owner: Window | null) => (
    <RegistryContext.Provider value={registry}>
      <OwnerWindowContext value={owner}>
        <LocalPassword
          environmentId={"office-id" as never}
          item={fixture.card as never}
          invoke={invoke}
          onInterrupted={() => {}}
          onSend={() => {}}
        />
      </OwnerWindowContext>
    </RegistryContext.Provider>
  );
  const popout = { name: "thread-popout" } as Window;
  await using screen = await render(view(popout), { router: false });
  expect(screen.container.textContent).toContain(
    "Return to the main window to use 1Password for this request.",
  );
  expect(screen.container.querySelector("button, input")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(invoke).not.toHaveBeenCalled();

  await screen.rerender(view(null));
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: { type: "status" } }),
  );
  expect(screen.container.textContent).toContain("Link 1Password on this Mac");
});
