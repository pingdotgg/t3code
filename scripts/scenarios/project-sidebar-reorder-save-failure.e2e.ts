import * as NodeSqlite from "node:sqlite";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "A failed folder reorder leaves the saved order available for retry",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Reorder recovery");
    const c = await t3.thread({ project, title: "Recovery C", messages: ["Oldest"] });
    const b = await t3.thread({ project, title: "Recovery B", messages: ["Middle"] });
    const a = await t3.thread({ project, title: "Recovery A", messages: ["Newest"] });

    await t3.open(c);
    const path = new URL(await browser.url()).pathname;
    const rows = browser.locator('[data-testid="sidebar-row-folder"]');
    const rowC = browser.locator(
      `[data-testid="sidebar-row-folder"][data-sidebar-row$="${c.threadId}"]`,
    );
    await rowC.getByRole("button", "Pin thread").waitFor();
    const namesById = new Map([
      [a.threadId, "A"],
      [b.threadId, "B"],
      [c.threadId, "C"],
    ]);
    const readOrder = async () =>
      Promise.all(
        (await rows.all()).map(async (row) => {
          const key = await row.getAttribute("data-sidebar-row");
          return [...namesById].find(([id]) => key?.endsWith(`:${id}`))?.[1];
        }),
      );
    expect(await readOrder()).toEqual(["A", "B", "C"]);
    const moveCUp = async () => {
      await rowC.focus();
      await browser.keyboard.press("Shift+F10");
      const moveUp = screen.getByRole("menuitem", "Move up", { exact: true });
      await moveUp.focus();
      await browser.keyboard.press("Enter");
    };

    // A may commit. Fail the next write in the original plan (C), or a plan that only writes B.
    const database = await runPromise(
      Effect.map(Path.Path, (path) => path.join(T3_HOME, "userdata", "statev2.sqlite")),
    );
    using db = new NodeSqlite.DatabaseSync(database, { timeout: 5000 });
    db.exec(`
      CREATE TRIGGER reject_recovery_reorder
      BEFORE UPDATE OF payload_json ON orchestration_v2_projection_threads
      WHEN NEW.thread_id IN ('${b.threadId}', '${c.threadId}')
        AND json_extract(NEW.payload_json, '$.activeOrderKey')
          IS NOT json_extract(OLD.payload_json, '$.activeOrderKey')
      BEGIN
        SELECT RAISE(ABORT, 'Injected reorder failure');
      END;
    `);
    const afterFailure = await (async () => {
      try {
        await moveCUp();
        await expect(screen.getByText("Failed to reorder active threads")).toBeVisible();
        await app.open(path);
        await rowC.getByRole("button", "Pin thread").waitFor();
        await app.screenshot("after-save-failure-and-reload");
        return await readOrder();
      } finally {
        db.exec("DROP TRIGGER reject_recovery_reorder");
      }
    })();

    await moveCUp();
    const retryIndex = afterFailure.indexOf("C") - 1;
    await expect(rows.nth(retryIndex)).toHaveAttribute("data-sidebar-row", new RegExp(c.threadId));
    await app.open(path);
    await rowC.getByRole("button", "Pin thread").waitFor();
    await app.screenshot("after-retry-and-reload");
    expect({ afterFailure, afterRetry: await readOrder() }).toEqual({
      afterFailure: ["A", "B", "C"],
      afterRetry: ["A", "C", "B"],
    });
  },
);
