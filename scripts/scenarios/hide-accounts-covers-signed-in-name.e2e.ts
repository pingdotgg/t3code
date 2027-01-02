import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

const ACTIVE = "octo-work";
const OTHER = "octo-personal";

test(
  "Hiding a provider's accounts also hides the one it is authenticated as",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const login = (account: string, active: boolean) =>
      `  ✓ Logged in to source.tanstack.com account ${account} (hosts.json)\n  - Active account: ${active}`;
    const status = ["source.tanstack.com", login(ACTIVE, true), login(OTHER, false)].join("\n");
    try {
      // `gh` can be installed and signed in on this machine, and the login shell puts it first.
      writeFakeCli({
        directory: `${T3_HOME}/bin`,
        name: "src",
        source: `console.log(${JSON.stringify(status)});`,
      });
      await t3.open("/settings/source-control");
      // Another signed-in provider's row has a button with the same name.
      const signedInAs = browser.locator(
        'div:has(> div > [aria-label="Toggle TanStack Source details"]) [aria-label="Toggle source control account visibility"]',
      );
      await screen.getByRole("button", "Toggle TanStack Source details").tap();

      await screen.getByRole("button", "Reveal TanStack Source accounts").tap();
      await screen.getByRole("button", "Hide TanStack Source accounts").waitFor();
      await app.screenshot("accounts-revealed");
      await expect(signedInAs).toHaveText(ACTIVE);

      await screen.getByRole("button", "Hide TanStack Source accounts").tap();
      await expect(screen.getByText(ACTIVE)).toHaveCount(0);

      await signedInAs.tap();
      await expect(screen.getByText(ACTIVE)).toHaveCount(1);
      await screen.getByRole("button", "Hide TanStack Source accounts").tap();
      await expect(screen.getByText(ACTIVE)).toHaveCount(0);
      await app.screenshot("accounts-hidden");
    } finally {
      // Every scenario shares this server and its PATH, so the fake src must not outlive this one.
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          Effect.forEach(
            ["src", "src-stub.mjs", "src-env.json"],
            (name) => fs.remove(`${T3_HOME}/bin/${name}`, { force: true }),
            { discard: true },
          ),
        ),
      );
    }
  },
);
