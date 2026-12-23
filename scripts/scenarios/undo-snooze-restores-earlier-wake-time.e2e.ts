/// <reference lib="dom" />
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Undoing a snooze returns an already snoozed thread to its earlier wake time",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const snoozed = await t3.thread({ project, title: "Snoozed for a week", messages: ["Start"] });
    const awake = await t3.thread({ project, title: "Awake", messages: ["Start"] });

    const withClient = <A, E>(
      use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E>,
    ) => runPromise(rpcClient(T3_HOME, app.baseUrl ?? "").pipe(Effect.flatMap(use), Effect.scoped));
    const nextWeek = await withClient((client) =>
      Effect.gen(function* () {
        const snoozedUntil = DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 7 }));
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.snooze",
          commandId: CommandId.make(`scenario:snooze:${snoozed.threadId}`),
          threadId: ThreadId.make(snoozed.threadId),
          snoozedUntil,
        });
        return snoozedUntil;
      }),
    );

    await browser.addInitScript(() => {
      localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");
    });
    await t3.open(awake);
    const rowSelector = `[data-sidebar-row$=":${snoozed.threadId}"]`;
    const row = browser.locator(rowSelector);
    await row.waitFor();
    // The first modifier click selects the open thread too.
    await browser.keyboard.down("ControlOrMeta");
    await row.tap();
    await browser.keyboard.up("ControlOrMeta");
    await browser.evaluate((selector) => {
      const element = document.querySelector(selector)!;
      const { x, y } = element.getBoundingClientRect();
      element.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: x + 40,
          clientY: y + 10,
        }),
      );
      return null;
    }, rowSelector);
    await screen.getByRole("menuitem", "Snooze (2)", { exact: true }).hover();
    await screen.getByRole("menuitem", /^In 1 hour/).tap();
    await screen.getByRole("button", /undo/i).tap();
    // Spoken once the server has answered for both threads.
    await screen.getByText("Undid snooze of 2 threads").waitFor({ state: "attached" });

    await app.screenshot("wake-times-after-undo");
    const [restored, woken] = await withClient((client) =>
      Effect.forEach([snoozed, awake], ({ threadId }) =>
        client["orchestration.getThreadProjection"]({ threadId: ThreadId.make(threadId) }).pipe(
          Effect.map(
            ({ thread }) => thread.snoozedUntil && DateTime.formatIso(thread.snoozedUntil),
          ),
        ),
      ),
    );
    expect({ snoozed: restored, awake: woken }).toEqual({ snoozed: nextWeek, awake: null });
  },
);
