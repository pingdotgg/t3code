/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { run } from "./shell.ts";
import { environmentId, makeState, runPromise, test, WEB } from "./t3.ts";

const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#ec4899"/><path d="M9 2 4 9h3l-1 5 6-8H8z" fill="#fff"/></svg>';

test(
  "Pull request and issue project filters show the icon set on another checkout",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const addOrigin = (workspace: string) =>
      runPromise(
        run("git", ["remote", "add", "origin", "https://github.com/octocat/Hello-World.git"], {
          cwd: workspace,
        }),
      );
    // An image outside the favicon locations, so only the project setting selects it.
    const orbit = await t3.project("Orbit", { "brand/orbit-mark.svg": ICON });
    await addOrigin(orbit);
    await t3.open("/settings/projects");
    await screen.getByText("Orbit", { exact: true }).first().tap();
    await screen.getByRole("button", "Choose a project icon file").tap();
    await screen.getByPlaceholder("Search image files…").fill("orbit-mark");
    const file = screen.getByText("orbit-mark.svg", { exact: true });
    await file.waitFor();
    // The picker ignores a choice until its search has settled.
    await runPromise(Effect.sleep("2 seconds"));
    await file.tap();
    await screen.getByPlaceholder("Search image files…").waitFor({ state: "hidden" });
    await screen.getByText("brand/orbit-mark.svg", { exact: true }).waitFor();
    await app.screenshot("icon-set-on-first-server");

    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      const second = makeState(SECOND_HOME).state;
      const release = await second.project("Orbit Release");
      await addOrigin(release);
      await second.thread({
        project: release,
        title: "Release checklist",
        messages: ["Start"],
      });

      await app.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });
      await app.open("/pull-requests");
      await screen.getByText("Release checklist").first().waitFor({ timeout: 60_000 });
      // The same thread's sidebar row is the reference: its checkout has no icon of its own.
      await browser.locator('[data-sidebar="group"] img').first().waitFor();
      const showsImage = async (role: string, name: string) => {
        await screen
          .getByRole(role as "menuitem", name, { exact: false })
          .first()
          .waitFor();
        // Monograms render at once; an image from the other server gets time to load.
        await runPromise(Effect.sleep("2 seconds"));
        return browser.evaluate(
          ([rowRole, text]) =>
            [...document.querySelectorAll(`[role="${rowRole}"]`)]
              .find((element) => element.textContent?.includes(text!))
              ?.querySelector("img") != null,
          [role, name],
        );
      };
      await app.screenshot("sidebar");

      // The Server filter's own state: both servers are named Scenario in its menu.
      const secondId = await runPromise(environmentId(host));
      await app.open(`/pull-requests?environmentId=${secondId}`);
      await screen.getByRole("button", "Filters", { exact: false }).tap();
      await screen.getByRole("menuitem", "Project", { exact: false }).tap();
      const pullRequests = await showsImage("menuitemradio", "Orbit Release");
      await app.screenshot("pull-request-project-filter");

      await screen.getByRole("menuitemradio", "Orbit Release").tap();
      await browser.keyboard.press("Escape");
      await browser.keyboard.press("Escape");
      await screen.getByRole("button", "Filters", { exact: false }).tap();
      const selected = await showsImage("menuitem", "Orbit Release");
      await app.screenshot("pull-request-selected-project");

      await app.open("/issues");
      await screen.getByRole("button", "Filters").tap();
      await screen.getByRole("menuitem", "Projects", { exact: false }).tap();
      const issues = await showsImage("menuitemcheckbox", "Orbit Release");
      await app.screenshot("issue-project-filter");
      expect(await showsImage("menuitemcheckbox", "Orbit")).toBe(true);

      expect({ pullRequests, selected, issues }).toEqual({
        pullRequests: true,
        selected: true,
        issues: true,
      });
    } finally {
      await server.stop();
    }
  },
);
