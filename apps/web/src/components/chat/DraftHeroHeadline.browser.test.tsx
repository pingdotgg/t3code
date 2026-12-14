import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ProjectId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("starting without a project moves focus to the newly mounted No project trigger", async () => {
  const scratchProjectId = ProjectId.make("project-scratch");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: scratchProjectId, title: "scratch" }],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchProjectId }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${emptyDraft}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const startScratchButton = page.getByRole("button", { name: "or start without a project" });
  await expect.element(startScratchButton).toBeVisible();
  startScratchButton.element().focus();
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }))
    .toBeVisible();
  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toBe("No project");
    expect(document.activeElement).toBe(trigger);
  });
  await expect.element(page.getByRole("combobox", { name: "No project" })).toHaveFocus();
});

it("lays a right-to-left project name out right to left in the project tooltip", async () => {
  const rtlProjectId = ProjectId.make("project-rtl");
  const projectTitle = "مشروع لوحة التحكم الرئيسية (النسخة 2)";
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: rtlProjectId, title: projectTitle }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-rtl-project-tooltip");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, rtlProjectId), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const trigger = page.getByRole("combobox", { name: projectTitle });
  await expect.element(trigger).toBeVisible();
  await trigger.hover();

  const tooltip = page.getByText(projectTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(tooltip.element().closest("[data-slot='tooltip-popup']")).not.toBeNull();
  });
  expect(tooltip.element().closest("[dir]")?.getAttribute("dir")).toBe("rtl");
});

it("pressing Tab in the project search selects the highlighted project and focuses the prompt box", async () => {
  const betaProjectId = ProjectId.make("project-beta");
  const gammaProjectId = ProjectId.make("project-gamma");
  using _environment = installFakeEnvironment([], {
    extraProjects: [
      { id: betaProjectId, title: "Beta App" },
      { id: gammaProjectId, title: "Gamma App" },
    ],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-tab-project-select");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const searchInput = page.getByPlaceholder("Search projects...");
  const composerEditor = page.getByTestId("composer-editor");

  // 1. Empty draft: search for another project and press Tab.
  await page.getByRole("combobox", { name: "render" }).click();
  await expect.element(searchInput).toBeVisible();
  await userEvent.type(searchInput, "Beta");
  await expect.element(page.getByRole("option", { name: "Beta App" })).toBeVisible();
  await userEvent.tab();

  await expect.element(searchInput).not.toBeInTheDocument();
  await expect.element(page.getByRole("combobox", { name: "Beta App" })).toBeVisible();
  await expect.element(composerEditor).toHaveFocus();
  await userEvent.keyboard("hello beta");
  await expect.element(page.getByText("hello beta")).toBeVisible();

  // 2. Non-empty draft: reopen (search must be blank), filter to another project, and press Tab.
  await page.getByRole("combobox", { name: "Beta App" }).click();
  await expect.element(searchInput).toHaveValue("");
  await userEvent.type(searchInput, "Gamma");
  await expect.element(page.getByRole("option", { name: "Gamma App" })).toBeVisible();
  await userEvent.tab();

  await expect.element(searchInput).not.toBeInTheDocument();
  await expect.element(page.getByRole("combobox", { name: "Gamma App" })).toBeVisible();
  await expect.element(composerEditor).toHaveFocus();
  await userEvent.keyboard(" more");
  await expect.element(page.getByText("hello beta more")).toBeVisible();

  // 3. Pressing Tab on the already-active project still closes the picker and focuses the composer.
  const gammaTrigger = page.getByRole("combobox", { name: "Gamma App" });
  await gammaTrigger.click();
  await userEvent.type(searchInput, "Gamma");
  await expect.element(page.getByRole("option", { name: "Gamma App" })).toBeVisible();
  await userEvent.tab();

  await expect.element(searchInput).not.toBeInTheDocument();
  await expect.element(composerEditor).toHaveFocus();

  // 4. Clicking directly into the composer dismisses the picker without stealing focus back.
  await gammaTrigger.click();
  await expect.element(searchInput).toBeVisible();
  await composerEditor.click();
  await expect.element(searchInput).not.toBeInTheDocument();
  await expect.element(composerEditor).toHaveFocus();

  // 5. Pressing Shift+Tab or Tab with no matches does not select a project or trap focus.
  await gammaTrigger.click();
  await expect.element(searchInput).toBeVisible();
  await userEvent.type(searchInput, "Beta");
  await expect.element(page.getByRole("option", { name: "Beta App" })).toBeVisible();
  await userEvent.tab({ shift: true });
  await expect.element(gammaTrigger).toHaveFocus();
  await expect.element(page.getByRole("combobox", { name: "Beta App" })).not.toBeInTheDocument();
  await gammaTrigger.click();
  await expect.element(searchInput).not.toBeInTheDocument();

  await gammaTrigger.click();
  await expect.element(searchInput).toBeVisible();
  await userEvent.type(searchInput, "zzzzz");
  await expect.element(page.getByText("No matching projects.")).toBeVisible();
  await userEvent.tab();
  await expect.element(searchInput).not.toBeInTheDocument();
  await expect.element(gammaTrigger).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "or start without a project" }))
    .toHaveFocus();

  // 6. Pressing Escape cancels and returns focus to the project trigger.
  await gammaTrigger.click();
  await expect.element(searchInput).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(searchInput).not.toBeInTheDocument();
  await expect.element(gammaTrigger).toHaveFocus();
});
