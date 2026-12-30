/// <reference lib="dom" />
import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, test, WEB } from "./dume.ts";

test(
  "A thread dropped from an unlinked environment stays ahead of a file attached while it loads",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo");
    const target = await dume.thread({
      project,
      title: "Target work",
      messages: ["Target prompt"],
    });
    const second = makeState(SECOND_HOME);
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      await second.state.thread({
        project: await second.state.project("remote-demo"),
        title: "Remote notes",
        messages: ["Remote prompt"],
      });
      await dume.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await expect(screen.getByRole("button", "More actions for Scenario")).toBeVisible({
        timeout: 60_000,
      });

      const requested = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await browser.route(/\/api\/orchestration\/threads\/[^/]+\/transcript/, async (route) => {
        if (route.request.method === "GET") {
          requested.resolve();
          await release.promise;
        }
        await route.continue();
      });
      await dume.open(target);
      await screen.getByText("Target prompt", { exact: true }).waitFor();
      const row = browser.locator("[data-sidebar-row]").filter({ hasText: "Remote notes" });
      await row.waitFor();
      const [from, to] = await browser.evaluate(() => {
        const center = (element: Element) => {
          const box = element.getBoundingClientRect();
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        };
        const row = [...document.querySelectorAll("[data-sidebar-row]")].find((item) =>
          item.textContent?.includes("Remote notes"),
        )!;
        return [
          center(row),
          center(document.querySelector('[data-chat-composer-form] [contenteditable="true"]')!),
        ] as const;
      });
      await browser.mouse.move(from.x, from.y);
      await browser.mouse.down();
      await browser.mouse.move(from.x + 20, from.y);
      await browser.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2);
      await browser.mouse.move(to.x, to.y);
      await browser.mouse.up();
      await requested.promise;

      await browser.evaluate(() => {
        const picker = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form] input[type="file"]',
        )!;
        const files = new DataTransfer();
        files.items.add(new File(["later"], "later.txt", { type: "text/plain" }));
        picker.files = files.files;
        picker.dispatchEvent(new Event("change", { bubbles: true }));
        return null;
      });
      const chips = browser.locator('[data-chat-composer-form] [aria-label^="File attachment, "]');
      await expect(chips).toHaveCount(1);
      release.resolve();
      await expect(chips).toHaveCount(2);
      await app.screenshot("draft-with-both-attached");
      const chipLabels = await browser.evaluate(() =>
        [
          ...document.querySelectorAll(
            '[data-chat-composer-form] [aria-label^="File attachment, "]',
          ),
        ].map((chip) =>
          chip.getAttribute("aria-label")!.includes("later.txt")
            ? "later.txt"
            : "thread transcript",
        ),
      );
      expect(chipLabels).toEqual(["thread transcript", "later.txt"]);
      const savedFiles = () =>
        browser.evaluate(() =>
          Object.entries(localStorage)
            .filter(([key]) => key.includes("draft"))
            .flatMap(([, value]) => [...value.matchAll(/"name":"([^"]+\.(?:jsonl|txt))"/g)])
            .map((match) => match[1]!.replace(/^Remote notes-.*/, "thread transcript")),
        );
      await expect.poll(async () => (await savedFiles()).length).toBe(2);
      expect(await savedFiles()).toEqual(["thread transcript", "later.txt"]);
    } finally {
      await server.stop();
    }
  },
);
