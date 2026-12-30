import { describe, expect, it } from "vite-plus/test";

import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";

import { userMessageMarkdown, withoutAssistantCitations } from "./userMessageText.ts";

const markdown = (text: string) => userMessageMarkdown(text, text);

const citation = (text: string, comment?: string) =>
  `[Assistant quote](${formatAssistantCitationHref({
    version: 1,
    environmentId: "env" as never,
    threadId: "thread" as never,
    messageId: "message" as never,
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
    ...(comment === undefined ? {} : { comment }),
  })})`;

describe("withoutAssistantCitations", () => {
  it("keeps only the typed text, because the bubble shows each citation as a chip", () => {
    expect(withoutAssistantCitations(`${citation("fixture")} next`)).toBe("next");
    expect(
      withoutAssistantCitations(`first ${citation("a")} then ${citation("b", "why")} last`),
    ).toBe("first then last");
    expect(withoutAssistantCitations(citation("only"))).toBe("");
    expect(withoutAssistantCitations("no [link](https://example.com) here")).toBe(
      "no [link](https://example.com) here",
    );
  });

  it("leaves no empty first line where a chip had a line to itself", () => {
    expect(withoutAssistantCitations(`${citation("a")} \nwhy?`)).toBe("why?");
    expect(withoutAssistantCitations(`${citation("a")}\n\n  indented`)).toBe("  indented");
    expect(withoutAssistantCitations(`first\n${citation("a")}\nlast`)).toBe("first\n\nlast");
  });

  it("is what a markdown bubble renders too", () => {
    const source = `${citation("fixture")} see https://example.com`;
    expect(userMessageMarkdown(source, "see https://example.com")).toBe("see https://example.com");
  });
});

describe("userMessageMarkdown", () => {
  it("leaves text without links or markdown to the plain text node", () => {
    expect(markdown("fix the build, then run it again\n\nthanks")).toBeNull();
  });

  it("renders Arabic text with a number the text node would reorder", () => {
    const sent = "رقم الجوال +966 50 123 4567 والفرق -1 والتاريخ 2026-12-30";
    expect(markdown(sent)).toBe(sent);
    expect(markdown("الاجتماع الساعة 10:30")).toBeNull();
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
});
