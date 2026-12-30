import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";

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

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  await using _app = await openApp(`/draft/${emptyDraft}`);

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

  const draftId = DraftId.make("draft-rtl-project-tooltip");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, rtlProjectId), draftId);

  await using _app = await openApp(`/draft/${draftId}`);

  const trigger = page.getByRole("combobox", { name: projectTitle });
  await expect.element(trigger).toBeVisible();
  await trigger.hover();

  const tooltip = page.getByText(projectTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(tooltip.element().closest("[data-slot='tooltip-popup']")).not.toBeNull();
  });
  expect(tooltip.element().closest("[dir]")?.getAttribute("dir")).toBe("rtl");
});

it("opens the project picker from the header of an unsent draft and keeps its text", async () => {
  const otherProjectId = ProjectId.make("project-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: otherProjectId, title: "Other project" }],
  });
  const draftId = DraftId.make("draft-header-project-picker");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, otherProjectId), draftId);
  store.setPrompt(draftId, "Fix the login redirect");

  await using _app = await openApp(`/draft/${draftId}`);

  const breadcrumb = page.getByRole("navigation", { name: "Thread breadcrumb" });
  const headerProject = breadcrumb.getByRole("button", { name: "Other project" });
  const search = page.getByRole("combobox", { name: "Search projects" });
  await headerProject.click();
  await expect.element(search).toBeVisible();
  await headerProject.click();
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(headerProject).toHaveFocus();

  const composer = page.getByRole("textbox", { name: /^Message/ });
  await headerProject.click();
  await expect.element(search).toBeVisible();
  // The open picker covers the middle of the composer.
  await composer.click({ position: { x: composer.element().clientWidth - 8, y: 12 } });
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(composer).toHaveFocus();

  await headerProject.click();
  const options = page.getByRole("option");
  await expect.element(options.nth(1)).toBeVisible();
  const picked = options
    .elements()
    .find((option) => !/Other project|Add project/.test(option.textContent ?? ""));
  await userEvent.click(picked!);

  await expect.element(headerProject).not.toBeInTheDocument();
  await expect.element(composer).toHaveTextContent("Fix the login redirect");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.projectId).toBe(PROJECT_ID);
});

it("focuses the header picker's search on a touch device only when opened from the keyboard", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-header-project-picker-touch");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

  await using _app = await openApp(`/draft/${draftId}`);

  const headerProject = page
    .getByRole("navigation", { name: "Thread breadcrumb" })
    .getByRole("button")
    .first();
  const search = page.getByRole("combobox", { name: "Search projects" });
  await headerProject.click();
  await expect.element(search).toBeVisible();
  await expect.element(headerProject).toHaveFocus();
  await headerProject.click();
  await expect.element(search).not.toBeInTheDocument();

  await userEvent.keyboard("{Enter}");
  await expect.element(search).toHaveFocus();
});
