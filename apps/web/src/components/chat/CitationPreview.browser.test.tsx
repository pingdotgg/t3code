import ChatMarkdown from "../ChatMarkdown";
import { captureAssistantTextSelection } from "~/lib/assistantTextSelection";
import { stageMessage } from "~/lib/messageSnapshot";
import { stageSnapshot, acceptSnapshot, readSnapshot } from "~/lib/citationSnapshots";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { usePassageFeedbackStore } from "~/state/passageFeedbackStore";
import { useSnippetBoxStore } from "~/state/snippetBoxStore";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SnippetBoxPanel } from "./SnippetBoxPanel";
import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";
import { AssistantCitationChip, AssistantCitationEmbed } from "./AssistantCitationChip";
import { CitationPreview } from "./CitationPreview";

const citation: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  text: "quoted passage",
  start: 7,
  end: 21,
  prefix: "Before ",
  suffix: " after",
  comment: "Review this",
};

const popup = () => document.querySelector('[data-slot="preview-card-popup"]')!;

describe("citation previews", () => {
  it("shows highlighted formatted context without copying controls, links or hidden content on composer hover", async () => {
    await using screen = await render(
      <>
        <div
          data-assistant-citation-source="message"
          data-assistant-citation-environment="environment"
          data-assistant-citation-thread="thread"
        >
          <p>Earlier paragraph</p>
          <button>Private control</button>
          <span hidden>Hidden secret</span>
          <span data-citation-exclude="">Excluded note</span>
          <p>
            Before <strong>quoted</strong> <code>passage</code> after
          </p>
          <a href="#other">Next paragraph</a>
        </div>
        <AssistantCitationChip citation={citation} />
      </>,
    );
    await userEvent.hover(screen.getByRole("link", { name: /View cited/ }));
    await expect.element(page.getByText("Assistant response", { exact: true })).toBeVisible();
    expect(popup().textContent).toContain("Earlier paragraph");
    expect(popup().textContent).toContain("Next paragraph");
    expect(popup().textContent).toContain("Review this");
    expect(popup().textContent).not.toMatch(/Private control|Hidden secret|Excluded note/);
    expect(popup().querySelector("button,a,input")).toBeNull();
    const marks = [...popup().querySelectorAll("mark")];
    expect(marks.map((mark) => mark.textContent).join("")).toBe("quoted passage");
    expect(getComputedStyle(marks[0]!).fontWeight).not.toBe(getComputedStyle(marks[1]!).fontWeight);
  });

  it("keeps the original text and identifies a changed draft on sent quote focus", async () => {
    await using screen = await render(
      <>
        <div
          data-assistant-citation-source="message"
          data-assistant-citation-environment="environment"
          data-assistant-citation-thread="thread"
          data-citation-kind="draft"
          data-citation-revision="second"
        >
          Replacement quoted passage
        </div>
        <AssistantCitationEmbed
          leading
          trailing
          citation={{
            ...citation,
            source: { kind: "draft", title: "Release notes", revision: "first" },
          }}
        />
      </>,
    );
    await userEvent.tab();
    await expect.element(screen.getByRole("link")).toHaveFocus();
    await expect.element(page.getByText("Source changed - original quote")).toBeVisible();
    expect(popup().textContent).toContain("Release notes");
    expect(popup().textContent).toContain("Before quoted passage after");
    expect(popup().textContent).not.toContain("Replacement");
    expect(popup().querySelector("mark")?.textContent).toBe(citation.text);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Source changed - original quote")).not.toBeInTheDocument();
  });

  it("does not expand a preview with unrelated terminal output or swallow clicks", async () => {
    let jumps = 0;
    await using screen = await render(
      <>
        <div
          data-assistant-citation-source="message"
          data-assistant-citation-environment="environment"
          data-assistant-citation-thread="thread"
          data-citation-kind="terminal"
        >
          Secret token quoted passage
        </div>
        <CitationPreview citation={{ ...citation, source: { kind: "terminal" } }}>
          <button onClick={() => jumps++}>Jump</button>
        </CitationPreview>
      </>,
    );
    const button = screen.getByRole("button");
    await userEvent.hover(button);
    await expect.element(page.getByText("Terminal", { exact: true })).toBeVisible();
    expect(popup().textContent).not.toContain("Saved quote");
    expect(popup().textContent).not.toContain("Secret token");
    expect(popup().querySelector("mark")?.textContent).toBe(citation.text);
    await userEvent.click(button);
    expect(jumps).toBe(1);
  });

  it("shows only the saved card region from both snippets and feedback", async () => {
    const key = scopedThreadKey(citation);
    const card: AssistantCitation = { ...citation, source: { kind: "card", region: "choice" } };
    const snippets = useSnippetBoxStore.getState();
    const feedback = usePassageFeedbackStore.getState();
    try {
      useSnippetBoxStore.setState({
        byThreadKey: {
          [key]: [{ id: "s", text: card.text, createdAt: 1, source: "chat", citation: card }],
        },
      });
      usePassageFeedbackStore.setState({
        byThread: { [key]: [{ id: "f", rating: "helpful", createdAt: 1, citation: card }] },
      });
      await using screen = await render(
        <SharedTooltipProvider>
          <div data-citation-kind="card">
            <div
              data-assistant-citation-source="message"
              data-assistant-citation-environment="environment"
              data-assistant-citation-thread="thread"
            >
              <p data-citation-region="other">Other choice quoted passage</p>
              <p data-citation-region="choice">Correct choice quoted passage</p>
            </div>
          </div>
          <SnippetBoxPanel threadRef={citation} />
        </SharedTooltipProvider>,
      );
      const previewRow = async () => {
        await userEvent.hover(screen.getByRole("button", { name: /Jump to Card/ }));
        await expect.element(page.getByText(citation.text, { exact: true })).toBeVisible();
        expect(popup().textContent).toContain("Correct choice");
        expect(popup().textContent).not.toContain("Other choice");
        expect(popup().querySelector("mark")?.textContent).toBe(citation.text);
      };
      await previewRow();
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => popup()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: /Feedback\s*1/ }));
      await expect.element(screen.getByText("Helpful")).toBeVisible();
      await previewRow();
    } finally {
      useSnippetBoxStore.setState(snippets);
      usePassageFeedbackStore.setState(feedback);
    }
  });
});

it("centers a passive HTML viewport without scrolling the thread or reloading the frame", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 600;
  canvas.height = 1600;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "yellow";
  ctx.fillRect(0, 1190, 600, 20);
  const html: AssistantCitation = { ...citation, source: { kind: "html", revision: "original" } };
  stageSnapshot(html, { image: canvas.toDataURL(), focusY: 0.75 });
  const accepted: AssistantCitation[] = [];
  acceptSnapshot(html, (value) => !!accepted.push(value));
  const saved = accepted[0]!;
  expect(await readSnapshot({ ...saved, threadId: ThreadId.make("another") })).toBeNull();
  await using screen = await render(
    <CitationPreview citation={{ ...saved, comment: "Later" }}>
      <button>Window</button>
    </CitationPreview>,
  );
  await userEvent.hover(screen.getByRole("button"));
  const image = page.getByRole("img", { name: citation.text });
  await expect.element(image).toBeVisible();
  const node = image.element().parentElement!;
  await expect
    .poll(() => Math.abs(node.scrollTop + node.clientHeight / 2 - node.scrollHeight * 0.75))
    .toBeLessThan(2);
  expect(popup().querySelector("iframe,script,form")).toBeNull();
  const top = window.scrollY;
  node.scrollBy(0, -100);
  expect(node.scrollTop + node.clientHeight / 2).toBeLessThan(node.scrollHeight * 0.75 - 90);
  expect(window.scrollY).toBe(top);
});

it.each(["saved", "legacy", "changed"])(
  "keeps Markdown cells and partial highlights in a %s preview",
  async (mode) => {
    await page.viewport(mode === "saved" ? 1000 : 390, 600);
    const markdown = [
      "| Branch | Commit | Date | Author | Subject |",
      "| --- | --- | --- | --- | --- |",
      "| `main` | `9cbc3c4` | 14 Dec 2026 | Andrew | Show what triggered keyboard-driven UI changes |",
      "| `fork/universal-citations` | `4a666a751e` | 14 Dec 2026 | Andrew | Let selected replies claim the first typed key |",
    ].join("\n");
    const source = (
      <SharedTooltipProvider>
        <div
          data-assistant-citation-source="message"
          data-assistant-citation-environment="environment"
          data-assistant-citation-thread="thread"
        >
          <ChatMarkdown cwd={undefined} text={markdown} />
        </div>
      </SharedTooltipProvider>
    );
    await using screen = await render(source);
    const cells = document.querySelectorAll("tbody td");
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(cells[2]!.firstChild!, 1, cells[7]!.firstChild!, 1);
    const captured = captureAssistantTextSelection(document.body, selection)!;
    const value = stageMessage(
      { ...citation, ...captured.selector },
      captured.source,
      captured.range,
    );
    const saved: AssistantCitation[] = [];
    acceptSnapshot(value, (item) => !!saved.push(item));
    expect(saved[0]?.snapshotId).toBeTruthy();
    if (mode !== "saved") {
      const snapshot = await readSnapshot(saved[0]!);
      if (!snapshot || !("runs" in snapshot)) throw new Error("Missing excerpt");
      stageSnapshot(value, { runs: snapshot.runs });
      acceptSnapshot(value, (item) => !!saved.unshift(item));
    }
    await screen.rerender(
      <>
        {mode !== "saved" && source}
        <div className="flex h-[380px] items-end justify-center pb-20">
          <AssistantCitationChip citation={saved[0]!} />
        </div>
      </>,
    );
    if (mode === "changed") document.querySelector("th")!.textContent = "Updated column";
    await userEvent.hover(screen.getByRole("link", { name: /View cited/ }));
    await expect.element(page.getByText("Assistant response", { exact: true })).toBeVisible();
    if (mode === "changed") {
      await expect.poll(() => popup().textContent).toContain("Branch");
      expect(popup().textContent).not.toContain("Updated column");
      expect(popup().querySelector("table")).toBeNull();
      return;
    }
    await expect.poll(() => popup().querySelectorAll("th").length).toBe(5);
    const body = popup().querySelectorAll("td");
    expect(body).toHaveLength(10);
    expect(body[2]!.querySelector("mark")?.textContent).toBe("4 Dec 2026");
    expect(body[7]!.querySelector("mark")?.textContent).toBe("1");
    expect(body[5]!.querySelector("code")?.textContent).toBe("fork/universal-citations");
    expect(body[8]!.querySelector("mark")).toBeNull();
    const scroller = popup().querySelector("table")!.parentElement!;
    if (mode === "saved") return;
    expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
    scroller.scrollLeft = scroller.scrollWidth;
    expect(scroller.scrollLeft).toBeGreaterThan(0);
  },
);
