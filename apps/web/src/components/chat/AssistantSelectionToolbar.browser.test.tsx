import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { act, fakeTimers, render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

const THREAD_REF = scopeThreadRef(EnvironmentId.make("env-test"), ThreadId.make("thread-test"));
const MESSAGE_ID = MessageId.make("msg-assistant-1");
const TEST_KEYBINDINGS = compileResolvedKeybindingsConfig([
  { key: "shift+.", command: "chat.citeSelection" },
]);

function createRegistry() {
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(primaryServerKeybindingsAtom, TEST_KEYBINDINGS)],
  });
  registry.mount(primaryServerKeybindingsAtom);
  return registry;
}

function Harness(props: {
  readonly onCite: () => boolean;
  readonly onQuoteMarkdown: (markdown: string) => boolean;
  readonly onAskInSideChat: () => boolean;
  readonly assistantText?: string;
}) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  return (
    <TooltipProvider delay={0}>
      <div ref={setViewport} className="h-[400px] w-[600px] overflow-auto p-6">
        <div data-user-message-body="true" className="mb-4">
          <p data-testid="user-paragraph">
            My prompt with <code>inlineCode()</code> inside.
          </p>
        </div>
        <div
          data-assistant-citation-source={MESSAGE_ID}
          data-assistant-citation-environment={THREAD_REF.environmentId}
          data-assistant-citation-thread={THREAD_REF.threadId}
        >
          <p data-testid="assistant-paragraph">
            {props.assistantText ?? (
              <>
                Check <code data-testid="inline-code">**literal**</code> in the response.
              </>
            )}
          </p>
          <div data-language="py">
            <pre>
              <code data-testid="code-block">{"    if ready:\n        run()"}</code>
            </pre>
          </div>
        </div>
        <AssistantSelectionToolbar
          viewport={viewport}
          isWorking={false}
          threadRef={THREAD_REF}
          onCite={props.onCite}
          onQuoteMarkdown={props.onQuoteMarkdown}
          onAskInSideChat={props.onAskInSideChat}
        />
      </div>
    </TooltipProvider>
  );
}

async function selectNodeContents(element: Element) {
  await act(() => {
    element.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true }),
    );
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  });
}

it("keeps Citation mode on assistant messages only", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    selectionQuoteStyle: "citation",
  });
  const registry = createRegistry();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const onCite = vi.fn(() => true);
  const onQuoteMarkdown = vi.fn(() => true);
  const onAskInSideChat = vi.fn(() => true);

  await using screen = await render(
    <RegistryContext value={registry}>
      <Harness
        onCite={onCite}
        onQuoteMarkdown={onQuoteMarkdown}
        onAskInSideChat={onAskInSideChat}
      />
    </RegistryContext>,
    // AssistantSelectionToolbar reads no router state.
    { router: false },
  );

  using _timers = fakeTimers();
  await selectNodeContents(screen.getByTestId("user-paragraph").element());
  await act(() => vi.advanceTimersByTime(50));
  expect(page.getByRole("toolbar", { name: "Selection actions" }).query()).toBeNull();

  await selectNodeContents(screen.getByTestId("assistant-paragraph").element());
  await act(() => vi.advanceTimersByTime(50));
  const citeButton = page.getByRole("button", { name: "Cite selection in composer" });
  await expect.element(citeButton).toBeVisible();
  await expect.element(citeButton).toHaveTextContent("Cite");
  await userEvent.hover(screen.getByTestId("code-block"));
  await userEvent.hover(citeButton);
  await act(() => vi.advanceTimersByTime(50));
  await expect.element(page.getByText("Shift-click to quote as Markdown")).toBeVisible();
  await userEvent.click(citeButton);
  expect(onCite).toHaveBeenCalledOnce();
  expect(onQuoteMarkdown).not.toHaveBeenCalled();

  await selectNodeContents(screen.getByTestId("assistant-paragraph").element());
  await act(() => vi.advanceTimersByTime(50));
  await userEvent.click(citeButton, { modifiers: ["Shift"] });
  expect(onQuoteMarkdown).toHaveBeenCalledWith("Check `**literal**` in the response.");
});

it("quotes both assistant and user selections as Markdown without the citation length cap", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    selectionQuoteStyle: "markdown",
  });
  const registry = createRegistry();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const onCite = vi.fn(() => true);
  const onQuoteMarkdown = vi.fn(() => true);
  const onAskInSideChat = vi.fn(() => true);
  const longText = "a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH + 25);

  await using screen = await render(
    <RegistryContext value={registry}>
      <Harness
        onCite={onCite}
        onQuoteMarkdown={onQuoteMarkdown}
        onAskInSideChat={onAskInSideChat}
        assistantText={longText}
      />
    </RegistryContext>,
    // AssistantSelectionToolbar reads no router state.
    { router: false },
  );

  await selectNodeContents(screen.getByTestId("assistant-paragraph").element());
  const quoteButton = page.getByRole("button", { name: "Quote selection in composer" });
  await expect.element(quoteButton).toBeVisible();
  await expect.element(quoteButton).toBeEnabled();
  await expect.element(quoteButton).toHaveTextContent("Quote");
  await expect.element(page.getByRole("button", { name: "Ask in side chat" })).toBeDisabled();
  await userEvent.click(quoteButton);
  expect(onQuoteMarkdown).toHaveBeenCalledWith(longText);
  expect(onCite).not.toHaveBeenCalled();

  await selectNodeContents(screen.getByTestId("user-paragraph").element());
  await expect.element(quoteButton).toBeVisible();
  expect(page.getByRole("button", { name: "Ask in side chat" }).query()).toBeNull();
  await userEvent.hover(screen.getByTestId("code-block"));
  await userEvent.hover(quoteButton);
  expect(page.getByText("Shift-click to cite").query()).toBeNull();
  await userEvent.keyboard("{Shift>}.{/Shift}");
  expect(onQuoteMarkdown).toHaveBeenLastCalledWith("My prompt with `inlineCode()` inside.");

  await selectNodeContents(screen.getByTestId("code-block").element());
  await expect.element(quoteButton).toBeVisible();
  await userEvent.click(quoteButton);
  expect(onQuoteMarkdown).toHaveBeenLastCalledWith("```py\n    if ready:\n        run()\n```");
});

it("preserves inline code wrappers when quoting inside a single code span", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    selectionQuoteStyle: "markdown",
  });
  const registry = createRegistry();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const onCite = vi.fn(() => true);
  const onQuoteMarkdown = vi.fn(() => true);
  const onAskInSideChat = vi.fn(() => true);

  await using screen = await render(
    <RegistryContext value={registry}>
      <Harness
        onCite={onCite}
        onQuoteMarkdown={onQuoteMarkdown}
        onAskInSideChat={onAskInSideChat}
      />
    </RegistryContext>,
    // AssistantSelectionToolbar reads no router state.
    { router: false },
  );

  await selectNodeContents(screen.getByTestId("inline-code").element());
  const quoteButton = page.getByRole("button", { name: "Quote selection in composer" });
  await expect.element(quoteButton).toBeVisible();
  await userEvent.click(quoteButton);
  expect(onQuoteMarkdown).toHaveBeenCalledWith("`**literal**`");

  await selectNodeContents(screen.getByTestId("assistant-paragraph").element());
  await expect.element(quoteButton).toBeVisible();
  await userEvent.hover(screen.getByTestId("code-block"));
  await userEvent.hover(quoteButton);
  await expect.element(page.getByText("Shift-click to cite")).toBeVisible();
  await userEvent.click(quoteButton, { modifiers: ["Shift"] });
  expect(onCite).toHaveBeenCalledOnce();
});
