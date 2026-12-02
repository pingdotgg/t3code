/// <reference lib="dom" />
import type { ReviewDiffPreviewInput } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

declare global {
  interface Window {
    releaseChangesPatches: () => void;
  }
}

test(
  "Changes keeps the position the user scrolls to while patches load",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const lines = (label: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${label} line ${index + 1}\n`).join("");
    const sizes = new Map([
      ["00-start.txt", 100],
      ...Array.from(
        { length: 60 },
        (_, index) => [`file-${String(index).padStart(2, "0")}.txt`, 1] as const,
      ),
      ["zz-end.txt", 200],
    ]);
    const project = await t3.project(
      "demo",
      Object.fromEntries([...sizes].map(([path, count]) => [path, lines("Original", count)])),
    );
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.map((event) => ("config" in event ? event.config : event.payload)),
          Stream.filter(
            (config) =>
              "providers" in config &&
              config.providers.some(({ models }) => models?.some((m) => m.slug === "multi-turn")),
          ),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );
    const thread = await t3.thread({
      project,
      title: "Read a large comparison",
      messages: ["Start"],
    });
    const write = (path: string, label: string, count: number) =>
      runPromise(
        FileSystem.FileSystem.use((fs) =>
          fs.writeFileString(`${project}/${path}`, lines(label, count)),
        ),
      );
    await Promise.all([...sizes].map(([path, count]) => write(path, "Changed", count)));

    // Hold later patch reads so the user has time to scroll while the saved position is pending.
    await browser.addInitScript(() => {
      const queued: Array<() => void> = [];
      let released = false;
      window.releaseChangesPatches = () => {
        released = true;
        for (const forward of queued.splice(0)) forward();
      };
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request: { _tag: string; tag: string; payload?: ReviewDiffPreviewInput } | null =
          typeof data === "string" ? JSON.parse(data) : null;
        if (
          !released &&
          request?._tag === "Request" &&
          request.tag === "review.getDiffPreview" &&
          request.payload?.file?.sourceKind === "branch-range" &&
          request.payload.file.path === "file-20.txt"
        ) {
          document.documentElement.setAttribute("data-changes-patch-held", "");
          queued.push(() => send.call(this, data));
          return;
        }
        return send.call(this, data);
      };
    });

    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Diff", { exact: true }).tap();
    await expect
      .poll(() => screen.getByRole("button", "Refresh diff", { exact: true }).count())
      .toBe(1);
    await screen.getByRole("button", "Expand all files", { exact: true }).tap();

    const scroll = (position: number | null = null) =>
      browser.evaluate((position: number | null): { top: number; end: number } | null => {
        const view = document.querySelector<HTMLElement>(".diff-render-surface");
        if (!view) return null;
        if (position !== null) view.scrollTop = position;
        return { top: view.scrollTop, end: view.scrollHeight - view.clientHeight };
      }, position);
    await screen.getByRole("button", "Collapse 00-start.txt").waitFor();
    await expect
      .poll(async () => {
        await scroll(100_000);
        return browser.evaluate(() =>
          [...document.querySelectorAll("diffs-container")].some((item) =>
            item.shadowRoot?.querySelector('[data-line="200"][data-line-type="change-addition"]'),
          ),
        );
      })
      .toBe(true);
    const saved = (await scroll())!.top;
    if (saved < 6_000) throw new Error(`The end of the long comparison was not reached: ${saved}`);

    await screen.getByRole("button", "Diff scope: Changes").tap();
    await screen.getByRole("menuitemradio", "Uncommitted", { exact: true }).tap();
    await screen.getByRole("button", "Expand 00-start.txt").waitFor();
    await screen.getByRole("button", "Diff scope: Uncommitted").tap();
    await screen.getByRole("menuitemradio", "Changes", { exact: true }).tap();
    await browser.locator("html[data-changes-patch-held]").waitFor({ state: "attached" });
    await screen.getByRole("button", "Collapse 00-start.txt").waitFor();
    const loading = await scroll();
    if (!loading || loading.end >= saved || loading.top !== 0) {
      throw new Error(
        `The restored position ${saved} was not still pending: ${JSON.stringify(loading)}`,
      );
    }
    const point = await browser.evaluate(() => {
      const bounds = document.querySelector(".diff-render-surface")!.getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    });
    const reading = 500;
    await browser.mouse.move(point.x, point.y);
    await browser.mouse.wheel(0, reading);
    await expect.poll(async () => (await scroll())?.top).toBe(reading);

    await browser.evaluate(() => {
      window.releaseChangesPatches();
      return null;
    });
    await expect.poll(async () => (await scroll())?.end ?? 0).toBeGreaterThanOrEqual(saved);
    await screen.getByRole("button", "Refresh diff", { exact: true }).waitFor();
    await app.screenshot("comparison-after-later-patches-loaded");
    expect((await scroll())?.top === reading).toBe(true);
  },
);
