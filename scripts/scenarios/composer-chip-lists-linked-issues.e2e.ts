import { expect } from "e2e";

import { stubIssueDetail } from "./issue-link-picker-fixture.ts";
import { test, WEB } from "./t3.ts";

test(
  "The composer's linked-items chip shows a linked issue beside its pull requests",
  WEB,
  async ({ t3, app, browser, screen }) => {
    // The strip only shows on an existing thread when this setting is on.
    await browser.addInitScript(() => {
      localStorage.setItem(
        "t3code:client-settings:v1",
        JSON.stringify({ persistComposerContextStrip: true }),
      );
    });
    const project = await t3.project("demo");
    const thread = await t3.thread({
      project,
      title: "Release the changelog",
      messages: ["first"],
    });
    await stubIssueDetail(browser);

    await t3.open("/issues?selectedProjectId=demo&tracker=github&scope=example/demo&key=42");
    await screen.getByText("Publish the release notes", { exact: true }).waitFor();
    await screen.getByRole("button", "Link to thread", { exact: true }).tap();
    const dialog = screen.getByRole("dialog", "Link issue to a thread");
    const option = dialog.getByText("Release the changelog", { exact: true });
    await option.waitFor();
    await option.tap();

    await t3.open(thread);
    // The sidebar row's badge has the same accessible name, so scope to the composer's strip.
    const issueChip = browser.locator(
      '[data-slot="composer-context-strip"] button[aria-label^="Issue #42"]',
    );
    await issueChip.waitFor();
    await expect(issueChip).toBeVisible();

    await issueChip.hover();
    const popover = browser.locator('[data-slot="tooltip-popup"]').filter({
      hasText: "Publish the release notes",
    });
    await popover.waitFor();
    await app.screenshot("composer-chip-linked-issues");
    expect(await popover.isVisible(), "The issue chip's popover lists the linked issue").toBe(true);
  },
);
