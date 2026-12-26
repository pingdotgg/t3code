import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import { userMessageMarkdown } from "./userMessageText.ts";

const markdown = (text: string) => userMessageMarkdown(text, text);

describe("userMessageMarkdown", () => {
  it("leaves text without links or markdown to the plain text node", () => {
    expect(markdown("fix the build, then run it again\n\nthanks")).toBeNull();
  });

  it("renders links, bare URLs and file code spans as markdown", () => {
    expect(markdown("see https://example.com/a")).toBe("see https://example.com/a");
    expect(markdown("open `src/app.ts`")).toBe("open `src/app.ts`");
    expect(markdown("[docs](https://example.com)")).toBe("[docs](https://example.com)");
  });

  it("shows a context reference as its label, not as markdown", () => {
    const source = "look at [a_b*.ts](t3-context://v1/mention/ctx1) and https://example.com";
    expect(userMessageMarkdown(source, "look at a_b*.ts and https://example.com")).toBe(
      "look at a\\_b\\*.ts and https://example.com",
    );
    // Alone on its line, a label of dashes would be a divider and one of `=` a heading underline.
    expect(userMessageMarkdown("[---](t3-context://v1/mention/ctx2)", "---")).toBe("\\---");
    expect(
      userMessageMarkdown(
        "[-config.ts](t3-context://v1/mention/ctx4) https://example.com",
        "-config.ts https://example.com",
      ),
    ).toBe("-config.ts https://example.com");
    expect(userMessageMarkdown("title\n[===](t3-context://v1/mention/ctx3)", "title\n===")).toBe(
      "title\n\\===",
    );
  });

  it("escapes a list marker label whose space sits outside the chip", () => {
    expect(userMessageMarkdown("[1.](t3-context://v1/mention/ctx1) hello", "1. hello")).toBe(
      "1\\. hello",
    );
    expect(userMessageMarkdown("[1)](t3-context://v1/mention/ctx2) hello", "1) hello")).toBe(
      "1\\) hello",
    );
    expect(userMessageMarkdown("[+](t3-context://v1/mention/ctx3) hello", "+ hello")).toBe(
      "\\+ hello",
    );
    expect(
      userMessageMarkdown(
        "[+page.svelte](t3-context://v1/mention/ctx4) [1.5](t3-context://v1/mention/ctx5) https://example.com",
        "+page.svelte 1.5 https://example.com",
      ),
    ).toBe("+page.svelte 1.5 https://example.com");
  });

  it("shows a quote left in the text as its words, not as markdown", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("message-1"),
      text: "[docs](https://example.com)",
      start: 0,
      end: 27,
      prefix: "",
      suffix: "",
      comment: "- why?",
    });
    const plain = "[docs](https://example.com)\nComment: - why?";
    expect(userMessageMarkdown(`**see ${quote}**`, `**see ${plain}**`)).toBe(
      "**see \\[docs\\](https://example.com)\nComment: - why?**",
    );
    expect(userMessageMarkdown(`\`\`\`\n${quote}\n\`\`\``, plain)).toBe(`\`\`\`\n${plain}\n\`\`\``);
  });
});
