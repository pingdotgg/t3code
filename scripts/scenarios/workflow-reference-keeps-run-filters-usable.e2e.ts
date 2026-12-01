/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Exit, Schedule, Schema, Scope } from "effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Run filters are usable when the run list is shown beside a reference",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const scope = Scope.makeUnsafe();
    await using _ = { [Symbol.asyncDispose]: () => runPromise(Scope.close(scope, Exit.void)) };
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const draft = { project, title: "Report notes", messages: [] };
        const pending = (error: string) => error.includes("Model multi-turn is not advertised");
        const start = Effect.tryPromise({ try: () => t3.thread(draft), catch: String });
        const retry = { schedule: Schedule.spaced("500 millis"), times: 20, while: pending };
        const thread = yield* Effect.retry(start, retry);
        const encodeId = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
        const threadId = yield* encodeId(thread.threadId);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        const remove = fs.remove(path.join(directory, "referenced-report.ts"), { force: true });
        yield* Effect.addFinalizer(() => Effect.orDie(remove));
        yield* fs.writeFileString(
          path.join(directory, "referenced-report.ts"),
          `export default T3.workflow("referenced-report", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () {
            yield* T3.title("Linked report");
            yield* T3.subject({ threadId: ${threadId} });
          }));`,
        );
        const { workflowsEnabled } = yield* client["server.getSettings"]({});
        const restore = client["server.updateSettings"]({ patch: { workflowsEnabled } });
        yield* Effect.addFinalizer(() => Effect.asVoid(Effect.orDie(restore)));
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli(["workflow", "start", "referenced-report", "--key", "one"]);
      }).pipe(Scope.provide(scope)),
    );

    await browser.setViewport({ width: 1280, height: 800 });
    await t3.open("/workflows");
    const sidebar = screen.getByRole("button", "Toggle main sidebar", { exact: true });
    await sidebar.waitFor();
    if (
      await browser.evaluate(
        () =>
          document.querySelector("[data-sidebar-state]")?.getAttribute("data-sidebar-state") ===
          "collapsed",
      )
    )
      await sidebar.tap();

    const run = screen.getByRole("article", "Linked report");
    await run.getByRole("button", "thread", { exact: true }).tap();
    await screen.getByRole("complementary", "Beside the run").waitFor();
    await app.screenshot("run-with-reference-and-sidebar");

    expect(
      await browser.evaluate(() => {
        const filters = document.querySelector('[aria-label="Which runs"]');
        if (!filters?.getClientRects().length) return [];
        return [...filters.querySelectorAll("button")].flatMap((button) => {
          const label = document.createRange();
          label.selectNodeContents(button);
          return [...label.getClientRects()].some(({ left, right, top, height }) =>
            [left + 1, right - 1].some(
              (x) => !button.contains(document.elementFromPoint(x, top + height / 2)),
            ),
          )
            ? [button.textContent?.trim()]
            : [];
        });
      }),
    ).toEqual([]);
  },
);
