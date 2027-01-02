import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Profiler, type DragEvent as ReactDragEvent } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { SidebarDraftBlock, useSidebarDrafts } from "./SidebarDraftBlock";
import { DEFAULT_SIDEBAR_ROW_LAYOUT, type SidebarRowLayout } from "./sidebarRowLayout";

const NO_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();

function DraftBlock(props: {
  routeDraftId?: string | null;
  terminalLabels?: ReadonlyMap<string, string>;
  projectDisplayNameByKey?: ReadonlyMap<string, string>;
  layout?: SidebarRowLayout;
  onFileDropDraft?: (draftId: DraftId, files: File[]) => void;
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
      projectDisplayNameByKey={props.projectDisplayNameByKey ?? new Map()}
      routeDraftId={routeDraftId}
      layout={props.layout ?? DEFAULT_SIDEBAR_ROW_LAYOUT}
      onNavigateToDraft={vi.fn()}
      onDraftContextMenu={vi.fn()}
      onFileDropDraft={props.onFileDropDraft ?? vi.fn()}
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

it("lays a right-to-left project name out right to left above the draft preview", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-rtl-environment");
  const projectId = ProjectId.make("draft-rtl-project");
  const draftId = DraftId.make("draft-rtl");
  const projectName = "مشروع الموقع الجديد";
  await using screen = await render(
    <ul>
      <DraftBlock
        projectDisplayNameByKey={new Map([[`${environmentId}:${projectId}`, projectName]])}
      />
    </ul>,
  );

  await act(() => {
    initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, {
      threadId: ThreadId.make("draft-rtl-thread"),
    });
    initial.setPrompt(draftId, "Plan the launch");
  });

  await expect.element(screen.getByText(projectName)).toHaveAttribute("dir", "rtl");
});

it("hides the project name on a draft when the layout hides it", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-hidden-environment");
  const projectId = ProjectId.make("draft-hidden-project");
  const draftId = DraftId.make("draft-hidden");
  initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, {
    threadId: ThreadId.make("draft-hidden-thread"),
  });
  initial.setPrompt(draftId, "Plan the launch");
  const { top, middle, bottom, hidden } = DEFAULT_SIDEBAR_ROW_LAYOUT;
  const tokens = [...top, ...middle, ...bottom, ...hidden];
  await using screen = await render(
    <ul>
      <DraftBlock
        projectDisplayNameByKey={new Map([[`${environmentId}:${projectId}`, "Sample Project"]])}
        layout={{
          ...DEFAULT_SIDEBAR_ROW_LAYOUT,
          top: tokens.filter((token) => token.id === "title"),
          middle: [],
          bottom: [],
          hidden: tokens.filter((token) => token.id !== "title"),
        }}
      />
    </ul>,
  );

  await expect.element(screen.getByText("Plan the launch")).toBeInTheDocument();
  expect(screen.getByText("Sample Project").query()).toBeNull();
});

it("does not re-render while typing in the open draft", async () => {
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
  initial.setPrompt(draftId, "Frozen preview");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock routeDraftId={draftId} />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toHaveAccessibleName("Frozen preview, Unsent draft");

  const rendersBeforeTyping = onRender.mock.calls.length;
  await act(() => initial.setPrompt(draftId, "Frozen preview, now edited"));
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeTyping);
  await expect.element(row).toHaveAccessibleName("Frozen preview, Unsent draft");
});

it("claims file drags so the sidebar folder drop zone leaves them alone", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-drop-environment");
  const draftId = DraftId.make("draft-drop");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("draft-drop-project")),
    draftId,
    { threadId: ThreadId.make("draft-drop-thread") },
  );
  initial.setPrompt(draftId, "Drop an image here");
  // SidebarFolderDrop only steps aside for drags a row already prevented.
  const claimedByRow: Record<string, boolean> = {};
  const recordClaim = (event: ReactDragEvent) => {
    claimedByRow[event.type] = event.defaultPrevented;
  };
  const onFileDropDraft = vi.fn();
  await using screen = await render(
    <div onDragEnter={recordClaim} onDragOver={recordClaim} onDrop={recordClaim}>
      <ul>
        <DraftBlock onFileDropDraft={onFileDropDraft} />
      </ul>
    </div>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toBeInTheDocument();

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["png"], "shot.png", { type: "image/png" }));
  for (const type of ["dragenter", "dragover", "drop"]) {
    row
      .element()
      .dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  }

  expect(claimedByRow).toEqual({ dragenter: true, dragover: true, drop: true });
  expect(onFileDropDraft).toHaveBeenCalledWith(draftId, [
    expect.objectContaining({ name: "shot.png" }),
  ]);
});
