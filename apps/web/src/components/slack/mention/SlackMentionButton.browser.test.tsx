import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, SlackChannelId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, type SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import {
  DraftId,
  queuedRunEditDraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { makeThreadFixture } from "~/test-fixtures";
import type { ThreadShell } from "~/types";
import { ToastProvider } from "~/components/ui/toast";
import { TooltipProvider } from "~/components/ui/tooltip";
import {
  SlackConversationActions,
  type SlackConversationActionsPlacement,
} from "../SlackConversationActions";
import { projectionWithRequest } from "./slackMention.fixtures";

const activeQueuedRunEditDraftId = vi.hoisted(() => vi.fn<() => DraftId | null>(() => null));
const answering = vi.hoisted(() => ({
  threadIds: new Set<string>(),
  thread: null as EnvironmentThreadStructure | null,
}));

vi.mock(import("~/components/chat/useQueuedRunEdit"), () => ({ activeQueuedRunEditDraftId }));

vi.mock(import("~/state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      quietThreadAtom: (ref: { readonly threadId: string }) =>
        Atom.make(answering.threadIds.has(ref.threadId) ? answering.thread : null),
    },
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      visibleThreadShellsAtom: Atom.make<ReadonlyArray<ThreadShell>>([]).pipe(Atom.keepAlive),
    },
  };
});

import { environmentThreadShells } from "~/state/threads";

const environmentId = EnvironmentId.make("local");
const otherEnvironmentId = EnvironmentId.make("other");
const threadId = ThreadId.make("deploy-review");
const target = scopeThreadRef(environmentId, threadId);
const draftId = DraftId.make("deploy-draft");
const threadPath = "/local/deploy-review";
const channelId = SlackChannelId.make("C0000000001");
const permalink = "https://example.slack.com/archives/C0000000001";
const label = "Mention in composer";
const warning = "Start a thread on this machine to mention this conversation";
const record = {
  version: 1,
  kind: "slack",
  contextId: "slack_C0000000001",
  label: "#deploys",
  channelId,
};

function OpenedDraft() {
  const routeTarget = useThreadRouteTarget();
  if (routeTarget?.kind !== "server") return null;
  return <DraftContents target={routeTarget.threadRef} />;
}

function DraftContents({ target }: { readonly target: ReturnType<typeof scopeThreadRef> }) {
  const draft = useComposerThreadDraft(target);
  return (
    <output aria-label="Draft contexts">
      {draft.slackContexts.map((context) => context.label).join(", ")}
    </output>
  );
}

function setup({
  path = threadPath,
  placement = "footer",
  readable = true,
  href = permalink,
  sortOrder = DEFAULT_CLIENT_SETTINGS.sidebarThreadSortOrder,
}: {
  path?: string;
  placement?: SlackConversationActionsPlacement;
  readable?: boolean;
  href?: string | null;
  sortOrder?: SidebarThreadSortOrder;
} = {}) {
  activeQueuedRunEditDraftId.mockImplementation(() => null);
  answering.threadIds.clear();
  answering.thread = {
    environmentId,
    projection: projectionWithRequest("user_input", "pending"),
  };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarThreadSortOrder: sortOrder });
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  const registry = AtomRegistry.make();
  const rootRoute = createRootRoute({
    component: () => (
      <ToastProvider>
        <TooltipProvider delay={0}>
          <Outlet />
        </TooltipProvider>
      </ToastProvider>
    ),
  });
  const actions = (
    <SlackConversationActions
      environmentId={environmentId}
      conversation={{ channelId }}
      summary={{ id: channelId, kind: "channel", name: "deploys" }}
      permalink={href}
      readable={readable}
      placement={placement}
    />
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "slack", component: () => actions }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: "draft/$draftId",
        component: () => actions,
      }),
      createRoute({
        getParentRoute: () => rootRoute,
        path: "$environmentId/$threadId",
        component: () => (
          <>
            {actions}
            <OpenedDraft />
          </>
        ),
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
    disableGlobalCatchBoundary: true,
  });
  const app = (
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>
  );
  const visibleThreads = environmentThreadShells.visibleThreadShellsAtom;
  if (!Atom.isWritable(visibleThreads)) throw new Error("Expected a writable test atom");
  return {
    app,
    router,
    seedThreads: (threads: ReadonlyArray<ThreadShell>) => registry.set(visibleThreads, threads),
  };
}

const expectedRecord = { ...record, permalink };

it.each(["footer", "row"] as const)(
  "adds to the current thread without a toast from the %s",
  async (placement) => {
    const { app } = setup({ placement });
    // The test router defines the thread params the shared render router lacks.
    await using screen = await render(app, { router: false });
    const mention = screen.getByRole("button", { name: label });
    const openInSlack = screen.getByRole("link", { name: "Open in Slack" });
    await expect.element(mention).toBeVisible();
    expect(
      mention.element().compareDocumentPosition(openInSlack.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    if (placement === "row") {
      await userEvent.hover(mention);
      await expect.element(page.getByText(label, { exact: true })).toBeVisible();
    }
    await mention.click();
    await mention.click();
    await expect.element(mention).toHaveFocus();
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.slackContexts).toEqual([
      expectedRecord,
    ]);
    expect(document.querySelectorAll("[data-slot=toast-title]")).toHaveLength(0);
  },
);

it("adds to the current local draft without selecting a server thread", async () => {
  const { app } = setup({ path: "/draft/deploy-draft" });
  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      "deploy-project",
      scopeProjectRef(environmentId, ProjectId.make("deploy-project")),
      draftId,
    );
  // The test router defines the draft params the shared render router lacks.
  await using screen = await render(app, { router: false });
  await screen.getByRole("button", { name: label }).click();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.slackContexts).toEqual([
    expectedRecord,
  ]);
  expect(document.querySelectorAll("[data-slot=toast-title]")).toHaveLength(0);
});

it.each(["updated_at", "created_at"] as const)(
  "opens the latest same-machine draft from the success toast when sorted by %s",
  async (sortOrder) => {
    const { app, router, seedThreads } = setup({ path: "/slack", placement: "header", sortOrder });
    // The success action needs a matching destination route.
    await using screen = await render(app, { router: false });
    const mention = screen.getByRole("button", { name: label });
    await expect.element(mention).toBeVisible();
    const openInSlack = screen.getByRole("link", { name: "Open in Slack" });
    expect(
      mention.element().compareDocumentPosition(openInSlack.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    seedThreads([
      {
        ...makeThreadFixture({ environmentId, id: ThreadId.make("older") }),
        createdAt: sortOrder === "created_at" ? "2026-11-26T00:00:00Z" : "2026-11-28T00:00:00Z",
        latestUserAuthoredMessageAt:
          sortOrder === "updated_at" ? "2026-11-26T00:00:00Z" : "2026-11-28T00:00:00Z",
      },
      {
        ...makeThreadFixture({ environmentId, id: threadId, title: "Deploy review" }),
        createdAt: "2026-11-27T00:00:00Z",
        latestUserAuthoredMessageAt: "2026-11-27T00:00:00Z",
      },
      {
        ...makeThreadFixture({
          environmentId: otherEnvironmentId,
          id: threadId,
          title: "Remote review",
        }),
        createdAt: "2026-11-29T00:00:00Z",
        latestUserAuthoredMessageAt: "2026-11-28T00:00:00Z",
      },
    ]);

    await mention.click();
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.slackContexts).toEqual([
      expectedRecord,
    ]);
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(scopeThreadRef(otherEnvironmentId, threadId)),
    ).toBeNull();
    expect(router.state.location.pathname).toBe("/slack");
    const success = page.getByText("Added to composer in Deploy review", { exact: true });
    await expect.element(success).toBeVisible();
    expect(success.element().closest("[data-type]")?.getAttribute("data-type")).toBe("success");
    await page.getByRole("button", { name: "Open thread" }).click();
    await expect
      .element(screen.getByRole("status", { name: "Draft contexts" }))
      .toHaveTextContent("#deploys");
    expect(router.state.location.pathname).toBe(threadPath);
    await expect.element(success).not.toBeInTheDocument();
  },
);

it("adds to the queued-edit draft of the latest thread, leaving the thread draft empty", async () => {
  const { app, seedThreads } = setup({ path: "/slack", placement: "header" });
  const editDraft = queuedRunEditDraftId(target, RunId.make("queued-run"));
  activeQueuedRunEditDraftId.mockImplementation(() => editDraft);
  seedThreads([makeThreadFixture({ environmentId, id: threadId, title: "Deploy review" })]);
  // The success action needs a matching destination route.
  await using screen = await render(app, { router: false });
  await screen.getByRole("button", { name: label }).click();
  expect(useComposerDraftStore.getState().getComposerDraft(editDraft)?.slackContexts).toEqual([
    expectedRecord,
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)).toBeNull();
});

it.each(["empty", "ineligible"] as const)(
  "warns and leaves every draft unchanged when the thread list is %s",
  async (threads) => {
    const { app, router, seedThreads } = setup({ path: "/slack", placement: "header" });
    const remoteTarget = scopeThreadRef(otherEnvironmentId, threadId);
    useComposerDraftStore.getState().setPrompt(remoteTarget, "Review the draft");
    const drafts = useComposerDraftStore.getState().draftsByThreadKey;
    if (threads === "ineligible") {
      seedThreads([
        makeThreadFixture({ environmentId: otherEnvironmentId, id: threadId }),
        {
          ...makeThreadFixture({ environmentId, id: threadId }),
          archivedAt: "2026-11-28T00:00:00Z",
        },
      ]);
    }
    // Both routes are defined to detect accidental navigation from the warning.
    await using screen = await render(app, { router: false });
    await screen.getByRole("button", { name: label }).click();
    const message = page.getByText(warning, { exact: true });
    await expect.element(message).toBeVisible();
    expect(message.element().closest("[data-type]")?.getAttribute("data-type")).toBe("warning");
    await expect.element(page.getByRole("button", { name: "Open thread" })).not.toBeInTheDocument();
    expect(useComposerDraftStore.getState().draftsByThreadKey).toEqual(drafts);
    expect(router.state.location.pathname).toBe("/slack");
  },
);

it.each([
  { name: "the current thread", path: threadPath, seeded: false, loaded: true },
  { name: "the latest thread from the Slack page", path: "/slack", seeded: true, loaded: true },
  {
    name: "the latest thread from the Slack page before its details load",
    path: "/slack",
    seeded: true,
    loaded: false,
  },
])(
  "refuses to mention into $name while the agent awaits an answer",
  async ({ path, seeded, loaded }) => {
    const { app, router, seedThreads } = setup({ path, placement: "header" });
    if (seeded) {
      seedThreads([
        { ...makeThreadFixture({ environmentId, id: threadId }), hasPendingUserInput: !loaded },
      ]);
    }
    if (loaded) answering.threadIds.add(threadId);
    // Both routes are defined to detect accidental navigation from the warning.
    await using screen = await render(app, { router: false });
    await screen.getByRole("button", { name: label }).click();
    const message = page.getByText(
      "Answer the agent's question before mentioning a Slack conversation",
      {
        exact: true,
      },
    );
    await expect.element(message).toBeVisible();
    expect(message.element().closest("[data-type]")?.getAttribute("data-type")).toBe("warning");
    expect(useComposerDraftStore.getState().draftsByThreadKey).toEqual({});
    expect(document.querySelectorAll('[data-type="success"]')).toHaveLength(0);
    expect(router.state.location.pathname).toBe(path);
  },
);

it.each(["header", "footer", "row"] as const)(
  "offers only Open in Slack in an unreadable %s",
  async (placement) => {
    const { app } = setup({ placement, readable: false });
    // The test router supplies the normal thread route context for the actions.
    await using screen = await render(app, { router: false });
    await expect
      .element(screen.getByRole("link", { name: "Open in Slack" }))
      .toHaveAttribute("href", permalink);
    await expect.element(screen.getByRole("button", { name: label })).not.toBeInTheDocument();
  },
);

it.each([null, "javascript:alert(1)"])(
  "adds an identity-only record when the permalink is %s",
  async (href) => {
    const { app } = setup({ href });
    // A real thread route selects the destination even when the link is unavailable.
    await using screen = await render(app, { router: false });
    await screen.getByRole("button", { name: label }).click();
    await expect
      .element(screen.getByRole("link", { name: "Open in Slack" }))
      .not.toBeInTheDocument();
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.slackContexts).toStrictEqual([
      record,
    ]);
  },
);
