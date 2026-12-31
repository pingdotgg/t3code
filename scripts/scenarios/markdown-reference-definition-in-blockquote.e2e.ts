import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A Markdown link can use a reference definition in a later blockquote",
  WEB,
  async ({ dume, app, screen }) => {
    const markdown = [
      "[Release notes][release]",
      "",
      "Background paragraph. ".repeat(220),
      "",
      "## Sources",
      "",
      "> [release]: https://example.com/releases",
      "",
    ].join("\n");
    const project = await dume.project("documentation", { "sources.md": markdown });
    const thread = await dume.thread({
      project,
      title: "Source notes",
      messages: ['See :codex-file-citation{path="sources.md"}'],
    });
    await dume.open(thread);

    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^sources\.md/).tap();
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByText("Background paragraph.", { exact: false }).waitFor();
    await app.screenshot("reference-definition-in-blockquote");
    expect(await screen.getByRole("link", "Release notes", { exact: true }).count()).toBe(1);
  },
);
