import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { BotMemoryMarkdownEditor } from "./BotMemoryMarkdownEditor";

function renderEditor(overrides?: Partial<Parameters<typeof BotMemoryMarkdownEditor>[0]>) {
  const onChange = vi.fn();
  const onReloadLatest = vi.fn();
  const props: Parameters<typeof BotMemoryMarkdownEditor>[0] = {
    value: "",
    baselineMemory: "",
    latestServerMemory: undefined,
    disabled: false,
    maxBytes: 16000,
    ...overrides,
    onChange: overrides?.onChange ?? onChange,
    onReloadLatest: overrides?.onReloadLatest ?? onReloadLatest,
  };
  return { props, onChange, onReloadLatest };
}

const clickButton = async (name: string | RegExp) => {
  const buttons = [...document.querySelectorAll("button")];
  const button = buttons.find((candidate) =>
    typeof name === "string"
      ? candidate.textContent?.trim() === name
      : name.test(candidate.textContent?.trim() ?? ""),
  );
  expect(button, `button ${String(name)}`).toBeDefined();
  button!.click();
  await vi.waitFor(() => {});
};

describe("BotMemoryMarkdownEditor", () => {
  it("never calls onChange when switching tabs without editing", async () => {
    const value = "\uFEFF---\r\nkey: val\r\n---\r\n\r\n# Title\r\n\r\n- [ ] task\r\n";
    const { props, onChange } = renderEditor({ value });
    await using _screen = await render(<BotMemoryMarkdownEditor {...props} />);

    await clickButton("Blocks");
    await clickButton("Preview");
    await clickButton("Source");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("editing one block preserves untouched crlf/table/frontmatter blocks verbatim", async () => {
    const value = "---\r\nkey: val\r\n---\r\n\r\n# Title\r\n\r\n| a |\r\n| - |\r\n| 1 |\r\n";
    const { props, onChange } = renderEditor({ value });
    await using _screen = await render(<BotMemoryMarkdownEditor {...props} />);

    await clickButton("Blocks");
    // select the heading block (second block button labelled "heading h1")
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("heading");
    });
    const kindButtons = [...document.querySelectorAll("button")].filter((button) =>
      button.textContent?.trim().startsWith("heading"),
    );
    expect(kindButtons.length).toBe(1);
    kindButtons[0]!.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll("textarea").length).toBeGreaterThan(0);
    });
    const textarea = document.querySelector("textarea")!;
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    nativeSetter.call(textarea, "# Renamed");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalled();
    });
    const next = onChange.mock.calls.at(-1)![0] as string;
    expect(next).toBe("---\r\nkey: val\r\n---\r\n\r\n# Renamed\r\n\r\n| a |\r\n| - |\r\n| 1 |\r\n");
  });

  it("preview renders tables and escapes html, images are placeholders with zero img elements", async () => {
    const value =
      "# Head\n\n| a |\n| - |\n| 1 |\n\n<div onclick=evil()>raw</div>\n\n![diagram](https://x.dev/i.png)\n";
    const { props } = renderEditor({ value });
    await using _screen = await render(<BotMemoryMarkdownEditor {...props} />);
    await clickButton("Preview");
    await vi.waitFor(() => {
      expect(document.querySelectorAll("table").length).toBe(1);
    });
    // literal html escaped inside pre, never injected as elements
    expect(document.querySelectorAll("div[onclick]").length).toBe(0);
    // images never fetched: no img elements, placeholder text instead
    expect(document.querySelectorAll("img").length).toBe(0);
    expect(document.body.textContent).toContain("[Image: diagram]");
  });

  it("toggling a checklist item in preview only flips that line", async () => {
    const value = "- [ ] one\n- [x] two\n";
    const { props, onChange } = renderEditor({ value });
    await using _screen = await render(<BotMemoryMarkdownEditor {...props} />);
    await clickButton("Preview");
    await vi.waitFor(() => {
      expect(document.querySelectorAll("input[type=checkbox]").length).toBe(2);
    });
    const first = document.querySelectorAll("input[type=checkbox]")[0] as HTMLInputElement;
    first.click();
    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalled();
    });
    expect(onChange.mock.calls.at(-1)![0]).toBe("- [x] one\n- [x] two\n");
  });

  it("shows external conflict banner and reload triggers callback", async () => {
    const { props, onReloadLatest } = renderEditor({
      value: "my edits",
      baselineMemory: "original",
      latestServerMemory: "server version",
    });
    await using _screen = await render(<BotMemoryMarkdownEditor {...props} />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("MEMORY.md changed outside this form.");
    });
    await clickButton("Reload latest");
    expect(onReloadLatest).toHaveBeenCalledWith("server version");
  });

  it("does not show conflict banner when draft matches baseline", async () => {
    const { props } = renderEditor({
      value: "original",
      baselineMemory: "original",
      latestServerMemory: "server version",
    });
    await using _screen = await render(<BotMemoryMarkdownEditor {...props} />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Source");
    });
    expect(document.body.textContent).not.toContain("MEMORY.md changed outside this form.");
  });
});
