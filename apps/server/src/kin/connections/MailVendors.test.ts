import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { type FakeMail, fileStore, makeFakeMail } from "./FakeMail.ts";
import { MAIL_TOOL, type MailActivity, type Mailbox, type MailProvider } from "./MailProvider.ts";
import type { KinGatewayError } from "./McpGateway.ts";
import { MAIL_PROVIDERS } from "./mailProviders.ts";

/**
 * One table of cases, run through the fake mailbox against every mail vendor's mapping. A new
 * vendor passes this table before Kin offers it.
 */
const OWNER = "rhea+mail@invented-co.example";
const BILLING = "billing@invented-co.example";
const CLIENT = "Ana Client <ana@client.example>";
const NOW = Date.parse("2026-11-16T09:00:00Z");
const HOUR = 60 * 60 * 1000;
const mailbox: Mailbox = { account: OWNER, addresses: [OWNER, BILLING] };

const originalLink = (provider: MailProvider, message: { threadId: string; id: string }) =>
  provider.preset === "google"
    ? `https://mail.google.com/mail/?authuser=rhea%2Bmail%40invented-co.example#all/${message.threadId}`
    : `https://outlook.office.com/mail/inbox/id/${message.id}`;

type Run = {
  readonly provider: MailProvider;
  readonly fake: FakeMail;
  readonly http: HttpClient.HttpClient;
  readonly token: string;
  readonly omitLinkId: () => void;
  readonly requests: ReadonlyArray<URL>;
  readonly call: (
    tool: string,
    args?: Record<string, unknown>,
  ) => Effect.Effect<any, KinGatewayError>;
};

// What a vendor could send on an event though Dates never asks: none of it may come through.
const UNASKED = {
  description: "Private trip notes",
  body: { contentType: "html", content: "Private trip notes" },
  bodyPreview: "Private trip notes",
  location: { displayName: "Private trip location" },
  attendees: [{ email: "zoya@tidewater.example" }],
  organizer: { email: "meera@tidewater.example" },
  hangoutLink: "https://meet.google.com/abc-defg-hij",
  conferenceData: { entryPoints: [{ uri: "https://meet.google.com/abc-defg-hij" }] },
  onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/meetup-join/trip" },
  attachments: [{ fileUrl: "https://drive.google.com/file/d/trip" }],
  calendarId: "primary",
  etag: '"3181161784712000"',
};

const harness = (provider: MailProvider) => {
  const fake = makeFakeMail();
  fake.addAccount({
    provider: provider.preset as "google" | "microsoft",
    address: OWNER,
    name: "Invented Co",
    aliases: [BILLING],
  });
  let omitLinkId = false;
  const handle = fake.handle(() => Promise.reject(new Error("Nothing outside the fake.")));
  const requests: Array<URL> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push(new URL(url));
    // Also exercise Kin's cancellation filter when Google sends a cancelled event.
    if (url.searchParams.has("fields")) {
      url.searchParams.set("showDeleted", "true");
      url.searchParams.set("maxResults", "100");
    }
    const response = await handle(new Request(url, request));
    const agenda =
      url.searchParams.has("fields") ||
      url.searchParams.get("$select")?.includes("originalStartTimeZone");
    if (agenda && response.ok) {
      const page = (await response.json()) as Record<string, Array<object> | undefined>;
      for (const key of ["items", "value"])
        page[key] = page[key]?.map((event) => ({ ...UNASKED, ...event }));
      return Response.json(page);
    }
    if (!omitLinkId || !response.ok) return response;
    const body = (await response.json()) as {
      messages?: Array<Record<string, unknown>>;
      value?: Array<Record<string, unknown>>;
    };
    for (const message of body.messages ?? body.value ?? [])
      delete message[provider.preset === "google" ? "threadId" : "id"];
    return Response.json(body);
  };
  const layer = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );
  return {
    fake,
    layer,
    requests,
    omitLinkId: () => {
      omitLinkId = true;
    },
  };
};

const run = (provider: MailProvider, body: (run: Run) => Effect.Effect<void, KinGatewayError>) => {
  const { fake, layer, omitLinkId, requests } = harness(provider);
  return Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const token = `fake-at.1.${OWNER}`;
    const call = (tool: string, args: Record<string, unknown> = {}) =>
      provider
        .call(http, token, mailbox, tool, args, NOW)
        .pipe(
          Effect.map((result) => JSON.parse((result.content[0] as { readonly text: string }).text)),
        );
    yield* body({ provider, fake, http, token, call, omitLinkId, requests });
  }).pipe(Effect.provide(layer));
};

const reply = (to: string, inReplyTo: string | null, body: string) =>
  [
    `From: ${BILLING}`,
    `To: ${to}`,
    "Subject: Re: Quote Q-7",
    ...(inReplyTo === null ? [] : [`In-Reply-To: ${inReplyTo}`]),
    "",
    body,
  ].join("\r\n");
const failureOf = <A>(effect: Effect.Effect<A, KinGatewayError>) =>
  effect.pipe(
    Effect.matchEffect({
      onFailure: Effect.succeed,
      onSuccess: () => Effect.die("It should have failed."),
    }),
  );
const sameInstant = (a: string | null, b: number) => assert.strictEqual(Date.parse(a ?? ""), b);

const CASES: ReadonlyArray<readonly [string, (run: Run) => Effect.Effect<void, KinGatewayError>]> =
  [
    [
      "reads one message with PDF metadata and returns null for a missing message",
      ({ fake, provider, http, token, requests }) =>
        Effect.gen(function* () {
          const mail = fake.deliver({
            to: OWNER,
            from: "billing@inkspot.example",
            subject: "November",
            at: NOW,
            body: "Inkspot Cloud",
            files: [{ name: "inkspot.pdf", mimeType: "application/pdf", data: "AA==" }],
          });
          fake.deliver({
            to: OWNER,
            from: "accounts@harbor.example",
            subject: "Harbor Power",
            at: NOW + 1,
            threadId: mail.threadId,
            body: "Harbor Power",
          });
          const found = yield* provider.message(http, token, mailbox, mail.id);
          assert.strictEqual(found?.messageId, mail.messageId);
          assert.strictEqual(found?.body?.text, "Inkspot Cloud");
          assert.include(found?.body?.attachments[0], { name: "inkspot.pdf", bytes: 1 });
          assert.isFalse(
            requests.some(
              (url) => url.pathname.includes("/threads/") || url.searchParams.has("$filter"),
            ),
          );
          assert.isNull(yield* provider.message(http, token, mailbox, "missing"));
        }),
    ],
    [
      "lists inbox threads newest first, once each, by the address that received them",
      ({ fake, provider, call }) =>
        Effect.gen(function* () {
          const quote = fake.deliver({
            to: BILLING,
            from: CLIENT,
            subject: "Quote Q-7",
            body: "Can you send the quote?",
            at: NOW - 3 * HOUR,
          });
          const latest = fake.deliver({
            to: BILLING,
            from: CLIENT,
            subject: "Re: Quote Q-7",
            body: "Any news?",
            threadId: quote.threadId,
            at: NOW - 2 * HOUR,
          });
          fake.deliver({
            to: OWNER,
            from: CLIENT,
            subject: "Lunch",
            body: "Friday?",
            at: NOW - HOUR,
          });
          const listed = yield* call(MAIL_TOOL.list, { max: 5 });
          assert.strictEqual(listed.account, OWNER);
          assert.deepStrictEqual(
            listed.threads.map((one: any) => [
              one.subject,
              one.receivedBy,
              one.messages,
              one.unread,
            ]),
            [
              ["Lunch", OWNER, 1, true],
              ["Quote Q-7", BILLING, 2, true],
            ],
          );
          assert.strictEqual(listed.threads[1].preview, "Any news?");
          assert.strictEqual(listed.threads[1].webLink, originalLink(provider, latest));
          assert.include(listed.threads[1].from, "ana@client.example");
        }),
    ],
    [
      "searches by sender and words",
      ({ fake, provider, call }) =>
        Effect.gen(function* () {
          const paid = fake.deliver({
            to: OWNER,
            from: CLIENT,
            subject: "Invoice",
            body: "Paid.",
            at: NOW - HOUR,
          });
          fake.deliver({
            to: OWNER,
            from: "bo@other.example",
            subject: "Invoice",
            body: "Not yet.",
            at: NOW - HOUR,
          });
          const found = yield* call(MAIL_TOOL.search, { query: "from:ana@client.example" });
          assert.deepStrictEqual(
            found.threads.map((one: any) => one.preview),
            ["Paid."],
          );
          assert.strictEqual(found.threads[0].webLink, originalLink(provider, paid));
        }),
    ],
    [
      "reads a thread oldest first, with each file's id, name, type and size",
      ({ fake, call, provider }) =>
        Effect.gen(function* () {
          const first = fake.deliver({
            to: BILLING,
            from: CLIENT,
            subject: "Quote Q-7",
            body: "Here is the brief.",
            at: NOW - 2 * HOUR,
            files: [
              {
                name: "brief.pdf",
                mimeType: "application/pdf",
                data: Buffer.from("%PDF-1.7 invented").toString("base64"),
              },
            ],
          });
          const second = fake.deliver({
            to: BILLING,
            from: CLIENT,
            subject: "Re: Quote Q-7",
            body: "And a question.",
            threadId: first.threadId,
            at: NOW - HOUR,
          });
          const thread = yield* call(MAIL_TOOL.read, { threadId: first.threadId });
          assert.strictEqual(thread.account, OWNER);
          assert.strictEqual(thread.receivedBy, BILLING);
          assert.deepStrictEqual(
            thread.messages.map((one: any) => one.text),
            ["Here is the brief.", "And a question."],
          );
          assert.strictEqual(thread.messages[0].messageId, first.id);
          assert.deepStrictEqual(thread.messages[0].attachments, [
            {
              attachmentId: provider.preset === "google" ? "part:1" : `${first.id}-a0`,
              name: "brief.pdf",
              type: "application/pdf",
              bytes: 17,
            },
          ]);
          assert.include(thread.messages[0].to, BILLING);
          assert.deepStrictEqual(
            thread.messages.map((one: { webLink?: string }) => one.webLink),
            [originalLink(provider, first), originalLink(provider, second)],
          );
        }),
    ],
    [
      "omits the original mail link when the vendor supplies no id",
      ({ fake, call, omitLinkId }) =>
        Effect.gen(function* () {
          const first = fake.deliver({
            to: OWNER,
            from: CLIENT,
            subject: "Juniper Cold Chain review",
            body: "Here is the brief.",
            at: NOW - HOUR,
          });
          omitLinkId();
          const thread = yield* call(MAIL_TOOL.read, { threadId: first.threadId });
          assert.lengthOf(thread.messages, 1);
          assert.notProperty(thread.messages[0], "webLink");
        }),
    ],
    [
      "cuts a long message with a marker and withholds sign-in mail",
      ({ fake, call }) =>
        Effect.gen(function* () {
          const long = fake.deliver({
            to: OWNER,
            from: CLIENT,
            subject: "Contract",
            body: "x".repeat(13_000),
            at: NOW - 2 * HOUR,
          });
          const code = fake.deliver({
            to: OWNER,
            from: "no-reply@service.example",
            subject: "Your sign-in code",
            body: "Your verification code is 123456",
            at: NOW - HOUR,
          });
          const read = yield* call(MAIL_TOOL.read, { threadId: long.threadId });
          assert.isTrue(read.messages[0].text.endsWith("\n[cut: 1000 more characters]"));
          assert.lengthOf(read.messages[0].text, 12_000 + "\n[cut: 1000 more characters]".length);
          const secret = yield* call(MAIL_TOOL.read, { threadId: code.threadId });
          assert.notInclude(JSON.stringify(secret), "123456");
          const listed = yield* call(MAIL_TOOL.list);
          assert.notInclude(JSON.stringify(listed), "123456");
        }),
    ],
    [
      "drafts a reply to whoever wrote last, from the address it reached, quoting it",
      ({ provider, fake, http, token }) =>
        Effect.gen(function* () {
          const asked = fake.deliver({
            to: BILLING,
            from: CLIENT,
            subject: "Quote Q-7",
            body: "Can you send the quote?",
            at: NOW - HOUR,
          });
          const target = yield* provider.replyTarget(http, token, mailbox, asked.threadId);
          assert.deepStrictEqual(target.to, ["ana@client.example"]);
          assert.strictEqual(target.subject, "Re: Quote Q-7");
          assert.strictEqual(target.receivedAt, BILLING);
          assert.strictEqual(target.inReplyTo, asked.messageId);
          assert.strictEqual(target.thread.lines, "Can you send the quote?");
          assert.include(target.quoted ?? "", "> Can you send the quote?");
        }),
    ],
    [
      "sends what the card showed: a reply in its thread and a new mail in a new one",
      ({ provider, fake, http, token }) =>
        Effect.gen(function* () {
          const asked = fake.deliver({
            to: BILLING,
            from: CLIENT,
            subject: "Quote Q-7",
            body: "Can you send the quote?",
            at: NOW - HOUR,
          });
          const target = yield* provider.replyTarget(http, token, mailbox, asked.threadId);
          const sent = yield* provider.sendMessage(http, token, {
            raw: reply("ana@client.example", target.inReplyTo, "Attached."),
            threadId: asked.threadId,
          });
          assert.strictEqual(sent.threadId, asked.threadId);
          const fresh = yield* provider.sendMessage(http, token, {
            raw: reply("ana@client.example", null, "A new one."),
            threadId: null,
          });
          assert.notStrictEqual(fresh.threadId, asked.threadId);
          assert.deepStrictEqual(
            fake.sent().map((one) => [one.threadId === asked.threadId, one.body]),
            [
              [true, "Attached."],
              [false, "A new one."],
            ],
          );
        }),
    ],
    [
      "answers a follow-up to its own mail to at most ten people",
      ({ provider, fake, http, token }) =>
        Effect.gen(function* () {
          const many = Array.from({ length: 12 }, (_, at) => `guest${at}@client.example`);
          const sent = yield* provider.sendMessage(http, token, {
            raw: reply(many.join(", "), null, "Hello all."),
            threadId: null,
          });
          assert.lengthOf(fake.sent(), 1);
          const target = yield* provider.replyTarget(http, token, mailbox, sent.threadId!);
          assert.deepStrictEqual(target.to, many.slice(0, 10));
          assert.strictEqual(target.receivedAt, BILLING);
        }),
    ],
    [
      "saves an event and invites its guests",
      ({ provider, fake, http, token }) =>
        Effect.gen(function* () {
          const saved = yield* provider.saveEvent(http, token, {
            calendarId: "primary",
            eventId: null,
            title: "Board prep",
            start: "2026-11-20T10:00:00Z",
            end: "2026-11-20T10:30:00Z",
            timeZone: null,
            location: null,
            notes: null,
            invitees: ["ana@client.example"],
          });
          assert.isString(saved.eventId);
          assert.include(JSON.stringify(fake.load().events), "ana@client.example");
        }),
    ],
    [
      "lists and reads calendar events, each week of a series as its own",
      ({ fake, call }) =>
        Effect.gen(function* () {
          fake.putEvent({
            account: OWNER,
            id: "ev1",
            title: "Board prep",
            start: NOW + 24 * HOUR,
            end: NOW + 25 * HOUR,
            updated: NOW - HOUR,
          });
          fake.putEvent({
            account: OWNER,
            id: "standup",
            title: "Standup",
            start: NOW + 2 * HOUR,
            end: NOW + 3 * HOUR,
            updated: NOW - HOUR,
            repeats: 3,
          });
          fake.putEvent({
            account: OWNER,
            id: "gone",
            title: "Gone",
            start: NOW + 4 * HOUR,
            end: NOW + 5 * HOUR,
            updated: NOW - HOUR,
            state: "deleted",
          });
          const listed = yield* call(MAIL_TOOL.events, {
            timeMin: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
            timeMax: DateTime.formatIso(DateTime.makeUnsafe(NOW + 30 * 24 * HOUR)),
          });
          assert.deepStrictEqual(listed.events.map((one: any) => one.summary).toSorted(), [
            "Board prep",
            "Standup",
            "Standup",
            "Standup",
          ]);
          const one = yield* call(MAIL_TOOL.event, { eventId: "ev1" });
          assert.strictEqual(one.summary, "Board prep");
          sameInstant(one.start, NOW + 24 * HOUR);
          assert.strictEqual(one.status, "confirmed");
        }),
    ],
    [
      "reads only Dates fields, retaining all-day dates, exclusive ends and valid links",
      ({ provider, fake, http, token, requests }) =>
        Effect.gen(function* () {
          const link =
            provider.preset === "google"
              ? "https://calendar.google.com/calendar/event?eid=trip"
              : "https://outlook.office.com/calendar/item/trip";
          const event = {
            account: OWNER,
            id: "trip",
            title: "Tidewater Freight trip",
            start: Date.parse("2026-11-27T00:00:00Z"),
            end: Date.parse("2026-11-30T00:00:00Z"),
            updated: NOW,
            guests: ["zoya@tidewater.example"],
            notes: "Private trip notes",
            location: "Private trip location",
          };
          fake.putEvent({ ...event, allDay: true, zone: "Asia/Kolkata", link, repeats: 2 });
          fake.putEvent({ ...event, id: "cancelled", state: "cancelled" });
          fake.putEvent({
            ...event,
            id: "timed",
            title: "Tidewater Freight check-in",
            start: event.start,
            end: event.start + HOUR,
            link: "http://calendar.example/timed",
          });
          fake.putEvent({
            ...event,
            id: "credentials",
            start: event.start + 3 * HOUR,
            link: "https://rhea:secret@calendar.example/trip",
          });
          const agenda = yield* provider.agenda(http, token, {
            from: "2026-11-26T00:00:00.000Z",
            to: "2026-12-02T00:00:00.000Z",
          });
          assert.deepStrictEqual(agenda, [
            {
              id: "trip_0",
              title: event.title,
              start: "2026-11-27",
              end: "2026-11-30",
              allDay: true,
              zone: "Asia/Kolkata",
              link,
              repeats: true,
            },
            {
              id: "timed",
              title: "Tidewater Freight check-in",
              start: "2026-11-27T00:00:00.000Z",
              end: "2026-11-27T01:00:00.000Z",
              allDay: false,
              zone: null,
              link: null,
              repeats: false,
            },
            {
              id: "credentials",
              title: event.title,
              start: "2026-11-27T03:00:00.000Z",
              end: "2026-11-30T00:00:00.000Z",
              allDay: false,
              zone: null,
              link: null,
              repeats: false,
            },
          ]);
          const projection = requests[0]?.searchParams.get(
            provider.preset === "google" ? "fields" : "$select",
          );
          assert.strictEqual(
            projection,
            provider.preset === "google"
              ? "nextPageToken,items(id,summary,start(date,dateTime,timeZone),end(date,dateTime),htmlLink,recurringEventId,status)"
              : "id,subject,start,end,isAllDay,type,webLink,isCancelled,originalStartTimeZone",
          );
        }),
    ],
    [
      "reports new mail and changed, cancelled, deleted and recurring events since a time",
      ({ provider, fake, http, token }) =>
        Effect.gen(function* () {
          fake.deliver({
            to: BILLING,
            from: CLIENT,
            subject: "Old",
            body: "Old.",
            at: NOW - 5 * HOUR,
          });
          const event = (id: string, title: string, extra: object = {}) =>
            fake.putEvent({
              account: OWNER,
              id,
              title,
              start: NOW + 24 * HOUR,
              end: NOW + 25 * HOUR,
              updated: NOW - 5 * HOUR,
              ...extra,
            });
          event("review", "Design review");
          event("lunch", "Client lunch");
          event("standup", "Standup", { repeats: 2 });
          const first = yield* provider.activity(http, token, mailbox, NOW - 6 * HOUR, null, NOW);
          assert.includeMembers(
            first.calendar.map((one) => one.summary),
            ["Design review", "Client lunch", "Standup", "Standup"],
          );

          // Later: mail arrives, one meeting is cancelled, one deleted, one series moved.
          fake.deliver({ to: BILLING, from: CLIENT, subject: "New", body: "New.", at: NOW - HOUR });
          event("review", "Design review", { state: "cancelled", updated: NOW - HOUR });
          event("lunch", "Client lunch", { state: "deleted", updated: NOW - HOUR });
          event("standup", "Standup", { repeats: 2, updated: NOW - HOUR, start: NOW + 26 * HOUR });
          const later = yield* provider.activity(
            http,
            token,
            mailbox,
            NOW - 2 * HOUR,
            first.cursor ?? null,
            NOW,
          );
          assert.deepStrictEqual(
            later.mail.map((one) => [one.subject, one.receivedBy, one.unread]),
            [["New", BILLING, true]],
          );
          const byId = new Map(later.calendar.map((one) => [one.eventId, one]));
          assert.strictEqual(byId.get("review")?.status, "cancelled");
          assert.strictEqual(byId.get("lunch")?.status, "cancelled");
          assert.lengthOf(
            later.calendar.filter((one) => one.eventId.startsWith("standup_")),
            2,
          );
          sameInstant(byId.get("standup_0")?.start ?? null, NOW + 26 * HOUR);
        }),
    ],
    [
      "reads a busy inbox and calendar past their first page, and the next read goes on from where one stopped",
      ({ provider, fake, http, token }) =>
        Effect.gen(function* () {
          const MINUTE = 60_000;
          for (let i = 0; i < 130; i++)
            fake.deliver({
              to: BILLING,
              from: `client-${i}@client.example`,
              subject: `Mail ${i}`,
              body: "Hello.",
              at: NOW - 3 * HOUR + i * MINUTE,
            });
          for (let i = 0; i < 230; i++)
            fake.putEvent({
              account: OWNER,
              id: `meeting${i}`,
              title: `Meeting ${i}`,
              start: NOW + 24 * HOUR,
              end: NOW + 25 * HOUR,
              updated: NOW - 4 * HOUR + i * MINUTE,
            });
          const senders = new Set<string | null>();
          const events = new Set<string>();
          let since = NOW - 5 * HOUR;
          let cursor: string | null = null;
          for (let read = 0; read < 4 && since < NOW; read++) {
            const found: MailActivity = yield* provider.activity(
              http,
              token,
              mailbox,
              since,
              cursor,
              NOW,
            );
            for (const mail of found.mail) senders.add(mail.from);
            for (const event of found.calendar) events.add(event.eventId);
            since = found.until ?? NOW;
            cursor = found.cursor;
          }
          assert.strictEqual(senders.size, 130);
          assert.strictEqual(events.size, 230);
        }),
    ],
    [
      "says what went wrong, by kind, in the vendor's name",
      ({ provider, fake, http, token, call }) =>
        Effect.gen(function* () {
          const failed = (tool: string, args: Record<string, unknown>) =>
            failureOf(call(tool, args));
          assert.include((yield* failed(MAIL_TOOL.read, {})).message, "needs threadId");
          assert.include((yield* failed(MAIL_TOOL.search, { query: " " })).message, "needs query");
          assert.include(
            (yield* failed("mail_delete_everything", {})).message,
            `${provider.name} has no tool named`,
          );
          const missing = yield* failureOf(
            provider.replyTarget(http, token, mailbox, "no-such-thread"),
          );
          assert.strictEqual(missing.reason, "protocol");
          assert.include(missing.message, `${OWNER} has no thread no-such-thread`);
          for (const [status, reason, words] of [
            [401, "key_refused", `${provider.name} refused the sign-in (401).`],
            [403, "unreachable", `${provider.name} refused (403).`],
            [
              429,
              "unreachable",
              `${provider.name} says Avalon Flow is asking too often (429); try again in 30 seconds.`,
            ],
            [500, "unreachable", `${provider.name} answered with an error (HTTP 500).`],
          ] as const) {
            fake.failWith(OWNER, status);
            const error = yield* failed(MAIL_TOOL.list, {});
            assert.strictEqual(error.reason, reason, String(status));
            assert.include(error.message, words);
          }
          fake.failWith(OWNER, null);
          fake.setExpired(OWNER, true);
          assert.strictEqual((yield* failed(MAIL_TOOL.list, {})).reason, "key_refused");
        }),
    ],
  ];

const microsoftPass =
  "spf=pass smtp.mailfrom=client.example; dmarc=pass action=none header.from=client.example; compauth=pass reason=100";
const extraPass = "dmarc=pass header.from=client.example; compauth=pass";

describe.each(Object.values(MAIL_PROVIDERS))("$name mail, on the fake mailbox", (provider) => {
  it.effect.each(CASES)("%s", ([, body]) => run(provider, body));

  it.effect.each([
    [
      "a pass in the bounce address",
      [
        "mx.google.com; spf=pass (dmarc=pass+header.from=client.example@else.example); dmarc=fail header.from=client.example",
      ],
      "failed",
      "failed",
    ],
    [
      "a pass in a quoted property",
      ['mx.google.com; spf=pass smtp.mailfrom="fixture; dmarc=pass header.from=client.example"'],
      "not checked",
      "not checked",
    ],
    [
      "only the lower header carries a claimed pass",
      ["mx.google.com; none", "mx.google.com; dmarc=pass header.from=client.example"],
      "not checked",
      "not checked",
    ],
    [
      "a DMARC pass for another domain",
      ["mx.google.com; dmarc=pass header.from=else.example"],
      "not checked",
      "not checked",
    ],
    [
      "SPF and DKIM both pass for an unrelated domain",
      ["mx.google.com; dkim=pass header.d=else.example; spf=pass smtp.mailfrom=else.example"],
      "not checked",
      "not checked",
    ],
    [
      "a Gmail-shaped DMARC pass",
      [
        "mx.google.com; dkim=pass header.i=@client.example; spf=pass smtp.mailfrom=ana@client.example; dmarc=pass (p=REJECT) header.from=client.example",
      ],
      "passed",
      "not checked",
    ],
    [
      "a Microsoft-shaped DMARC pass without compauth",
      [
        "spf=pass smtp.mailfrom=client.example; dkim=pass (signature was verified) header.d=client.example; dmarc=pass action=none header.from=client.example",
      ],
      "not checked",
      "not checked",
    ],
    ["one Microsoft pass with compauth", [microsoftPass], "not checked", "passed"],
    [
      "two passes with the Microsoft pass last",
      [extraPass, microsoftPass],
      "not checked",
      "not checked",
    ],
    [
      "two passes with the Microsoft pass first",
      [microsoftPass, extraPass],
      "not checked",
      "not checked",
    ],
    [
      "a receiver name on otherwise Microsoft-shaped results",
      [`mx.microsoft.com; ${microsoftPass}`],
      "not checked",
      "not checked",
    ],
    [
      "a Microsoft-shaped DMARC fail",
      [
        "spf=fail smtp.mailfrom=client.example; dkim=none (message not signed) header.d=none; dmarc=fail action=none header.from=client.example",
      ],
      "failed",
      "failed",
    ],
  ] as const)("reports the sender check for %s", ([, authResults, gmail, outlook]) =>
    run(provider, ({ fake, call }) =>
      Effect.gen(function* () {
        const message = fake.deliver({
          from: CLIENT,
          to: BILLING,
          subject: "Quote Q-7",
          body: "Can you send the quote?",
          at: NOW - HOUR,
          authResults,
        });
        const thread = yield* call(MAIL_TOOL.read, { threadId: message.threadId });
        assert.strictEqual(
          thread.messages[0].senderCheck,
          provider === MAIL_PROVIDERS.microsoft ? outlook : gmail,
        );
      }),
    ),
  );
});

it.effect("reads and clears a provider failure from another fake using the same file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "kin-fake-mail-" });
    const file = path.join(dir, "kin-fake-mail.json");
    const vendor = makeFakeMail(fileStore(file));
    const writer = makeFakeMail(fileStore(file));
    vendor.addAccount({ address: OWNER, provider: "google", name: "Tidewater Freight" });
    const handle = vendor.handle(() => Promise.reject(new Error("Nothing outside the fake.")));
    const read = () =>
      Effect.promise(() =>
        handle("https://www.googleapis.com/calendar/v3/calendars/primary/events?fields=items", {
          headers: { Authorization: `Bearer fake-at.1.${OWNER}` },
        }),
      );
    writer.failWith(OWNER.toUpperCase(), 429);
    assert.strictEqual((yield* read()).status, 429);
    writer.failWith(OWNER, null);
    assert.strictEqual((yield* read()).status, 200);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops a start-ordered Google agenda after four pages of 100", () =>
  run(MAIL_PROVIDERS.google, ({ provider, fake, http, token, requests }) =>
    Effect.gen(function* () {
      for (let index = 499; index >= 0; index--) {
        const start = NOW + index * 60_000;
        fake.putEvent({
          account: OWNER,
          id: `event_tidewater_${index}`,
          title: "Tidewater Freight",
          start,
          end: start + 60_000,
          updated: NOW,
        });
      }
      const agenda = yield* provider.agenda(http, token, {
        from: "2026-11-16T00:00:00Z",
        to: "2026-11-17T00:00:00Z",
      });
      assert.lengthOf(requests, 4);
      assert.lengthOf(agenda, 301);
      assert.deepStrictEqual(
        agenda.slice(0, 300).map(({ id }) => id),
        Array.from({ length: 300 }, (_, index) => `event_tidewater_${index}`),
      );
    }),
  ),
);
