/// <reference lib="dom" />
import * as NodeSqlite from "node:sqlite";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

type Row = Record<string, string | number | null>;

const THREADS = "orchestration_v2_projection_threads";
const MESSAGES = "orchestration_v2_projection_messages";

test(
  "Wrapped counts prompts sent through OpenCode as OpenCode, whatever the model",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const { threadId } = await t3.thread({ project, title: "Plan", messages: ["Start"] });
    const databasePath = await runPromise(
      Effect.map(Path.Path, (path) => path.join(T3_HOME, "userdata", "statev2.sqlite")),
    );
    using db = new NodeSqlite.DatabaseSync(databasePath, { timeout: 10_000 });
    const first = (table: string, where = "1") =>
      db
        .prepare(`SELECT * FROM ${table} WHERE thread_id = ? AND ${where} LIMIT 1`)
        .get(threadId) as Row;
    const insert = (table: string, row: Row, payload: Record<string, unknown>) => {
      const values = {
        ...row,
        payload_json: JSON.stringify({ ...JSON.parse(String(row.payload_json)), ...payload }),
      };
      const columns = Object.keys(values);
      db.prepare(
        `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      ).run(...Object.values(values));
    };
    const thread = first(THREADS);
    const message = first(MESSAGES, "role = 'user'");

    // Older threads have no stored runs, so Wrapped reads the thread's own provider and model.
    db.exec("BEGIN");
    for (const model of [
      "opencode-go/deepseek-v4.1-flash",
      "opencode/muse-spark-1.3-contributor-free",
    ]) {
      const id = `${threadId}:${model}`;
      insert(
        THREADS,
        { ...thread, thread_id: id, default_provider: "opencode" },
        { id, providerInstanceId: "opencode", modelSelection: { instanceId: "opencode", model } },
      );
      for (let index = 0; index < 90; index += 1) {
        const day = String(1 + (index % 28)).padStart(2, "0");
        const createdAt = `2026-${["08", "09", "10"][index % 3]}-${day}T12:00:00.000Z`;
        const messageId = `${id}:${index}`;
        insert(
          MESSAGES,
          {
            ...message,
            message_id: messageId,
            thread_id: id,
            run_id: null,
            created_at: createdAt,
            updated_at: createdAt,
          },
          {
            id: messageId,
            threadId: id,
            runId: null,
            createdBy: "user",
            creationSource: "web",
            createdAt,
            updatedAt: createdAt,
          },
        );
      }
    }
    db.exec("COMMIT");

    await t3.open("/wrapped");
    await screen.getByRole("button", "Start", { exact: true }).tap({ timeout: 60_000 });
    const slide = () =>
      browser.evaluate(
        () => document.querySelector("[data-slide]")?.getAttribute("data-slide") ?? null,
      );
    await expect.poll(slide).toBeTruthy();
    for (let at = await slide(); at !== "families"; at = await slide()) {
      expect(at).not.toBe("finale");
      await browser.keyboard.press("ArrowRight");
      await expect.poll(slide).not.toBe(at);
    }
    await browser.keyboard.press("Space");
    const text = () =>
      browser.evaluate(() => document.querySelector("[data-slide]")?.textContent ?? "");
    await expect.poll(text).toContain("OpenCode");
    await app.screenshot("providers");
    expect(await text()).not.toContain("Muse Code");
  },
);
