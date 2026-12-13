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
  ".git/config": '[remote "origin"]\nurl = https://github.com/acme/scenario.git\n',
};

test("A move can choose between projects on a linked machine", WEB, async ({ t3, app, screen }) => {
  const source = await t3.project("Source checkout", repository);
  const origin = app.baseUrl ?? "";
  const server = startSecondServer(origin);
  try {
    const { host } = await server.ready;
    const remote = makeState(SECOND_HOME);
    const first = await remote.state.project("First checkout", repository);
    const second = await remote.state.project("Second checkout", repository);
    await runPromise(
      Effect.gen(function* () {
        const localOrigin = `${source}-origin.git`;
        yield* run("git", ["clone", "--bare", source, localOrigin]);
        for (const cwd of [source, first, second]) {
          yield* run(
            "git",
            ["config", `url.${localOrigin}.insteadOf`, "https://github.com/acme/scenario.git"],
            { cwd },
          );
        }
        yield* run("git", ["fetch", "-u", source, "+main:main"], { cwd: second });
        const primary = yield* rpcClient(T3_HOME, origin);
        const destination = yield* rpcClient(SECOND_HOME, host);
        for (const client of [primary, destination]) {
          yield* client["server.updateSettings"]({
            patch: { defaultThreadEnvMode: "local" },
          });
        }
        const pairing = yield* remote.cli(["auth", "pairing", "create", "--json"]);
        const { credential } = yield* decodePairing(pairing.stdout);
        yield* primary["peerLinks.link"]({
          url: host,
          pairingCode: credential,
          access: "full-access",
        });
      }).pipe(Effect.scoped),
    );

    const thread = await t3.thread({
      project: source,
      title: "Ready to move",
      messages: ["Start"],
    });
    await t3.open(thread);
    await screen
      .getByRole("button", /Thread actions for Ready to move|Ready to move 的会话操作/)
      .tap();
    await screen.getByRole("menuitem", /Continue on another machine…|在另一台机器继续…/).tap();
    await screen.getByText(/Several projects there have this repository/).waitFor();
    await app.screenshot("move-destination-project");
    await expect(screen.getByRole("combobox", /Choose a project|选择项目/)).toBeVisible();
    await screen.getByRole("combobox", /Choose a project|选择项目/).tap();
    await expect(screen.getByRole("option", /^First checkout/)).toBeVisible();
    await screen.getByRole("option", /^Second checkout/).tap();
    await screen.getByRole("button", /^(Move to |移至 )/).tap();
    await screen.getByText(/^(This thread continues on |此会话已在 )/).waitFor();
    await runPromise(
      Effect.gen(function* () {
        const destination = yield* rpcClient(SECOND_HOME, host);
        const item = yield* destination["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
        if (item._tag !== "Some" || item.value.kind !== "snapshot") throw Error("No snapshot");
        const { projects, threads } = item.value.snapshot;
        const moved = threads.find(({ title }) => title === "Ready to move");
        expect(projects.find(({ id }) => id === moved?.projectId)?.workspaceRoot).toBe(second);
      }).pipe(Effect.scoped),
    );
  } finally {
    await server.stop();
  }
});
