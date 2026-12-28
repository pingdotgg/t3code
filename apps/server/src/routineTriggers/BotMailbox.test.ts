// oxlint-disable-next-line effecttsgo/node-builtin-import -- a throwaway RSA key and JWT check.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotMailbox from "./BotMailbox.ts";
import type { MailboxMessage } from "./RoutineEventRouter.ts";
import * as RoutineEventRouter from "./RoutineEventRouter.ts";

const mail = (id: string): MailboxMessage => ({
  id,
  from: "ada@acme.com",
  subject: `Invoice ${id}`,
  snippet: "",
  fromSelf: false,
  fromBot: false,
});

it.effect(
  "polls each bot with a mail routine from where it left off, never replaying old mail",
  () =>
    Effect.gen(function* () {
      const routed: Array<[string, string]> = [];
      const inbox: Array<MailboxMessage> = [];
      let history = 10;
      const polls: Array<string> = [];
      const source: BotMailbox.MailboxSource = {
        start: Effect.sync(() => String(history)),
        poll: (cursor) =>
          Effect.sync(() => {
            polls.push(cursor);
            const messages = inbox.splice(0);
            history += messages.length;
            return { messages, cursor: String(history) };
          }),
      };
      const tasks = [
        { id: "t1", enabled: true, schedule: { type: "gmail_received", botId: "bot-1" } },
        { id: "t2", enabled: false, schedule: { type: "gmail_received", botId: "bot-2" } },
        { id: "t3", enabled: true, schedule: { type: "gmail_received", botId: "bot-3" } },
      ] as unknown as ReadonlyArray<ScheduledTask>;
      const layer = BotMailbox.layerPoller.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.succeed({ tasks } as never),
            }),
            Layer.succeed(RoutineEventRouter.RoutineEventRouter, {
              slackMessage: () => Effect.void,
              mailReceived: (botId, message) =>
                Effect.sync(() => void routed.push([botId, message.id])),
            }),
            Layer.succeed(BotMailbox.BotMailboxes, {
              forBot: (botId) =>
                Effect.succeed(botId === "bot-1" ? Option.some(source) : Option.none()),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const poller = yield* BotMailbox.MailboxPoller;
        inbox.push(mail("old"));
        yield* poller.pollOnce;
        assert.deepEqual(routed, []);
        inbox.splice(0);
        inbox.push(mail("m1"), mail("m2"));
        yield* poller.pollOnce;
        yield* poller.pollOnce;
        assert.deepEqual(routed, [
          ["bot-1", "m1"],
          ["bot-1", "m2"],
        ]);
        assert.deepEqual(polls, ["10", "12"]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("reads a Gmail message's sender, subject and whether a bot or the mailbox sent it", () => {
  const message = (headers: Record<string, string>, labelIds: Array<string> = ["INBOX"]) => ({
    id: "g1",
    snippet: "Hello there",
    labelIds,
    payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) },
  });
  assert.deepEqual(
    BotMailbox.mailboxMessageOf(
      message({ From: "Ada <ada@acme.com>", Subject: "Invoice" }),
      "bot@acme.com",
    ),
    {
      id: "g1",
      from: "Ada <ada@acme.com>",
      subject: "Invoice",
      snippet: "Hello there",
      fromSelf: false,
      fromBot: false,
    },
  );
  assert.isTrue(
    BotMailbox.mailboxMessageOf(message({ From: "Bot <BOT@acme.com>" }), "bot@acme.com").fromSelf,
  );
  assert.isTrue(
    BotMailbox.mailboxMessageOf(message({ From: "x@y.com" }, ["SENT"]), "bot@acme.com").fromSelf,
  );
  for (const headers of [
    { From: "ci@y.com", "Auto-Submitted": "auto-generated" },
    { From: "news@y.com", "List-Id": "<news.y.com>" },
    { From: "no-reply@y.com" },
  ])
    assert.isTrue(BotMailbox.mailboxMessageOf(message(headers), "bot@acme.com").fromBot);
});

it.effect("the Gmail source signs in by delegation and reads new inbox mail from history", () =>
  Effect.gen(function* () {
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const requests: Array<{ url: string; auth: string | undefined; form: string }> = [];
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    const http = HttpClient.make((request) =>
      Effect.try({
        try: () => {
          const body = request.body;
          const form = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "";
          requests.push({ url: request.url, auth: request.headers["authorization"], form });
          const url = new URL(request.url);
          const reply =
            url.hostname === "oauth2.googleapis.com"
              ? json({ access_token: "ya29.token", expires_in: 3600 })
              : url.pathname.endsWith("/profile")
                ? json({ historyId: "100" })
                : url.pathname.endsWith("/history")
                  ? url.searchParams.get("startHistoryId") === "1"
                    ? json({ error: "gone" }, 404)
                    : json({
                        historyId: "105",
                        history: [
                          { messagesAdded: [{ message: { id: "m1" } }] },
                          { messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] },
                        ],
                      })
                  : json({
                      id: url.pathname.split("/").at(-1),
                      snippet: "hi",
                      labelIds: ["INBOX"],
                      payload: {
                        headers: [
                          { name: "From", value: "ada@acme.com" },
                          { name: "Subject", value: "Q" },
                        ],
                      },
                    });
          return HttpClientResponse.fromWeb(request, reply);
        },
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      }),
    );
    const source = BotMailbox.makeGmailSource(
      {
        mailbox: "bot@acme.com",
        clientEmail: "svc@project.iam.gserviceaccount.com",
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      },
      http,
    );
    assert.equal(yield* source.start, "100");
    const polled = yield* source.poll("100");
    assert.deepEqual(
      polled.messages.map((message) => message.id),
      ["m1", "m2"],
    );
    assert.equal(polled.cursor, "105");
    const expired = yield* source.poll("1").pipe(Effect.flip);
    assert.equal(expired.reason, "cursor_expired");

    // One token exchange, a JWT the service account signed for the bot's mailbox.
    const exchanges = requests.filter((request) => request.url.includes("oauth2"));
    assert.lengthOf(exchanges, 1);
    const assertion = new URLSearchParams(exchanges[0]!.form).get("assertion")!;
    const [header, claims, signature] = assertion.split(".");
    assert.isTrue(
      NodeCrypto.createVerify("RSA-SHA256")
        .update(`${header}.${claims}`)
        .verify(publicKey, Buffer.from(signature!, "base64url")),
    );
    assert.deepInclude(JSON.parse(Buffer.from(claims!, "base64url").toString()), {
      iss: "svc@project.iam.gserviceaccount.com",
      sub: "bot@acme.com",
      scope: "https://www.googleapis.com/auth/gmail.readonly",
    });
    assert.isTrue(
      requests
        .filter((request) => request.url.includes("gmail"))
        .every((request) => request.auth === "Bearer ya29.token"),
    );
  }),
);
