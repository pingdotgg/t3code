import { deadlineStore } from "@t3tools/client-runtime/clock";
import { createMemoryHistory } from "@tanstack/react-router";
import { AuthOrchestrationOperateScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { coordinationProjectThreadId } from "@t3tools/contracts/orchestrationV2";
import {
  type CoordinationProjectUpdate,
  DEFAULT_CLIENT_SETTINGS,
} from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests, updateClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

async function renderProjectSidebar(stack: AsyncDisposableStack) {
  await page.viewport(1400, 900);
  const effort = (id: string, title: string) => ({
    id,
    title,
    coordinatorThreadId: coordinationProjectThreadId(id),
    workspaceProjectIds: [PROJECT_ID],
  });
  const first = effort("first", "First project");
  const second = effort("second", "Second project");
  const changes: CoordinationProjectUpdate[] = [];
  let canOperate = true;
  const worker = {
    ...threadWithHistory("release task", 1),
    projectCoordinatorThreadId: second.coordinatorThreadId,
  };
  stack.use(
    installFakeEnvironment(
      [
        threadWithHistory("unrelated workspace task", 1),
        threadWithHistory(first.coordinatorThreadId, 0),
        threadWithHistory(second.coordinatorThreadId, 0),
        worker,
      ],
      {
        settings: { coordinationProjects: [first, second] },
        sessionScopes: () =>
          AuthStandardClientScopes.filter(
            (scope) => canOperate || scope !== AuthOrchestrationOperateScope,
          ),
        updateCoordinationProject: (input) => {
          changes.push(input);
          return {
            ...second,
            pinnedAt: input.action === "pin" ? input.occurredAt : null,
            snoozedUntil: input.action === "snooze" ? input.snoozedUntil : null,
          };
        },
      },
    ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await act(() => {
    appAtomRegistry.refresh(
      serverEnvironment.configProjection({ environmentId: ENVIRONMENT_ID, input: {} }),
    );
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
  });
  const sidebar = page.getByRole("navigation", { name: "Threads" });
  const rows = () =>
    [
      ...sidebar
        .element()
        .querySelectorAll('button[data-sidebar-row^="effort:"]:not([aria-expanded])'),
    ].map((row) => row.textContent);
  const actions = sidebar.getByRole("button", { name: "Actions for Second project" });
  await expect.element(actions).toBeVisible();
  await vi.waitFor(() => expect(rows()).toEqual([first.title, second.title]));
  const secondButton = sidebar.getByRole("button", { name: second.title, exact: true });
  const unpin = sidebar.getByRole("button", { name: "Unpin project", exact: true });
  const pinProject = async () => {
    await userEvent.click(actions);
    await userEvent.click(page.getByRole("menuitem", { name: "Pin project", exact: true }));
  };
  const snooze = async () => {
    await userEvent.click(actions);
    await userEvent.hover(page.getByRole("menuitem", { name: "Snooze project" }));
    const custom = page.getByRole("menuitem", { name: "Custom…" });
    await expect.element(custom).toBeVisible();
    const submenu = custom.element().closest('[role="menu"]')!;
    await userEvent.click(submenu.querySelector<HTMLElement>('[role="menuitem"]')!);
  };
  const revokeOperate = () => {
    canOperate = false;
    return act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
  };
  const sleeping = sidebar.getByRole("button", { name: /Snoozed projects/ });
  return {
    rows,
    first,
    second,
    changes,
    router,
    sidebar,
    secondButton,
    unpin,
    pinProject,
    snooze,
    revokeOperate,
    actions,
    worker,
    sleeping,
  };
}

it("pins a project and unpins it without navigating or expanding its row", async () => {
  await using stack = new AsyncDisposableStack();
  const { rows, first, second, changes, router, sidebar, secondButton, unpin, pinProject } =
    await renderProjectSidebar(stack);
  await pinProject();
  await vi.waitFor(() => expect(rows()).toEqual([second.title, first.title]));
  await expect.element(unpin).toBeVisible();
  const pin = unpin.element().querySelector(".lucide-pin")!;
  const pinOff = unpin.element().querySelector(".lucide-pin-off")!;
  await userEvent.hover(secondButton);
  expect(getComputedStyle(pin).display).not.toBe("none");
  expect(getComputedStyle(pinOff).display).toBe("none");
  await userEvent.hover(unpin);
  expect(getComputedStyle(pin).display).toBe("none");
  expect(getComputedStyle(pinOff).display).not.toBe("none");
  await expect.element(page.getByText("Unpin project", { exact: true })).toBeVisible();
  await userEvent.hover(secondButton);
  (secondButton.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(unpin).toHaveFocus();
  expect(getComputedStyle(pinOff).display).not.toBe("none");
  await userEvent.click(sidebar.getByRole("button", { name: "Collapse Second project" }));
  const path = router.state.location.pathname;
  await userEvent.click(unpin);
  await vi.waitFor(() => expect(rows()).toEqual([first.title, second.title]));
  expect(router.state.location.pathname).toBe(path);
  const expand = sidebar.getByRole("button", { name: "Expand Second project" });
  await expect.element(expand).toBeVisible();
  await userEvent.click(expand);
  const secondTree = secondButton.element().closest("li")!;
  expect(secondTree.querySelector(":scope > ul > li:first-child button")?.textContent).toBe(
    "Coordinator",
  );
  expect(changes.map(({ id, action }) => [id, action])).toEqual([
    [second.id, "pin"],
    [second.id, "unpin"],
  ]);
});

it("snoozes and wakes the project with all its task threads", async () => {
  await using stack = new AsyncDisposableStack();
  const { rows, first, second, sidebar, secondButton, actions, worker, sleeping, snooze, changes } =
    await renderProjectSidebar(stack);
  await snooze();
  await expect.element(secondButton).not.toBeInTheDocument();
  expect(sidebar.element().textContent).not.toContain(worker.title);
  await userEvent.click(sleeping);
  await expect.element(secondButton).toBeVisible();
  await userEvent.click(actions);
  await userEvent.click(page.getByRole("menuitem", { name: "Unsnooze project" }));
  await expect.element(sleeping).not.toBeInTheDocument();
  await vi.waitFor(() => expect(rows()).toEqual([first.title, second.title]));
  expect(changes.map(({ id, action }) => [id, action])).toEqual([
    [second.id, "snooze"],
    [second.id, "unsnooze"],
  ]);
});

it("restores a project when its snooze expires", async () => {
  await using stack = new AsyncDisposableStack();
  const { secondButton, sleeping, snooze, changes } = await renderProjectSidebar(stack);
  await snooze();
  await expect.element(sleeping).toBeVisible();
  const last = changes.at(-1);
  if (last?.action !== "snooze") throw new Error("Missing project snooze operation");
  const wakeAt = Date.parse(last.snoozedUntil);
  using _clock = vi.spyOn(Date, "now").mockReturnValue(wakeAt);
  await act(() => deadlineStore(wakeAt).refresh());
  await expect.element(sleeping).not.toBeInTheDocument();
  await expect.element(secondButton).toBeVisible();
});

it("shows a read-only pin after the environment revokes project actions", async () => {
  await using stack = new AsyncDisposableStack();
  const { sidebar, secondButton, actions, unpin, pinProject, revokeOperate } =
    await renderProjectSidebar(stack);
  await pinProject();
  await expect.element(unpin).toBeVisible();
  await updateClientSettings({ boringSidebarEnabled: true });
  await expect.element(sidebar.getByTestId("sidebar-project-folder").first()).toBeVisible();
  await userEvent.hover(unpin);
  expect(getComputedStyle(unpin.element().querySelector(".lucide-pin-off")!).display).not.toBe(
    "none",
  );
  await revokeOperate();
  await expect.element(actions).not.toBeInTheDocument();
  await expect.element(unpin).not.toBeInTheDocument();
  await expect.element(sidebar.getByRole("img", { name: "Pinned", exact: true })).toBeVisible();
  await expect.element(secondButton).toBeVisible();
});
