import { act, render } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import appCss from "~/index.css?inline";
import { requestMarkdownFindOpen } from "./markdownFindActionBus";

const highlights = (name = "t3-file-find-active") =>
  [...(CSS.highlights.get(name) ?? [])].map((range) => (range as Range).toString());
const input = (host: HTMLElement) =>
  host.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
const count = (host: HTMLElement) =>
  host.querySelector('[role="search"] [role="status"]')?.textContent;
const threadRef = {
  environmentId: EnvironmentId.make("markdown-preview"),
  threadId: ThreadId.make("markdown-preview"),
};
function Preview({ text, path = "preview.md" }: { text: string; path?: string }) {
  return (
    <div style={{ width: 300, height: 350, display: "flex", flexDirection: "column" }}>
      <ChunkedMarkdown
        {...splitMarkdown(text)}
        cwd="/workspace"
        relativePath={path}
        threadRef={threadRef}
        workspaceMutationId={null}
      />
    </div>
  );
}
function withAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

async function search(query: string, field: HTMLInputElement) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, query);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function key(value: string, shiftKey: boolean, field: HTMLInputElement) {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true }));
  });
}

describe("Markdown preview find", () => {
  it("keeps simultaneous previews highlighted when another search changes or closes", async () => {
    await using screen = await render(
      <>
        <Preview text="First needle." path="first.md" />
        <Preview text="Second needle." path="second.md" />
      </>,
    );
    const host = screen.container;
    const paragraphs = host.querySelectorAll("p");
    await act(async () => {
      requestMarkdownFindOpen(paragraphs[0]!);
    });
    const firstInput = input(host);
    await search("First", input(host));
    await act(async () => {
      requestMarkdownFindOpen(paragraphs[1]!);
    });
    const secondInput = host.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Find in file"]',
    )[1]!;
    await search("Second", secondInput);
    await vi.waitFor(() => expect(highlights()).toEqual(["First", "Second"]));
    await search("needle", secondInput);
    await vi.waitFor(() => expect(highlights()).toEqual(["First", "needle"]));
    await key("Escape", false, secondInput);
    await vi.waitFor(() => expect(highlights()).toEqual(["First"]));
    await search("needle", firstInput);
    await vi.waitFor(() => expect(highlights()).toEqual(["needle"]));
  });

  it("scrolls horizontally to code matches and back to earlier matches", async () => {
    using _style = withAppCss();
    const code = [
      String.fromCharCode(96).repeat(3),
      `needle ${"x".repeat(300)} needle`,
      String.fromCharCode(96).repeat(3),
    ].join("\n");
    await using screen = await render(<Preview text={code} />);
    const host = screen.container;
    const block = host.querySelector("pre")!;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="Disable line wrap"]')?.click();
      requestMarkdownFindOpen(block);
    });
    expect(block.scrollWidth).toBeGreaterThan(block.clientWidth);
    await search("needle", input(host));
    await vi.waitFor(() => expect(count(host)).toBe("1/2"));
    expect(block.scrollLeft).toBe(0);
    await key("Enter", false, input(host));
    await vi.waitFor(() => expect(count(host)).toBe("2/2"));
    expect(block.scrollLeft).toBeGreaterThan(0);
    const selected = [...CSS.highlights.get("t3-file-find-active")!][0] as Range;
    const match = selected.getBoundingClientRect();
    const bounds = block.getBoundingClientRect();
    expect(match.left).toBeGreaterThanOrEqual(bounds.left);
    expect(match.right).toBeLessThanOrEqual(bounds.right);
    await key("Enter", true, input(host));
    expect(block.scrollLeft).toBe(0);
  });

  it("opens the visible preview and skips previews hidden by CSS", async () => {
    await using screen = await render(
      <div data-file-preview-panel>
        <div hidden>
          <Preview text="Hidden file." path="hidden.md" />
        </div>
        <Preview text="Visible file." />
      </div>,
    );
    const host = screen.container;
    await act(async () => {
      requestMarkdownFindOpen(host.firstElementChild);
    });
    expect(host.querySelector("[hidden] input")).toBeNull();
    expect(document.activeElement).toBe(input(host));
    host.style.visibility = "hidden";
    expect(requestMarkdownFindOpen(null, true)).toBe(false);
  });

  it("finds across inline formatting, wraps navigation, and clears on Escape", async () => {
    using _style = withAppCss();
    await using screen = await render(
      <Preview text={"First **match** here.\n\nfirst match again."} />,
    );
    await expect.element(screen.getByText("first match again.")).toBeVisible();
    const host = screen.container;
    const preview = host.querySelector<HTMLElement>("[data-markdown-preview] [tabindex]")!;
    await act(async () => {
      preview.focus();
      expect(requestMarkdownFindOpen(preview)).toBe(true);
    });
    expect(document.activeElement).toBe(input(host));
    await search("first match", input(host));
    await vi.waitFor(() => expect(count(host)).toBe("1/2"));
    await vi.waitFor(() => expect(highlights()).toEqual(["First match"]));
    await key("Enter", false, input(host));
    await vi.waitFor(() => expect(count(host)).toBe("2/2"));
    await vi.waitFor(() => expect(highlights()).toEqual(["first match"]));
    await key("Enter", false, input(host));
    await vi.waitFor(() => expect(count(host)).toBe("1/2"));
    await key("Enter", true, input(host));
    await vi.waitFor(() => expect(count(host)).toBe("2/2"));
    await search("missing", input(host));
    await vi.waitFor(() => expect(count(host)).toBe("0/0"));
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Next match"]')?.disabled).toBe(true);
    await key("Escape", false, input(host));
    expect(input(host)).toBeNull();
    await vi.waitFor(() => expect(highlights()).toEqual([]));
    expect(document.activeElement).toBe(preview);
  });

  it("reveals folded Markdown and preserves chat highlights", async () => {
    const threadHighlight = new Highlight();
    CSS.highlights.set("t3-thread-find", threadHighlight);
    await using screen = await render(
      <Preview
        text={
          "Visible needle.\n\n<details><summary>Folded</summary><p>Hidden needle.</p></details>"
        }
      />,
    );
    const host = screen.container;
    await act(async () => {
      requestMarkdownFindOpen(host.querySelector("p"));
    });
    await search("needle", input(host));
    await vi.waitFor(() => expect(count(host)).toBe("1/2"));
    expect(
      host
        .querySelector("[data-markdown-details-open]")
        ?.getAttribute("data-markdown-details-open"),
    ).toBe("false");
    await key("Enter", false, input(host));
    await vi.waitFor(() => {
      expect(
        host
          .querySelector("[data-markdown-details-open]")
          ?.getAttribute("data-markdown-details-open"),
      ).toBe("true");
      expect(highlights()).toEqual(["needle"]);
    });
    await key("Escape", false, input(host));
    expect(CSS.highlights.get("t3-thread-find")).toBe(threadHighlight);
    CSS.highlights.delete("t3-thread-find");
  });

  it("updates matches when file content changes and refocuses an open query", async () => {
    const view = (text: string) => (
      <div data-file-preview-panel>
        <button>File toolbar</button>
        <Preview text={text} />
      </div>
    );
    await using screen = await render(view("needle needle"));
    const host = screen.container;
    await act(async () => {
      requestMarkdownFindOpen(host.querySelector("button"));
    });
    await search("needle", input(host));
    await vi.waitFor(() => expect(count(host)).toBe("1/2"));
    await key("Enter", false, input(host));
    await screen.rerender(view("needle"));
    await vi.waitFor(() => {
      expect(count(host)).toBe("1/1");
      expect(highlights()).toEqual(["needle"]);
    });
    await act(async () => {
      requestMarkdownFindOpen(host.querySelector("button"));
    });
    expect(document.activeElement).toBe(input(host));
    expect(input(host).selectionStart).toBe(0);
    expect(input(host).selectionEnd).toBe(6);
  });
});
