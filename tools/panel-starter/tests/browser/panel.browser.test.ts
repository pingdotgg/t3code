// Drives the production build in headless Chrome with no backend: a local static server for
// dist/, every other request blocked, and Conn's host simulated with its own JavaScript.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";

import { panel } from "@/panel";

import { hostPanelCallJs, hostToolCallJs, LIGHT_THEME, THREAD_CONTEXT } from "../host-sim";

const dist = NodePath.join(import.meta.dir, "../../dist");
const executablePath =
  process.env.CONN_PANEL_BROWSER ??
  process.env.AGENT_BROWSER_EXECUTABLE_PATH ??
  process.env.CHROME_PATH;

if (!NodeFS.existsSync(NodePath.join(dist, "index.html"))) {
  throw new Error("Run `bun run build` before the browser tests.");
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const resolved = NodePath.join(dist, path === "/" ? "index.html" : path);
    if (!resolved.startsWith(dist + NodePath.sep))
      return new Response("Forbidden", { status: 403 });
    const file = Bun.file(resolved);
    return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
  },
});
const origin = `http://127.0.0.1:${server.port}`;

let browser: Browser;
const offOrigin: string[] = [];

beforeAll(async () => {
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
});

afterAll(async () => {
  await browser?.close();
  server.stop(true);
});

async function openPanel(search = "", beforeBoot: string[] = []): Promise<Page> {
  const page = await browser.newPage();
  await page.route("**/*", (route) => {
    if (route.request().url().startsWith(origin)) return route.continue();
    offOrigin.push(route.request().url());
    return route.abort();
  });
  for (const script of beforeBoot) await page.addInitScript(script);
  await page.goto(`${origin}/${search}`);
  return page;
}

describe("starter panel in a browser", () => {
  test("standalone: the UI adds notes offline and shows validation errors", async () => {
    const page = await openPanel();
    await expect(page.getByTestId("mode").textContent()).resolves.toBe("Standalone");
    await expect(page.getByTestId("owner-key").textContent()).resolves.toBe("standalone");

    await page.getByRole("button", { name: "Add note" }).click();
    await expect(page.getByRole("alert").textContent()).resolves.toBe(
      "add_note.text must not be empty",
    );

    await expect(page.getByRole("heading").textContent()).resolves.toBe(panel.definition.name);
    await page.getByLabel("Note", { exact: true }).fill("  \n ");
    await page.getByRole("button", { name: "Add note" }).click();
    await expect(page.getByRole("alert").textContent()).resolves.toBe(
      "add_note.text must not be blank",
    );

    await page.getByLabel("Note", { exact: true }).fill("🙂".repeat(3));
    await expect(page.getByTestId("count").textContent()).resolves.toBe("3/280");
    await page.getByLabel("Note", { exact: true }).fill("Ship the starter");
    await page.getByLabel("Tone").selectOption("success");
    await page.getByRole("button", { name: "Add note" }).click();
    const note = page.getByRole("listitem");
    await expect(note.textContent()).resolves.toBe("Ship the starter");
    await expect(note.getAttribute("data-tone")).resolves.toBe("success");
    await expect(page.getByRole("alert").count()).resolves.toBe(0);
    await page.close();
  });

  test("embedded: queued host theme and context apply before first paint", async () => {
    const page = await openPanel("", [
      hostPanelCallJs("theme", LIGHT_THEME),
      hostPanelCallJs("context", THREAD_CONTEXT),
    ]);
    await expect(page.getByTestId("mode").textContent()).resolves.toBe("Embedded in Conn");
    await expect(page.getByTestId("owner-key").textContent()).resolves.toBe(
      THREAD_CONTEXT.ownerKey,
    );
    await expect(page.getByTestId("appearance").textContent()).resolves.toBe("light");
    const colours = await page.evaluate(() => ({
      appearance: document.documentElement.dataset.appearance,
      background: getComputedStyle(document.body).backgroundColor,
      button: getComputedStyle(document.querySelector("button")!).backgroundColor,
    }));
    expect(colours).toEqual({
      appearance: "light",
      background: "rgb(250, 250, 250)",
      button: "rgb(29, 78, 216)",
    });
    await page.close();
  });

  test("embedded: an agent tool call and the UI share one handler and one list", async () => {
    const page = await openPanel("?ownerKey=env-1%3Athread-42&threadId=thread-42");
    await page.getByLabel("Note", { exact: true }).fill("From the UI");
    await page.getByRole("button", { name: "Add note" }).click();

    const result = await page.evaluate(
      hostToolCallJs("add_note", { text: "From an agent", tone: "warning" }),
    );
    expect(result).toEqual({
      note: { id: 2, text: "From an agent", tone: "warning" },
      ownerKey: "env-1:thread-42",
      count: 2,
    });
    await expect(page.getByRole("listitem").allTextContents()).resolves.toEqual([
      "From the UI",
      "From an agent",
    ]);

    await expect(
      page.evaluate(hostToolCallJs("add_note", { text: "x", tone: "loud" })),
    ).rejects.toThrow('add_note.tone must be one of "info", "success", "warning"');
    await expect(page.evaluate(hostToolCallJs("remove_note", {}))).rejects.toThrow(
      'Unknown tool "remove_note"',
    );

    await page.evaluate(
      hostPanelCallJs("context", { ownerKey: "env-1:thread-43", threadId: "thread-43" }),
    );
    await expect(page.getByRole("listitem").count()).resolves.toBe(0);
    await page.close();
  });

  test("made no request outside the local panel origin", () => {
    expect(offOrigin).toEqual([]);
  });
});
