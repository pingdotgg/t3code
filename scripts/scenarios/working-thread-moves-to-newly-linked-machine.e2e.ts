import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const repository = {
  ".git/config": '[remote "origin"]\nurl = https://example.com/team/repo.git\n',
};

test(
  "A working thread moves to a machine linked while the picker is open",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const source = await t3.project("Source checkout", repository);
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host } = await server.ready;
      // Another scenario may have left a link on this server.
      await runPromise(
        Effect.gen(function* () {
          const primary = yield* rpcClient(T3_HOME, origin);
          const { links } = yield* primary["peerLinks.names"]({});
          yield* Effect.forEach(links, ({ environmentId }) =>
            primary["peerLinks.unlink"]({ environmentId }),
          );
        }).pipe(Effect.scoped),
      );
      const remote = makeState(SECOND_HOME);
      const destination = await remote.state.project("Destination checkout", repository);
      await runPromise(
        run("git", ["fetch", "-u", source, "+main:main"], { cwd: destination }).pipe(Effect.asVoid),
      );
      const thread = await t3.thread({
        project: source,
        title: "Still working",
        messages: ["Start"],
        model: "question",
      });
      await t3.open(thread);
      await browser.locator("[data-thread-item]").filter({ hasText: "Still working" }).waitFor();
      await browser.evaluate((title) => {
        const row = Array.from(document.querySelectorAll("[data-thread-item]")).find((element) =>
          element.textContent?.includes(title),
        );
        const target = row!.querySelector("[data-testid='sidebar-row-card']") ?? row!;
        const box = target.getBoundingClientRect();
        target.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: box.left + 40,
            clientY: box.top + 10,
          }),
        );
        return null;
      }, "Still working");
      await screen.getByText("Continue on another machine…").tap();
      await screen.getByText(/^This machine has no linked machines/).waitFor();
      await app.screenshot("picker-before-link");

      // Another client links the machines. Nothing tells this one.
      await runPromise(
        Effect.gen(function* () {
          const primary = yield* rpcClient(T3_HOME, origin);
          const pairing = yield* remote.cli(["auth", "pairing", "create", "--json"]);
          const { credential } = yield* decodePairing(pairing.stdout);
          yield* primary["peerLinks.link"]({
            url: host,
            pairingCode: credential,
            access: "full-access",
          });
        }).pipe(Effect.scoped),
      );
      const move = screen.getByRole("button", /^Move to /);
      await expect(move).toBeEnabled();
      await app.screenshot("picker-after-link");
      await move.tap();
      await expect(screen.getByText(/^Moves to .+ when done$/).first()).toBeVisible();
      await app.screenshot("move-waits");

      await screen.getByText("Strict schemas (Recommended)").tap();
      await screen.getByRole("button", "Submit", { exact: true }).tap();
      await screen.getByText("Thread moved", { exact: true }).waitFor();
      await app.screenshot("moved");
      const moved = await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(SECOND_HOME, host);
          const item = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
          return item._tag === "Some" && item.value.kind === "snapshot"
            ? item.value.snapshot.threads.map(({ title }) => title)
            : [];
        }).pipe(Effect.scoped),
      );
      expect(moved).toContain("Still working");
    } finally {
      await server.stop();
    }
  },
);
