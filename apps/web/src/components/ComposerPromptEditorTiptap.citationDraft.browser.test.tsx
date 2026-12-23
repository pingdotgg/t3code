import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { createRef, useState } from "react";
import { expect, it } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import { findAssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { act, render } from "../../test/render";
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
  richTextEnabled = false,
}: {
  question: boolean;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  disabled?: boolean;
  send?: "clears" | "blocked" | "refusedLater";
  initialPrompt?: string;
  richTextEnabled?: boolean;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [cursor, setCursor] = useState(0);
  const [answer, setAnswer] = useState("");
  const citeSelection = () => {
    const citationText = `${serializeAssistantCitation(citation)} `;
    const boundary = prompt.length > 0 && !/\s$/.test(prompt) ? " " : "";
    const nextValue = `${prompt}${boundary}${citationText}`;
    const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
    if (!sourceAnchor) throw new Error("Citation source did not resolve");
    editorRef.current?.requestCitationComment({
      previousValue: prompt,
      value: nextValue,
      citationStart: prompt.length + boundary.length,
      sourceAnchor,
      insertedSpaces: { before: boundary !== "", after: true },
    });
    setPrompt(nextValue);
    setCursor(nextValue.length);
  };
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
      <button type="button" onClick={citeSelection}>
        Cite
      </button>
      <output data-prompt={prompt} data-answer={answer} />
      <ComposerPromptEditor
        editorRef={editorRef}
        richTextEnabled={richTextEnabled}
        value={question ? answer : prompt}
        cursor={question ? 0 : cursor}
        contextRecords={new Map()}
        skills={[]}
        disabled={disabled}
        placeholder=""
        onChange={(next, nextCursor) => {
          if (question) {
            setAnswer(next);
          } else {
            setPrompt(next);
            setCursor(nextCursor);
          }
        }}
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
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  await userEvent.keyboard("x");

  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute(
      "data-prompt",
      `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "note"))}x world`,
    );
});

it("keeps the citation comment open and draft intact when undoing past the comment's own edits", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(
    <Composer question={false} editorRef={editorRef} initialPrompt="" />,
  );
  const expectedCitedPrompt = `my draft message ${serializeAssistantCitation(citation)} `;

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("my draft message");
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", "my draft message");

  await userEvent.click(screen.getByRole("button", { name: "Cite" }));
  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", expectedCitedPrompt);

  await userEvent.keyboard("ab");
  expect(comment.element().textContent).toBe("ab");

  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  expect(comment.element().textContent).toBe("");
  await expect.element(comment).toHaveFocus();

  // Undoing past the comment field's own history must not undo the unfocused composer.
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  await expect.element(comment).toBeInTheDocument();
  await expect.element(comment).toHaveFocus();
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", expectedCitedPrompt);

  // Redo in the comment field still restores the undone comment text.
  await userEvent.keyboard("{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}");
  expect(comment.element().textContent).toBe("ab");
});

it.each([true, false])(
  "follows the rich text setting in Cite without changing the saved Markdown (rich=%s)",
  async (richTextEnabled) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer
        question={false}
        editorRef={editorRef}
        initialPrompt="Draft"
        richTextEnabled={richTextEnabled}
      />,
    );
    const source = "I would **eventually** add more.";
    const comment = page.getByLabelText("Comment on selected text");
    const checkComment = async () => {
      await expect.element(comment).toHaveFocus();
      if (richTextEnabled) {
        await expect.element(comment.getByRole("strong")).toHaveTextContent("eventually");
        await expect.element(comment).toHaveTextContent("I would eventually add more.");
      } else {
        await expect.element(comment).toHaveTextContent(source);
      }
    };
    await userEvent.click(screen.getByRole("button", { name: "Cite" }));
    await expect.element(comment).toHaveFocus();
    await userEvent.keyboard(source);
    await checkComment();
    await userEvent.keyboard("{Enter}");
    await expect.element(comment).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("status"))
      .toHaveAttribute(
        "data-prompt",
        `Draft ${serializeAssistantCitation(withAssistantCitationComment(citation, source))} `,
      );
    await userEvent.click(screen.getByRole("button", { name: "Edit citation comment" }));
    await checkComment();
  },
);
