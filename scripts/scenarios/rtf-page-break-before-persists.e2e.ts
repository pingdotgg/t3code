import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const chapters = String.raw`{\rtf1\ansi\pard\pagebb Chapter one\par
Chapter two\par
Chapter three\par
\pard Closing note\par}`;

test(
  "An RTF page break before applies to following paragraphs until reset",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("demo", { "chapters.rtf": chapters });
    const input = { project, title: "Review chapters", messages: ["Start"] };
    const thread = await t3.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return t3.thread(input);
    });
    await t3.open(thread);
    await screen.getByRole("textbox", "Message Review chapters").waitFor();

    await browser.keyboard.press("Control+p");
    const readme = screen.getByRole("option", "README.md", { exact: false });
    await readme.waitFor();
    await screen.getByPlaceholder("Search files…").fill("chapters.rtf");
    await readme.waitFor({ state: "hidden" });
    await screen.getByRole("option", "chapters.rtf", { exact: false }).tap();

    const document = browser.frameLocator('iframe[title^="chapters.rtf"]');
    const body = document.locator("body");
    await body.getByText("Chapter one", { exact: false }).waitFor({ timeout: 120_000 });
    await app.screenshot("chapter-one");
    expect(await body.textContent()).toBe("Chapter one");
    await screen.getByText("Page 1 of 3", { exact: true }).waitFor();

    const next = screen.getByRole("button", "Next page", { exact: true });
    await next.tap();
    await body.getByText("Chapter two", { exact: false }).waitFor();
    expect(await body.textContent()).toBe("Chapter two");
    await next.tap();
    await body.getByText("Chapter three", { exact: false }).waitFor();
    expect(await body.textContent()).toBe("Chapter three Closing note");
    await screen.getByText("Page 3 of 3", { exact: true }).waitFor();
  },
);
