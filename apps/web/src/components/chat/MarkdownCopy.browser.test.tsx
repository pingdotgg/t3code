import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AnchoredToastProvider } from "../ui/toast";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";

// Insecure origins (a LAN or tailnet address over plain http) have no async clipboard.
function withoutAsyncClipboard() {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
  return {
    execCommand,
    [Symbol.dispose]() {
      execCommand.mockRestore();
      Reflect.deleteProperty(navigator, "clipboard");
      if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
    },
  };
}

function withIosUserAgent() {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent");
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1",
  });
  return {
    [Symbol.dispose]() {
      Reflect.deleteProperty(navigator, "userAgent");
      if (original) Object.defineProperty(Navigator.prototype, "userAgent", original);
    },
  };
}

describe("markdown copy without the async clipboard", () => {
  it("copies a code block through the execCommand fallback", async () => {
    await using screen = await render(
      <MarkdownCodeBlock
        code="echo hi"
        language="sh"
        fenceTitle={null}
        theme="light"
        isStreaming={false}
      >
        <pre>
          <code>echo hi</code>
        </pre>
      </MarkdownCodeBlock>,
      // The block renders no links and reads no route.
      { router: false },
    );
    using clipboard = withoutAsyncClipboard();

    await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(clipboard.execCommand).toHaveBeenCalledWith("copy");
  });

  it("copies synchronously on iOS WebKit before awaiting a rejecting async clipboard", async () => {
    await using screen = await render(
      <MarkdownCodeBlock
        code="ssh user@example.internal"
        language="bash"
        fenceTitle={null}
        theme="light"
        isStreaming={false}
      >
        <pre>
          <code>ssh user@example.internal</code>
        </pre>
      </MarkdownCodeBlock>,
      { router: false },
    );
    using _ios = withIosUserAgent();
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("NotAllowedError", "NotAllowedError"));
    let observed: { readOnly: boolean; inputMode: string } | undefined;
    const execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
      const ta = document.querySelector<HTMLTextAreaElement>("textarea[aria-hidden='true']");
      if (ta) observed = { readOnly: ta.readOnly, inputMode: ta.inputMode };
      return true;
    });
    try {
      await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
      await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(writeText).not.toHaveBeenCalled();
      expect(observed).toEqual({ readOnly: false, inputMode: "none" });
    } finally {
      execCommand.mockRestore();
      writeText.mockRestore();
    }
  });

  it("shows an anchored error toast instead of failing silently when all copy paths fail", async () => {
    await using screen = await render(
      <AnchoredToastProvider>
        <MarkdownCodeBlock
          code="echo fail"
          language="sh"
          fenceTitle={null}
          theme="light"
          isStreaming={false}
        >
          <pre>
            <code>echo fail</code>
          </pre>
        </MarkdownCodeBlock>
      </AnchoredToastProvider>,
    );
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("NotAllowedError", "NotAllowedError"));
    const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
      await expect.element(page.getByText("Failed to copy")).toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
      execCommand.mockRestore();
      writeText.mockRestore();
    }
  });
});
