import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { environmentId, makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const linkEnvironments = Effect.fn("scenario.linkEnvironments")(function* (
  primaryOrigin: string,
  secondOrigin: string,
) {
  const primary = yield* rpcClient(T3_HOME, primaryOrigin);
  const pairing = yield* makeState(SECOND_HOME).cli(["auth", "pairing", "create", "--json"]);
  const { credential } = yield* decodePairing(pairing.stdout);
  yield* primary["peerLinks.link"]({
    url: secondOrigin,
    pairingCode: credential,
    access: "approval-required",
  });
}, Effect.scoped);

const rename = Effect.fn("scenario.rename")(
  function* (origin: string, threadId: string, title: string) {
    const client = yield* rpcClient(SECOND_HOME, origin);
    const random = yield* SecureRandom.SecureRandom;
    yield* client["orchestration.dispatchCommand"]({
      type: "thread.metadata.update",
      commandId: CommandId.make(yield* random.uuidV4()),
      threadId: ThreadId.make(threadId),
      title,
    });
  },
  Effect.scoped,
  Effect.provide(NodeCrypto.layer),
);

test(
  "A sent mention shows the new title of a thread renamed on a linked machine",
  WEB,
  async ({ t3, app, screen }) => {
    const origin = app.baseUrl ?? "";
    const project = await t3.project("primary");
    const current = await t3.thread({ project, title: "Current work", messages: ["first"] });
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      await runPromise(linkEnvironments(origin, host));
      const second = makeState(SECOND_HOME).state;
      const target = await second.thread({
        project: await second.project("linked"),
        title: "Draft plan",
        messages: ["first"],
      });

      // The @ picker lists the threads of the environments this client is connected to.
      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      const moreActions = screen.getByRole("button", "More actions for Scenario");
      await moreActions.waitFor({ timeout: 60_000 });

      await t3.open(current);
      const composer = screen.getByRole("textbox");
      await composer.pressSequentially("Compare with @Draft");
      await screen.getByRole("option", "Draft plan", { exact: false }).tap();
      await screen.getByRole("button", "Submit message").tap();
      await screen.getByRole("link", "Thread, Draft plan").waitFor({ timeout: 60_000 });
      await app.screenshot("sent-mention");

      // From here only the link between the two servers reaches the thread.
      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await moreActions.tap();
      await screen.getByRole("menuitem", "Remove from this device…").tap();
      await screen.getByRole("button", "Confirm").tap();
      await moreActions.waitFor({ state: "hidden", timeout: 30_000 });
      await runPromise(rename(host, target.threadId, "Release plan"));

      const via = await runPromise(environmentId(origin));
      const linked = await runPromise(environmentId(host));
      await t3.open(`/linked/${via}/${linked}/${target.threadId}`);
      await screen.getByText("Release plan").first().waitFor({ timeout: 30_000 });
      await app.screenshot("title-read-over-the-link");

      await t3.open(current);
      await screen.getByRole("link", /^Thread, /).waitFor({ timeout: 60_000 });
      try {
        await expect(screen.getByRole("link", "Thread, Release plan")).toBeVisible({
          timeout: 15_000,
        });
      } finally {
        await app.screenshot("mention-after-rename");
      }
    } finally {
      await server.stop();
    }
  },
);
