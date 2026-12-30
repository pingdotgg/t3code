import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runPromise, test, WEB } from "./dume.ts";

async function diskImage() {
  return runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* path.fromFileUrl(
        new URL(
          "../../apps/web/test/fixtures/disk-images/unreadable-first-catalog.dmg",
          import.meta.url,
        ),
      );
      return Buffer.from(yield* fs.readFile(fixture));
    }),
  );
}

test(
  "A disk image preview still opens a readable volume after an unreadable catalog",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo", { "installer.dmg": await diskImage() });
    await dume.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("installer.dmg");
    await screen.getByRole("option", "installer.dmg", { exact: false }).tap();
    const result = screen.getByText(/^(Demo\.app|This disk image is damaged\.)$/);
    await result.waitFor({ timeout: 120_000 });
    try {
      expect(await result.textContent()).toBe("Demo.app");
    } finally {
      await app.screenshot("disk-image-with-unreadable-first-catalog");
    }
  },
);
