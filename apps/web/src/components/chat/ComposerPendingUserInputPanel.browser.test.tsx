import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComponentProps, ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { ChatCanvasContext } from "./ChatCanvasContext";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { useChatShortcuts } from "./useChatShortcuts";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-shortcuts"),
  createdAt: "2026-10-31T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: true,
    },
  ],
};

function panel(onToggleOption: (questionId: string, optionValue: string) => boolean) {
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={onToggleOption}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />
  );
}

it.each<{ focus: string; control: ReactNode; toggles: boolean }>([
  { focus: "a page button", control: <button type="button" aria-label="Focused" />, toggles: true },
  {
    focus: "a dialog",
    control: (
      <div role="dialog">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus toggles an option: $toggles",
  async ({ control, toggles }) => {
    const onToggleOption = vi.fn(() => true);
    await using screen = await render(
      <>
        {control}
        {panel(onToggleOption)}
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    screen.getByLabelText("Focused").element().focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
  },
);

it("picks an option with Alt+1 from the answer box while keeping bare digits typing", async () => {
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(
    <>
      <button type="button" aria-label="Outside" />
      <div contentEditable data-testid="composer-editor" role="textbox" aria-label="Answer" />
      {panel(onToggleOption)}
    </>,
  );
  const optionButton = screen.getByRole("button", { name: /Incremental/ });
  await expect.element(optionButton.getByText(/^1$/)).toBeVisible();

  screen.getByLabelText("Answer").element().focus();
  await expect.element(optionButton.getByText(/^(?:⌥|Alt\+)1$/)).toBeVisible();

  await userEvent.keyboard("{Alt>}1{/Alt}");
  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(screen.getByLabelText("Answer").element().textContent).toBe("");

  await userEvent.keyboard("{Meta>}1{/Meta}{Alt>}{Shift>}1{/Shift}{/Alt}1");
  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(screen.getByLabelText("Answer").element().textContent).toBe("1");

  screen.getByLabelText("Outside").element().focus();
  await expect.element(optionButton.getByText(/^1$/)).toBeVisible();
});

it("ignores option shortcuts while the prompt stash drawer is open", async () => {
  const onToggleOption = vi.fn(() => true);
  const view = (drawerOpen: boolean) => (
    <>
      <button type="button" aria-label="Trigger" />
      <div contentEditable data-testid="composer-editor" role="textbox" aria-label="Answer" />
      {drawerOpen ? <div data-composer-stash-drawer="true" /> : null}
      {panel(onToggleOption)}
    </>
  );
  await using screen = await render(view(true));
  await expect.element(screen.getByText("Incremental")).toBeVisible();
  const pressShortcuts = async () => {
    screen.getByLabelText("Trigger").element().focus();
    await userEvent.keyboard("1");
    screen.getByLabelText("Answer").element().focus();
    await userEvent.keyboard("{Alt>}1{/Alt}");
  };

  await pressShortcuts();
  expect(onToggleOption).not.toHaveBeenCalled();

  await screen.rerender(view(false));
  await pressShortcuts();
  expect(onToggleOption).toHaveBeenCalledTimes(2);
});

it.each<{ focus: string; html: string; nested?: boolean; typed: string; toggles: boolean }>([
  {
    focus: "a file editor",
    html: '<div data-focus contenteditable="true"></div>',
    typed: "1",
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus inside a shadow root toggles an option: $toggles",
  async ({ html, nested, typed, toggles }) => {
    const onToggleOption = vi.fn(() => true);
    await using screen = await render(
      <>
        <div data-testid="shadow-host" />
        {panel(onToggleOption)}
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    let root = screen.getByTestId("shadow-host").element().attachShadow({ mode: "open" });
    if (nested)
      root = root.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    root.innerHTML = html;
    const focused = root.querySelector<HTMLElement>("[data-focus]")!;
    focused.focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
    expect("value" in focused ? focused.value : focused.textContent).toBe(typed);
  },
);

function PanelWithChatShortcuts({
  composerKeys,
  onToggleOption,
}: {
  composerKeys: string[];
  onToggleOption: (questionId: string, optionValue: string) => boolean;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [],
    scriptKeybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
      modelPickerOpen: false,
    }),
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          composerKeys.push(key);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return (
    <>
      <div tabIndex={0} aria-label="Timeline">
        Timeline
      </div>
      {panel(onToggleOption)}
    </>
  );
}

it("lets active option digits answer the question before type-to-focus types into the composer", async () => {
  const composerKeys: string[] = [];
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(
    <PanelWithChatShortcuts composerKeys={composerKeys} onToggleOption={onToggleOption} />,
  );
  await expect.element(screen.getByText("Incremental")).toBeVisible();

  await userEvent.click(screen.getByLabelText("Timeline"));
  await userEvent.keyboard("12a");

  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(composerKeys).toEqual(["2", "a"]);

  await userEvent.click(screen.getByTitle("Hide the question and its options"));
  await userEvent.click(screen.getByLabelText("Timeline"));
  await userEvent.keyboard("1");

  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(composerKeys).toEqual(["2", "a", "1"]);
});

it("shows the next question from the top after the previous one was scrolled", async () => {
  const tallQuestion = (index: number) => ({
    id: `tall-${index}`,
    header: `Topic ${index + 1}`,
    question: `Question ${index + 1} text`,
    options: Array.from({ length: 12 }, (_, option) => ({
      label: `Option ${index + 1}.${option + 1}`,
      description: "A description long enough to make the card taller than its scroll area.",
    })),
    multiSelect: false,
  });
  const tallPrompt: PendingUserInput = { ...prompt, questions: [tallQuestion(0), tallQuestion(1)] };
  const tallPanel = (questionIndex: number) => (
    <div style={{ height: 400 }}>
      <ComposerPendingUserInputPanel
        pendingUserInputs={[tallPrompt]}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={questionIndex}
        onToggleOption={vi.fn(() => true)}
        onAdvance={vi.fn()}
        onDismiss={vi.fn()}
      />
    </div>
  );
  await using screen = await render(tallPanel(0));
  await expect.element(screen.getByText("Question 1 text")).toBeVisible();
  const optionsViewport = () =>
    screen.getByRole("group").element().closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  const viewport = optionsViewport();
  expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
  viewport.scrollTop = viewport.scrollHeight;
  expect(viewport.scrollTop).toBeGreaterThan(0);

  await screen.rerender(tallPanel(1));
  await expect.element(screen.getByText("Question 2 text")).toBeInTheDocument();

  expect(optionsViewport().scrollTop).toBe(0);
});

it.each([
  { stack: "alone in a tall chat pane", canvasHeight: 1000, sibling: null, fits: true },
  { stack: "with no known pane height", canvasHeight: null, sibling: null, fits: false },
  {
    stack: "under child approvals",
    canvasHeight: 1000,
    sibling: <div data-child-thread-approvals />,
    fits: false,
  },
  {
    stack: "under another notice",
    canvasHeight: 1000,
    sibling: <div data-composer-banner-stack="true" />,
    fits: false,
  },
])(
  "a long question $stack is readable without scrolling: $fits",
  async ({ canvasHeight, sibling, fits }) => {
    const longPrompt: PendingUserInput = {
      ...prompt,
      questions: [
        {
          id: "long",
          header: "Rollout",
          question: Array.from({ length: 12 }, (_, line) => `Question line ${line + 1}`).join("\n"),
          options: Array.from({ length: 6 }, (_, option) => ({
            label: `Option ${option + 1}`,
            description: "A description of what picking this option means.",
          })),
          multiSelect: false,
        },
      ],
    };
    const canvas =
      canvasHeight === null
        ? null
        : ({ container: { width: 800, height: canvasHeight } } as ComponentProps<
            typeof ChatCanvasContext
          >["value"]);
    await using screen = await render(
      <ChatCanvasContext value={canvas}>
        <div className="group/composer-stack">
          {sibling}
          <ComposerPendingUserInputPanel
            pendingUserInputs={[longPrompt]}
            cwd={undefined}
            threadRef={threadRef}
            respondingRequestIds={[]}
            answers={{}}
            questionIndex={0}
            onToggleOption={vi.fn(() => true)}
            onAdvance={vi.fn()}
            onDismiss={vi.fn()}
          />
        </div>
      </ChatCanvasContext>,
    );
    await expect.element(screen.getByText("Option 6")).toBeVisible();
    // The question's scroll area comes before the options' one.
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    expect(viewport.textContent).toContain("Question line 12");

    expect(viewport.scrollHeight > viewport.clientHeight).toBe(!fits);
  },
);
