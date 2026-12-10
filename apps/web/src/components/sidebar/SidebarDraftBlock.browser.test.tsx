import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { SidebarDraftBlock, useSidebarDrafts } from "./SidebarDraftBlock";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "./sidebarRowLayout";

const NO_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();

function DraftBlock(props: {
  routeDraftId?: string | null;
  terminalLabels?: ReadonlyMap<string, string>;
}) {
  const routeDraftId = props.routeDraftId ?? null;
  const terminalLabels = props.terminalLabels ?? NO_TERMINAL_LABELS;
  const { draftIds, routeDraftComposer } = useSidebarDrafts(null, routeDraftId, terminalLabels);
  return (
    <SidebarDraftBlock
      draftIds={draftIds}
      routeDraftComposer={routeDraftComposer}
      terminalLabels={terminalLabels}
      jumpLabelByDraftId={null}
      projectByKey={new Map()}
      projectDisplayNameByKey={new Map()}
      routeDraftId={routeDraftId}
      layout={DEFAULT_SIDEBAR_ROW_LAYOUT}
      onNavigateToDraft={vi.fn()}
      onDraftContextMenu={vi.fn()}
    />
  );
}

it("keeps draft previews current through edits, promotion and removal", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-preview-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-preview-project"));
  const draftId = DraftId.make("draft-preview");
  const threadId = ThreadId.make("draft-preview-thread");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => {
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId });
    initial.setPrompt(draftId, "First draft preview");
  });
  await expect.element(row).toHaveAccessibleName("First draft preview, Unsent draft");

  const rendersBeforeOtherComposer = onRender.mock.calls.length;
  await act(() =>
    initial.setPrompt(scopeThreadRef(environmentId, ThreadId.make("other")), "Other composer"),
  );
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeOtherComposer);
  await act(() => initial.setPrompt(draftId, "Updated draft preview"));
  await expect.element(row).toHaveAccessibleName("Updated draft preview, Unsent draft");

  const quote = "Cache the parsed config per worktree.";
  const citation = formatAssistantCitationForComposer({
    version: 1,
    environmentId,
    threadId: ThreadId.make("source-thread"),
    messageId: MessageId.make("source-message"),
    text: quote,
    start: 0,
    end: quote.length,
    prefix: "",
    suffix: "",
  });
  await act(() => initial.setPrompt(draftId, `${citation}Why per worktree?`));
  await expect.element(row).toHaveAccessibleName(`${quote} Why per worktree?, Unsent draft`);

  await act(() => initial.markDraftThreadPromoting(draftId));
  await expect.element(row).not.toBeInTheDocument();
  await act(() => initial.clearDraftThread(draftId));

  const nextDraftId = DraftId.make("next-draft-preview");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, nextDraftId, { threadId: ThreadId.make("next") });
    initial.setPrompt(nextDraftId, "Next draft preview");
  });
  await expect.element(row).toHaveAccessibleName("Next draft preview, Unsent draft");
  await act(() => initial.clearDraftThread(nextDraftId));
  await expect.element(row).not.toBeInTheDocument();
});

it("keeps the open draft's row as it arrived while typing", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("open-draft-environment");
  const draftId = DraftId.make("open-draft");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("open-draft-project")),
    draftId,
    { threadId: ThreadId.make("open-draft-thread") },
  );
  const terminalLabels = new Map([[`${environmentId}:open-draft-thread`, "dev"]]);
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock routeDraftId={draftId} terminalLabels={terminalLabels} />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toHaveAccessibleName("dev, Unsent draft");

  const rendersBeforeTyping = onRender.mock.calls.length;
  await act(() => initial.setPrompt(draftId, "Typed while open"));
  await expect.element(row).toHaveAccessibleName("dev, Unsent draft");
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeTyping);
});
