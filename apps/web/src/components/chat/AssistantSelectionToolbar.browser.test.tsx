import { SnippetBoxPanel } from "./SnippetBoxPanel";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { usePassageFeedbackStore } from "~/state/passageFeedbackStore";
import "~/index.css";
import { reportExternalSelection } from "~/lib/externalSelection";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

vi.mock("~/state/server", async (original) => {
  const actual = await original<typeof import("~/state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const bindings = compileResolvedKeybindingsConfig([{ key: "q", command: "chat.citeSelection" }]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(bindings) };
});

it("removes stale file actions when the replacement exceeds the citation limit", async () => {
  const viewport = document.createElement("div");
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  await using _screen = await render(
    <AssistantSelectionToolbar viewport={viewport} threadRef={threadRef} onCite={() => true} />,
    { container: viewport },
  );
  const select = (text: string) =>
    reportExternalSelection({
      element: viewport,
      rect: new DOMRect(60, 100, 80, 20),
      citation: {
        ...threadRef,
        version: 1,
        messageId: MessageId.make("file"),
        source: { kind: "file" },
        text,
        start: 0,
        end: text.length,
        prefix: "",
        suffix: "",
      },
    });
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  select("excerpt");
  await expect.element(toolbar).toBeVisible();
  select("x".repeat(8001));
  await expect.element(toolbar).not.toBeInTheDocument();
});

it.each(["toolbar", "composer", "external"])(
  "cites once by shortcut with %s selection focus",
  async (mode) => {
    const viewport = document.createElement("div");
    const threadRef = {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
    };
    const onCite = vi.fn(() => true);
    await using screen = await render(
      <>
        <textarea aria-label="Composer" />
        <p data-assistant-citation-source="message-1">passage</p>
        <AssistantSelectionToolbar viewport={viewport} threadRef={threadRef} onCite={onCite} />
      </>,
      { container: viewport },
    );
    const composer = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    const passage = screen.getByText("passage");
    if (mode === "toolbar") {
      await passage.dblClick();
      await expect.element(page.getByRole("toolbar", { name: "Selection actions" })).toBeVisible();
      await userEvent.keyboard("{Tab}");
      await expect.element(page.getByRole("button", { name: "Cite selection" })).toHaveFocus();
    } else {
      composer.focus();
      if (mode === "external") {
        reportExternalSelection({
          element: viewport,
          rect: new DOMRect(60, 100, 80, 20),
          citation: {
            ...threadRef,
            version: 1,
            messageId: MessageId.make("file"),
            source: { kind: "file" },
            text: "excerpt",
            start: 0,
            end: 7,
            prefix: "",
            suffix: "",
          },
        });
      } else {
        window.getSelection()!.selectAllChildren(passage.element());
      }
      await expect.element(page.getByRole("toolbar", { name: "Selection actions" })).toBeVisible();
      await expect.element(composer).toHaveFocus();
    }
    await userEvent.keyboard("q");
    expect(onCite).toHaveBeenCalledTimes(1);
    expect(onCite).toHaveBeenCalledWith(
      expect.objectContaining({ text: mode === "external" ? "excerpt" : "passage" }),
      mode === "external" ? undefined : expect.anything(),
    );
    expect(composer.value).toBe("");
  },
);

it("opens selection actions clear of the selected lines at the horizontal release point", async () => {
  const viewport = document.createElement("div");
  viewport.style.cssText = "position:fixed;inset:0;padding:80px 10px";
  await using screen = await render(
    <>
      <p data-assistant-citation-source="message-1">
        <span>Start</span> here, then select across these lines.
        <br />
        Another line.
        <br />
        Some text preceding the <span>selected</span> word.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />
    </>,
    { container: viewport },
  );
  const word = screen.getByText("selected", { exact: true });
  const rect = word.element().getBoundingClientRect();
  const start = screen.getByText("Start", { exact: true });
  await start.hover();
  await commands.pointerDown();
  await word.hover();
  await commands.pointerUp();
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  const pill = toolbar.element().getBoundingClientRect();
  expect(Math.abs(pill.left - (rect.left + rect.width / 2))).toBeLessThan(3);
  const selected = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
  expect(selected.top - pill.bottom).toBeGreaterThan(0);
  expect(selected.top - pill.bottom).toBeLessThan(12);
});

it.each([
  ["This part is good", "This part is good."],
  ["Request deletion", "Delete this part."],
  ["type", "G"],
])("adds the selected passage and comment for %s", async (action, comment) => {
  const viewport = document.createElement("div");
  const onCite = vi.fn(() => true);
  await using screen = await render(
    <>
      <p data-assistant-citation-source="message-2">
        A <span>passage</span> to annotate.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        onCite={onCite}
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />
    </>,
    { container: viewport },
  );
  await screen.getByText("passage", { exact: true }).dblClick();
  if (action === "type") {
    await userEvent.keyboard("G");
    expect(onCite).toHaveBeenCalledWith(
      expect.objectContaining({ text: "passage", comment }),
      expect.objectContaining({ viewport }),
    );
  } else {
    await page.getByRole("button", { name: action, exact: true }).click();
    expect(onCite).toHaveBeenCalledWith(expect.objectContaining({ text: "passage", comment }));
  }
  expect(onCite).toHaveBeenCalledTimes(1);
  expect(viewport.textContent).toContain("A passage to annotate.");
});

it.each([
  ["helpful", ""],
  ["unhelpful", "Missing the actual command"],
])("saves %s feedback separately from composer citations", async (rating, comment) => {
  const viewport = document.createElement("div");
  viewport.style.cssText = "min-height:400px;padding:64px";
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(rating) };
  const onCite = vi.fn(() => true);
  await using screen = await render(
    <>
      <p data-assistant-citation-source="message-3">
        A <span>passage</span> for review.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        threadRef={threadRef}
        onCite={onCite}
        onAskInSideChat={() => true}
      />
    </>,
    { container: viewport },
  );
  await screen.getByText("passage", { exact: true }).dblClick();
  await page.getByRole("button", { name: "More actions" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Ask in side chat" })).toBeVisible();
  await page.getByRole("menuitem", { name: `Mark as ${rating}`, exact: true }).click();
  const field = page.getByRole("textbox", { name: "Comment on selected text" });
  await expect.element(field).toHaveFocus();
  if (comment) {
    await field.fill(comment);
    await page.getByRole("button", { name: "Save", exact: true }).click();
  } else await userEvent.keyboard("{Enter}");
  expect(
    usePassageFeedbackStore.getState().byThread[scopedThreadKey(threadRef)]?.[0],
  ).toMatchObject({ rating, citation: { text: "passage", ...(comment ? { comment } : {}) } });
  expect(onCite).not.toHaveBeenCalled();
  await screen.rerender(<SnippetBoxPanel threadRef={threadRef} />);
  await screen.getByRole("button", { name: /Feedback\s*1/ }).click();
  await expect
    .element(screen.getByRole("button", { name: /Jump to Assistant response/ }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Remove feedback" }).click();
  await expect.element(screen.getByText("No feedback yet")).toBeVisible();
});

it("shows the word toolbar immediately and keeps it stationary through the third click", async () => {
  const viewport = document.createElement("div");
  viewport.style.cssText = "position:fixed;inset:0;padding:80px";
  const onCite = vi.fn(() => true);
  await using screen = await render(
    <>
      <p data-assistant-citation-source="paragraph">
        A <span>word</span> inside a paragraph.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        onCite={onCite}
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />
    </>,
    { container: viewport },
  );
  await screen.getByText("word", { exact: true }).dblClick();
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar, { timeout: 200 }).toBeVisible();
  expect(window.getSelection()?.toString()).toBe("word");
  const original = toolbar.element();
  const bounds = original.getBoundingClientRect().toJSON();
  await commands.pointerDown(3);
  expect(toolbar.element()).toBe(original);
  await commands.pointerUp(3);
  expect(toolbar.element()).toBe(original);
  expect(original.getBoundingClientRect().toJSON()).toEqual(bounds);
  await page.getByRole("button", { name: "Cite selection", exact: true }).click();
  expect(onCite).toHaveBeenCalledWith(
    expect.objectContaining({ text: "A word inside a paragraph." }),
    expect.anything(),
  );
});

it("cites a user passage without offering assistant ratings", async () => {
  const viewport = document.createElement("div");
  const onCite = vi.fn(() => true);
  await using screen = await render(
    <>
      <p data-assistant-citation-source="u1" data-citation-kind="user">
        A <span>passage</span> I wrote.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        onCite={onCite}
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />
    </>,
    { container: viewport },
  );
  await screen.getByText("passage", { exact: true }).dblClick();
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  expect(toolbar.element().querySelectorAll("button")).toHaveLength(2);
  await toolbar.getByRole("button", { name: "Cite selection" }).click();
  expect(onCite).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: "u1", source: { kind: "user" }, text: "passage" }),
    expect.anything(),
  );
});

it("opens side chat directly when it is the only secondary action", async () => {
  const viewport = document.createElement("div");
  const ask = vi.fn(() => true);
  await using screen = await render(
    <>
      <p data-assistant-citation-source="u2" data-citation-kind="user">
        A <span>passage</span> I wrote.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        onAskInSideChat={ask}
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />
    </>,
    { container: viewport },
  );
  await screen.getByText("passage", { exact: true }).dblClick();
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  expect(toolbar.element().querySelector('[aria-label="More actions"]')).toBeNull();
  await toolbar.getByRole("button", { name: "Ask in side chat" }).click();
  expect(ask).toHaveBeenCalledWith(
    expect.objectContaining({ text: "passage", snapshotId: expect.any(String) }),
  );
});
