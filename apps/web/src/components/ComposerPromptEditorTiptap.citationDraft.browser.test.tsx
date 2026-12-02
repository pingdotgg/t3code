import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { createRef, useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import { findAssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { isMacPlatform } from "~/lib/utils";
import { act, render } from "../../test/render";
import {
  dropThreadContext,
  threadContextDropTargetProps,
  useThreadContextDrop,
} from "./chat/threadContextDrag";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};
const promptBefore = `See ${serializeAssistantCitation(citation)} `;

function Composer({
  question,
  editorRef,
  disabled = false,
  send = "clears",
  initialPrompt = promptBefore,
}: {
  question: boolean;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  disabled?: boolean;
  send?: "clears" | "blocked" | "refusedLater";
  initialPrompt?: string;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [answer, setAnswer] = useState("");
  return (
    <>
      <div data-assistant-citation-viewport="">
        <p
          data-assistant-citation-source={citation.messageId}
          data-assistant-citation-environment={citation.environmentId}
          data-assistant-citation-thread={citation.threadId}
        >
          hello world
        </p>
      </div>
      <output data-prompt={prompt} data-answer={answer} />
      <ComposerPromptEditor
        editorRef={editorRef}
        value={question ? answer : prompt}
        cursor={0}
        contextRecords={new Map()}
        skills={[]}
        disabled={disabled}
        placeholder=""
        onChange={(next) => (question ? setAnswer(next) : setPrompt(next))}
        onCitationDraftSave={(replacedValue, savedValue) => {
          if (replacedValue === prompt) setPrompt(savedValue);
        }}
        onCitationSubmitAndSend={() => {
          if (send === "blocked") return false;
          if (send === "clears") setPrompt("");
          return true;
        }}
        onPaste={() => {}}
      />
    </>
  );
}

it("keeps an unsaved citation comment when a question takes the composer", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer question={false} editorRef={editorRef} />);
  const drafts = () => screen.container.querySelector("output")?.dataset;

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See ",
      value: promptBefore,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toBeVisible();
  await comment.click();
  await userEvent.keyboard("check this");

  await screen.rerender(<Composer question editorRef={editorRef} />);
  expect(drafts()?.answer).toBe("");
  await screen.rerender(<Composer question={false} editorRef={editorRef} />);

  expect(drafts()?.prompt).toBe(
    `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} `,
  );
  await expect.element(page.getByLabelText("Edit citation comment")).toBeInTheDocument();
});

it("clears the sent prompt when an empty citation comment sends it", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer question={false} editorRef={editorRef} />);

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See ",
      value: promptBefore,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", "");
});

it.each(["blocked", "refusedLater"] as const)(
  "keeps the caret after the citation when save-and-send is %s",
  async (send) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer question={false} editorRef={editorRef} send={send} />,
    );

    const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
    if (!sourceAnchor) throw new Error("Citation source did not resolve");
    await act(async () =>
      editorRef.current?.requestCitationComment({
        previousValue: "See ",
        value: promptBefore,
        citationStart: "See ".length,
        sourceAnchor,
        insertedSpaces: { before: false, after: true },
      }),
    );
    const comment = page.getByLabelText("Comment on selected text");
    await expect.element(comment).toHaveFocus();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await expect.element(comment).not.toBeInTheDocument();
    await userEvent.keyboard("x");

    await expect
      .element(screen.getByRole("status"))
      .toHaveAttribute("data-prompt", `See ${serializeAssistantCitation(citation)} x`);
  },
);

it("undoes the last comment change after saving the comment unchanged", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer question={false} editorRef={editorRef} />);
  const comment = page.getByLabelText("Comment on selected text");
  const undo = isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}";

  await page.getByRole("button", { name: "Add comment to citation" }).click();
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("check{Enter}");
  await expect.element(comment).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Edit citation comment" }).click();
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(comment).not.toBeInTheDocument();
  // Tiptap's focus command returns DOM focus to the editor a frame after the popup closes.
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  await userEvent.keyboard(undo);

  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", promptBefore);
});

it("keeps the following word whole when typing after a citation saved mid-text", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const promptMidText = `See ${serializeAssistantCitation(citation)} world`;
  await using screen = await render(
    <Composer question={false} editorRef={editorRef} initialPrompt={promptMidText} />,
  );

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See world",
      value: promptMidText,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("note{Enter}");
  await expect.element(comment).not.toBeInTheDocument();
  await userEvent.keyboard("x");

  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute(
      "data-prompt",
      `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "note"))}x world`,
    );
});

it("keeps the citation when typing after its link opens the cited text", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer question={false} editorRef={editorRef} />);

  await act(async () => editorRef.current?.focusAtEnd());
  const link = page.getByRole("link", { name: "View cited assistant text: hello" });
  await link.click();
  await userEvent.keyboard("x");

  await expect.element(link).toHaveFocus();
  expect(screen.container.querySelector("output")?.dataset.prompt).toBe(promptBefore);
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/thread"),
  );
});

it("cancels a new citation while dictation makes the composer read-only", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer question={false} editorRef={editorRef} disabled />);

  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See ",
      value: promptBefore,
      citationStart: "See ".length,
      sourceAnchor,
      insertedSpaces: { before: false, after: true },
    }),
  );
  await expect.element(page.getByLabelText("Comment on selected text")).toBeVisible();

  await page.getByRole("button", { name: "Cancel" }).click();

  await expect.element(page.getByLabelText("Comment on selected text")).not.toBeInTheDocument();
  expect(screen.container.querySelector("output")?.dataset.prompt).toBe("See ");
});

// Stands in for ChatComposer, which appends a dropped thread to the prompt it holds.
function ThreadDropComposer({
  editorRef,
}: {
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}) {
  const [prompt, setPrompt] = useState(promptBefore);
  const formRef = useRef<HTMLFormElement>(null);
  useThreadContextDrop(formRef, citation.environmentId, "draft", (refs) => {
    setPrompt((current) => `${current}${refs.map((ref) => `@${ref.threadId}`).join(" ")} `);
  });
  return (
    <>
      <div data-assistant-citation-viewport="">
        <p
          data-assistant-citation-source={citation.messageId}
          data-assistant-citation-environment={citation.environmentId}
          data-assistant-citation-thread={citation.threadId}
        >
          hello world
        </p>
      </div>
      <output data-prompt={prompt} />
      <form ref={formRef} {...threadContextDropTargetProps()}>
        <ComposerPromptEditor
          editorRef={editorRef}
          value={prompt}
          cursor={0}
          contextRecords={new Map()}
          skills={[]}
          disabled={false}
          placeholder=""
          onChange={setPrompt}
          onCitationDraftSave={(replacedValue, savedValue) => {
            if (replacedValue === prompt) setPrompt(savedValue);
          }}
          onPaste={() => {}}
        />
      </form>
      <button type="button">Outside</button>
    </>
  );
}

it.each(["the comment box", "the composer"] as const)(
  "keeps a typed citation comment when a sidebar thread is dropped on %s",
  async (target) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(<ThreadDropComposer editorRef={editorRef} />);
    const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
    if (!sourceAnchor) throw new Error("Citation source did not resolve");
    await act(async () =>
      editorRef.current?.requestCitationComment({
        previousValue: "See ",
        value: promptBefore,
        citationStart: "See ".length,
        sourceAnchor,
        insertedSpaces: { before: false, after: true },
      }),
    );
    const comment = page.getByLabelText("Comment on selected text");
    await expect.element(comment).toHaveFocus();
    await userEvent.keyboard("check this");

    // Pressing a sidebar row to drag it moves focus there before any pointer movement.
    const outside = page.getByRole("button", { name: "Outside" }).element() as HTMLButtonElement;
    await act(async () => {
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
      outside.focus();
    });
    expect(comment.query(), "comment box during the press").not.toBeNull();
    const dropOn =
      target === "the comment box"
        ? comment.element()
        : page.getByTestId("composer-editor").element();
    const bounds = dropOn.getBoundingClientRect();
    let dropped = false;
    await act(async () => {
      dropped = dropThreadContext(
        { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 },
        [{ environmentId: citation.environmentId, threadId: ThreadId.make("dropped") }],
      );
      window.dispatchEvent(new PointerEvent("pointerup", { isPrimary: true }));
    });

    expect(dropped).toBe(true);
    await expect.element(comment).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("status"))
      .toHaveAttribute(
        "data-prompt",
        `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} @dropped `,
      );
  },
);
