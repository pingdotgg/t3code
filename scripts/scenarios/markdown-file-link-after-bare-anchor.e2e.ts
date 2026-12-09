import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runPromise, test, WEB } from "./t2.ts";

test(
  "A file path after nested HTML links is clickable in rendered Markdown",
  WEB,
  async ({ t2, app, screen }) => {
    const project = await t2.project("demo", { "checklist.ts": "export const ready = true;\n" });
    const markdown = `See <a href="https://example.com/outer">outer <a><a href="https://example.com/inner">inner</a> ${project}/checklist.ts`;
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(project, "review.md"), markdown);
      }),
    );
    const thread = await t2.thread({
      project,
      title: "Review checklist",
      messages: ['See :codex-file-citation{path="review.md"}'],
    });
    await t2.open(thread);
    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^review\.md/).tap();
    await screen.getByRole("button", "Show rendered markdown").tap();
    await screen.getByRole("link", "inner", { exact: true }).waitFor();
    await app.screenshot("path-after-html-links");
    expect(await screen.getByRole("link", "checklist.ts", { exact: true }).count()).toBe(1);
  },
);
