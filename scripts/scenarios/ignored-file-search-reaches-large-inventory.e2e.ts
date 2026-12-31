import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { startSecondServer } from "./second-server.ts";
import { runPromise, test, WEB } from "./dume.ts";

test(
  "Copy ignored files finds a matching file beyond a large ignored inventory",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const deepFolder = Array.from(
      { length: 4 },
      (_, index) => `cache-${index}-${"x".repeat(120)}`,
    ).join("/");
    const targetFile = "z-local.secret";
    const project = await dume.project("demo", {
      ".git/config": '[remote "origin"]\nurl = https://example.invalid/scenario/demo.git\n',
      ".gitignore": "*.secret\n",
      // Keep Git from reporting the ignored files here as one directory entry.
      [`${deepFolder}/keep.txt`]: "tracked\n",
    });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // More than 4 MiB of NUL-delimited paths, all sorting ahead of the queried file.
        yield* Effect.forEach(
          Array.from({ length: 8500 }, (_, index) => `${project}/${deepFolder}/${index}.secret`),
          (path) => fs.writeFileString(path, ""),
          { concurrency: 32, discard: true },
        );
        yield* fs.writeFileString(`${project}/${targetFile}`, "LOCAL=1\n");
      }),
    );

    const second = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await second.ready;
      await dume.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const pairing = screen.getByRole("dialog");
      await pairing.getByPlaceholder("backend.example.com").fill(host);
      await pairing.getByPlaceholder("PAIRCODE").fill(token);
      await pairing.getByRole("button", "Add environment").tap();
      await screen.getByRole("dialog", "Backend added").waitFor();

      await app.open("/");
      await browser.locator("[data-draft-project-trigger]").tap();
      await screen.getByRole("option", "demo", { exact: true }).tap();
      await screen.getByRole("combobox", "Run on", { exact: true }).tap();
      await screen.getByRole("option", "Add to another machine", { exact: true }).tap();

      const dialog = screen.getByRole("dialog", "Add to another machine");
      await dialog.getByRole("searchbox", "Search ignored files").fill(targetFile);
      const result = dialog.getByText(/^(z-local\.secret|No ignored files match\.)$/, {
        exact: true,
      });
      await result.waitFor();
      await app.screenshot("ignored-file-search-result");
      expect(await result.textContent()).toBe(targetFile);
    } finally {
      await second.stop();
    }
  },
);
