import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  ACTIVITY_EVENTS,
  ACTIVITY_MAIL,
  AGENDA_LIMIT,
  addressesIn,
  isPlainAddress,
  type MailAgendaEvent,
  type MailArrival,
  type MailCalendarEvent,
  type MailContext,
  type MailEvent,
  type MailMessage,
  type MailVendor,
} from "./MailProvider.ts";
import { billingHint, isBillFile, normalizeAddress } from "./MailSignals.ts";
import { attachmentPart, htmlToText, messageBody } from "./MailText.ts";
import {
  agendaPages,
  agendaTime,
  agendaZone,
  answeredWith,
  attachmentBytes,
  attachmentJsonLimit,
  checkMailFile,
  failure,
  httpsLink,
  mailDate,
  mailFileType,
  mailProvider,
  unreached,
  safeMailFileName,
  vendorAnswer,
} from "./MailTools.ts";
import type { AuthServer } from "./OAuth.ts";

/** Google's sign-in, fixed: Kin uses the owner's own Web client, never discovery. */
const GOOGLE_SERVER: AuthServer = {
  issuer: "https://accounts.google.com",
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  registrationEndpoint: undefined,
  issParameter: false,
  basicOnly: false,
};
const AUTH = "https://www.googleapis.com/auth/";
/** The set Google verifies for a mail app. gmail.modify could label or trash; Kin does neither. */
export const GOOGLE_SCOPES = ["gmail.modify", "calendar.events", "calendar.readonly"]
  .map((scope) => AUTH + scope)
  .join(" ");
/** What a grant allows, in either family: this set, or the four Kin asked for before it. */
export const googleGrant = (granted: string | undefined) => {
  const scopes = new Set((granted ?? "").split(/\s+/));
  const any = (...names: ReadonlyArray<string>) => names.some((name) => scopes.has(AUTH + name));
  return {
    readsMail: any("gmail.modify", "gmail.readonly"),
    sendsMail: any("gmail.modify", "gmail.send"),
    readsCalendar: any("calendar.events", "calendar.readonly", "calendar.events.readonly"),
    writesCalendar: any("calendar.events"),
  };
};
/** A sign-in from before Kin sent anything, or one that left a box unticked, lacks these. */
const canSend = (granted: string | undefined) => {
  const grant = googleGrant(granted);
  return grant.sendsMail && grant.writesCalendar;
};
/**
 * Ask for a refresh token every time: Google gives one only with consent shown. The account
 * chooser comes first, so the owner picks which of his Google accounts this one is.
 */
const GOOGLE_AUTH_EXTRA = {
  access_type: "offline",
  prompt: "select_account consent",
} as const;

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR = "https://www.googleapis.com/calendar/v3/calendars";

const GOOGLE = {
  name: "Google",
  refused: "The Gmail or Calendar API may be off in the Google Cloud project.",
};

const field = (value: unknown, ...path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>(
    (at, name) => (Predicate.hasProperty(at, name) ? at[name] : undefined),
    value,
  );
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** One Google API call. */
const api = Effect.fn("KinGoogle.api")(function* (
  { http, token }: Pick<MailContext, "http" | "token">,
  url: string,
  params: Readonly<Record<string, string | ReadonlyArray<string> | undefined>> = {},
  write?:
    | { readonly method: "POST" | "PATCH"; readonly json: unknown }
    | { readonly method: "DELETE"; readonly revision: string },
  limit?: ReturnType<typeof attachmentJsonLimit>,
) {
  const base =
    write === undefined
      ? HttpClientRequest.get(url)
      : write.method === "DELETE"
        ? HttpClientRequest.delete(url).pipe(
            HttpClientRequest.setHeader("if-match", write.revision),
          )
        : HttpClientRequest.make(write.method)(url).pipe(
            HttpClientRequest.bodyJsonUnsafe(write.json),
          );
  const request = base.pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.setUrlParams(
      Object.fromEntries(
        Object.entries(params).filter(([, value]) => value !== undefined),
      ) as Record<string, string | ReadonlyArray<string>>,
    ),
  );
  const response = yield* http.execute(request).pipe(Effect.mapError(() => unreached(GOOGLE)));
  return yield* vendorAnswer(GOOGLE, response, limit);
});

const headerValues = (message: unknown, name: string) =>
  list(field(message, "payload", "headers"))
    .filter((header) => text(field(header, "name"))?.toLowerCase() === name.toLowerCase())
    .flatMap((header) => text(field(header, "value")) ?? []);
const header = (message: unknown, name: string) => headerValues(message, name)[0] ?? null;
const RECIPIENT_HEADERS = ["To", "Cc", "X-Original-To", "Delivered-To"];
const AUTOMATION_HEADERS = ["List-Unsubscribe", "Precedence", "Auto-Submitted"];
const BULK_LABELS = ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"];
const automationOf = (message: unknown) => ({
  listUnsubscribe: header(message, "List-Unsubscribe") !== null,
  precedence: header(message, "Precedence"),
  autoSubmitted: header(message, "Auto-Submitted"),
  bulk: BULK_LABELS.some((label) => list(field(message, "labelIds")).includes(label)),
});

/** When Gmail received it (`internalDate`), never the sender's `Date` header. */
const receivedOf = (message: unknown) => {
  const at = Number(text(field(message, "internalDate")) ?? Number.NaN);
  return Number.isSafeInteger(at) ? at : null;
};

/** A Gmail message; its body only in `full` format. */
const messageOf =
  (account: string | null, full: boolean, watch = false) =>
  (message: unknown): MailMessage => {
    const threadId = text(field(message, "threadId")) ?? "";
    return {
      providerMessageId: text(field(message, "id")) ?? "",
      threadId,
      ...(account && threadId
        ? {
            webLink: `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${encodeURIComponent(threadId)}`,
          }
        : {}),
      from: header(message, "From"),
      fromAddress: addressesIn(header(message, "From"))[0] ?? null,
      to: addressesIn(header(message, "To")),
      replyTo: addressesIn(header(message, "Reply-To")),
      toLine: header(message, "To"),
      ccLine: header(message, "Cc"),
      deliveredTo: RECIPIENT_HEADERS.flatMap((name) =>
        headerValues(message, name).flatMap(addressesIn),
      ),
      date: header(message, "Date"),
      receivedAt: receivedOf(message),
      subject: header(message, "Subject") ?? "",
      preview: htmlToText(text(field(message, "snippet")) ?? ""),
      unread: list(field(message, "labelIds")).includes("UNREAD"),
      messageId: header(message, "Message-ID"),
      references: header(message, "References"),
      authResults: headerValues(message, "Authentication-Results"),
      ...(watch ? { automation: automationOf(message) } : {}),
      body: full ? messageBody(field(message, "payload")) : null,
    };
  };

const threadsOf = Effect.fn("KinGoogle.threads")(function* (
  context: MailContext,
  params: {
    readonly q?: string;
    readonly labelIds?: string;
    readonly max: number;
    readonly pageToken?: string;
    readonly headersOnly?: true;
  },
) {
  const page = yield* api(context, `${GMAIL}/threads`, {
    q: params.q,
    labelIds: params.labelIds,
    maxResults: String(params.max),
    pageToken: params.pageToken,
    // Gmail's thread list carries each thread's snippet unless told otherwise.
    fields: params.headersOnly ? "threads(id),nextPageToken" : undefined,
  });
  const threads = yield* threadsById(
    context,
    list(field(page, "threads")).flatMap((thread) => text(field(thread, "id")) ?? []),
    false,
    params.headersOnly,
  );
  return { threads, nextPage: text(field(page, "nextPageToken")) ?? null };
});

const threadsById = (
  context: MailContext,
  ids: ReadonlyArray<string>,
  watch = false,
  headersOnly = false,
) =>
  Effect.forEach(
    ids,
    (id) =>
      api(context, `${GMAIL}/threads/${encodeURIComponent(id)}`, {
        format: "metadata",
        ...(headersOnly
          ? {
              fields: "messages(id,threadId,internalDate,payload(headers))",
              metadataHeaders: ["From"],
            }
          : {
              metadataHeaders: [
                "From",
                "Subject",
                "Date",
                ...RECIPIENT_HEADERS,
                ...(watch ? ["Authentication-Results", ...AUTOMATION_HEADERS] : []),
              ],
            }),
      }).pipe(
        Effect.map((thread) =>
          list(field(thread, "messages")).map(messageOf(context.mailbox.account, false, watch)),
        ),
      ),
    { concurrency: 5 },
  );

const recurrenceOf = (event: unknown) => {
  const recurrence = field(event, "recurrence");
  const master = field(event, "recurringEventId");
  if (Array.isArray(recurrence) && recurrence.length > 0) return "series";
  if (typeof master === "string" && master !== "") return "occurrence";
  return master === undefined && (recurrence === undefined || Array.isArray(recurrence))
    ? "single"
    : null;
};

const eventOf = (event: unknown): MailCalendarEvent => ({
  eventId: text(field(event, "id")) ?? "",
  summary: text(field(event, "summary")) ?? null,
  start: text(field(event, "start", "dateTime")) ?? text(field(event, "start", "date")) ?? null,
  end: text(field(event, "end", "dateTime")) ?? text(field(event, "end", "date")) ?? null,
  allDay: field(event, "start", "date") !== undefined,
  location: text(field(event, "location")) ?? null,
  organizer: text(field(event, "organizer", "email")) ?? null,
  guests: list(field(event, "attendees")).map((guest) => ({
    email: text(field(guest, "email")) ?? null,
    name: text(field(guest, "displayName")) ?? null,
    response: text(field(guest, "responseStatus")) ?? null,
  })),
  status: text(field(event, "status")) ?? null,
  notes: htmlToText(text(field(event, "description")) ?? ""),
  meeting: text(field(event, "hangoutLink")) ?? null,
  updated: text(field(event, "updated")) ?? null,
  recurrence: recurrenceOf(event),
  revision: text(field(event, "etag")) ?? null,
  notifiesGuests: field(event, "organizer", "self") === true,
});
const agendaEvent = (event: unknown): ReadonlyArray<MailAgendaEvent> => {
  const id = text(field(event, "id"));
  const date = text(field(event, "start", "date"));
  const allDay = date !== undefined;
  const start = agendaTime(date ?? text(field(event, "start", "dateTime")), allDay);
  if (!id || start === null || field(event, "status") === "cancelled") return [];
  return [
    {
      id,
      title: text(field(event, "summary")) ?? null,
      start,
      end: agendaTime(text(field(event, "end", allDay ? "date" : "dateTime")), allDay),
      allDay,
      zone: agendaZone(text(field(event, "start", "timeZone"))),
      link: httpsLink(text(field(event, "htmlLink"))),
      repeats: Boolean(text(field(event, "recurringEventId"))),
    },
  ];
};

const calendarOf = (calendarId: string | undefined) =>
  `${CALENDAR}/${encodeURIComponent(calendarId ?? "primary")}/events`;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/**
 * Inbox threads since `since`, at most `ACTIVITY_MAIL`. Gmail doesn't say which end of a long
 * list it cuts, so a window holding more is halved until it fits; `until` is where it ended.
 */
const inboxSince = Effect.fn("KinGoogle.inboxSince")(function* (
  context: MailContext,
  since: number,
  now: number,
) {
  const after = Math.floor(since / 1000);
  let before = Math.ceil(now / 1000);
  while (true) {
    const page = yield* api(context, `${GMAIL}/threads`, {
      q: `in:inbox after:${after}${before * 1000 < now ? ` before:${before}` : ""}`,
      maxResults: String(ACTIVITY_MAIL),
    });
    const ids = list(field(page, "threads")).flatMap((thread) => text(field(thread, "id")) ?? []);
    const full = text(field(page, "nextPageToken")) !== undefined;
    if (full && before - after > 1) {
      before = after + Math.ceil((before - after) / 2);
      continue;
    }
    if (full) yield* Effect.logInfo("Kin read a full second of Gmail; the rest comes next read");
    return {
      threads: yield* threadsById(context, ids, true),
      until: before * 1000 < now ? before * 1000 : undefined,
    };
  }
});

/** Events changed since `since`, oldest change first, at most `ACTIVITY_EVENTS`. */
const eventsSince = Effect.fn("KinGoogle.eventsSince")(function* (
  context: MailContext,
  since: number,
) {
  const events: Array<MailCalendarEvent> = [];
  let pageToken: string | undefined;
  do {
    const page = yield* api(context, calendarOf(undefined), {
      updatedMin: iso(since),
      showDeleted: "true",
      singleEvents: "true",
      orderBy: "updated",
      maxResults: "50",
      pageToken,
    });
    events.push(...list(field(page, "items")).map(eventOf));
    pageToken = text(field(page, "nextPageToken"));
  } while (pageToken !== undefined && events.length < ACTIVITY_EVENTS);
  const last = Date.parse(events.at(-1)?.updated ?? "");
  return { events, until: pageToken === undefined || Number.isNaN(last) ? undefined : last };
});

const FEED_HEADERS = [
  "From",
  "Subject",
  "Date",
  ...RECIPIENT_HEADERS,
  "Message-ID",
  "Authentication-Results",
  ...AUTOMATION_HEADERS,
  "Content-Type",
];
const HISTORY_PAGE = 100;

/**
 * The Inbox's history after `position`: a message added to it, or the Inbox label added to one.
 * The record decides, never the labels now. Gmail answers an id it forgot with 404.
 */
const inboxChanges = Effect.fn("KinGoogle.inboxChanges")(function* (
  context: MailContext,
  position: string,
) {
  const page = yield* api(context, `${GMAIL}/history`, {
    startHistoryId: position,
    labelId: "INBOX",
    historyTypes: ["messageAdded", "labelAdded"],
    maxResults: String(HISTORY_PAGE),
  }).pipe(
    Effect.map((answer) => ({ answer, expired: false })),
    Effect.catchIf(
      (error) => answeredWith(error, 404),
      () => Effect.succeed({ answer: undefined, expired: true }),
    ),
  );
  if (page.expired) return { _tag: "expired" } as const;
  const records = list(field(page.answer, "history"));
  const changes = records.flatMap((record) => [
    ...list(field(record, "messagesAdded")).flatMap((added) => {
      const labels = field(added, "message", "labelIds");
      return Array.isArray(labels) && !labels.includes("INBOX") ? [] : [field(added, "message")];
    }),
    ...list(field(record, "labelsAdded")).flatMap((added) =>
      list(field(added, "labelIds")).includes("INBOX") ? [field(added, "message")] : [],
    ),
  ]);
  const more = text(field(page.answer, "nextPageToken")) !== undefined;
  // History ids rise, so a cut page goes on after its last record.
  const last = text(field(records.at(-1), "id"));
  const end = text(field(page.answer, "historyId"));
  return {
    _tag: "read",
    changes: changes.flatMap((message) => {
      const messageId = text(field(message, "id"));
      return messageId === undefined
        ? []
        : [{ messageId, threadId: text(field(message, "threadId")) ?? null }];
    }),
    position: (more ? last : end) ?? end ?? position,
    more: more && last !== undefined,
  } as const;
});

const fromForArrival = (message: unknown) => {
  const [from, ...others] = headerValues(message, "From");
  if (from === undefined || others.length > 0) return null;
  const angled = /^\s*[^<>]*<([^<>]+)>\s*$/.exec(from);
  return normalizeAddress(angled?.[1] ?? from) ?? null;
};

// The metadata format omits MIME parts. A partial response supplies their names and types only.
const PART_FIELDS = "filename,mimeType";
const ARRIVAL_PARTS = `payload(${Array.from({ length: 6 }).reduce<string>(
  (fields) => `${PART_FIELDS},parts(${fields})`,
  PART_FIELDS,
)})`;
const hasBillPart = (part: unknown): boolean =>
  isBillFile(text(field(part, "filename")), text(field(part, "mimeType"))) ||
  list(field(part, "parts")).some(hasBillPart);

const arrivalOf = Effect.fn("KinGoogle.arrival")(function* (
  context: MailContext,
  messageId: string,
  partHints: (arrival: MailArrival) => boolean = () => true,
) {
  const url = `${GMAIL}/messages/${encodeURIComponent(messageId)}`;
  const found = yield* api(context, url, {
    format: "metadata",
    metadataHeaders: FEED_HEADERS,
  }).pipe(
    Effect.map((message) => ({ message, gone: false })),
    Effect.catchIf(
      (error) => answeredWith(error, 404),
      () => Effect.succeed({ message: null, gone: true }),
    ),
  );
  if (found.gone) return null;
  const { message } = found;
  const receivedAt = Number(text(field(message, "internalDate")) ?? Number.NaN);
  const threadId = text(field(message, "threadId"));
  if (
    text(field(message, "id")) !== messageId ||
    threadId === undefined ||
    !Number.isSafeInteger(receivedAt)
  )
    return yield* failure("protocol", `${GOOGLE.name} sent an answer Avalon Flow couldn't read.`);
  const arrival = {
    messageId,
    threadId,
    receivedAt,
    from: header(message, "From"),
    fromAddress: fromForArrival(message),
    to: addressesIn(header(message, "To")),
    cc: addressesIn(header(message, "Cc")),
    deliveredTo: RECIPIENT_HEADERS.flatMap((name) =>
      headerValues(message, name).flatMap(addressesIn),
    ),
    subject: header(message, "Subject") ?? "",
    date: header(message, "Date"),
    internetId: header(message, "Message-ID"),
    authResults: headerValues(message, "Authentication-Results"),
    ...automationOf(message),
    hasFile: /^\s*multipart\/mixed\b/i.test(header(message, "Content-Type") ?? ""),
  } satisfies MailArrival;
  if (!partHints(arrival)) return arrival;
  const billing = billingHint(arrival);
  if (!arrival.hasFile || billing === undefined || billing.billSubject) return arrival;
  const parts = yield* api(context, url, { format: "full", fields: ARRIVAL_PARTS });
  return hasBillPart(field(parts, "payload"))
    ? { ...arrival, hasBillFile: true as const }
    : arrival;
});

/**
 * The account's From addresses: its own and each "Send mail as" alias Gmail accepted, the
 * default first. Read with the mail read scope.
 */
const googleSendAs = Effect.fn("KinGoogle.sendAs")(function* (
  http: HttpClient.HttpClient,
  token: string,
) {
  const listed = yield* api({ http, token }, `${GMAIL}/settings/sendAs`);
  const addresses = list(field(listed, "sendAs")).flatMap((entry) => {
    const address = text(field(entry, "sendAsEmail"))?.trim();
    const primary = field(entry, "isPrimary") === true;
    if (address === undefined || !isPlainAddress(address)) return [];
    if (!primary && text(field(entry, "verificationStatus")) !== "accepted") return [];
    const name = text(field(entry, "displayName"))?.trim();
    return [
      {
        address,
        name: name === undefined || name === "" ? null : name.slice(0, 200),
        isDefault: field(entry, "isDefault") === true,
      },
    ];
  });
  return addresses.toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault)).slice(0, 20);
});

const sentSince = Effect.fn("KinGoogle.sentSince")(function* (
  http: HttpClient.HttpClient,
  token: string,
  since: number,
  max: number,
) {
  const context = { http, token };
  const page = yield* api(context, `${GMAIL}/messages`, {
    labelIds: "SENT",
    // Include the boundary second even if Gmail treats `after` as strict.
    q: `after:${Math.ceil(since / 1000) - 1}`,
    maxResults: String(max),
  });
  const messages = field(page, "messages");
  if (messages === undefined && field(page, "resultSizeEstimate") === 0) return [];
  if (!Array.isArray(messages))
    return yield* failure("protocol", "Gmail sent mail could not be listed.");
  return yield* Effect.forEach(
    messages.slice(0, max),
    Effect.fnUntraced(function* (entry: unknown) {
      const id = text(field(entry, "id"));
      if (id === undefined)
        return yield* failure("protocol", "Gmail sent mail could not be listed.");
      const message = yield* api(context, `${GMAIL}/messages/${encodeURIComponent(id)}`, {
        format: "metadata",
        metadataHeaders: ["To", "Cc", "Subject", "Date"],
        fields: "internalDate,payload(headers)",
      });
      const sentAt = receivedOf(message) ?? Date.parse(header(message, "Date") ?? "");
      if (!Number.isFinite(sentAt) || !Array.isArray(field(message, "payload", "headers")))
        return yield* failure("protocol", "Gmail sent mail headers could not be read.");
      return {
        sentAt,
        to: headerValues(message, "To").flatMap(addressesIn),
        cc: headerValues(message, "Cc").flatMap(addressesIn),
        subject: (header(message, "Subject") ?? "").replace(
          /=\?utf-8\?b\?([A-Za-z0-9+/]+={0,2})\?=/gi,
          (_, encoded: string) => Buffer.from(encoded, "base64").toString("utf8"),
        ),
      };
    }),
    { concurrency: 5 },
  );
});

const sendMessage = Effect.fn("KinGoogle.sendMessage")(function* (
  http: HttpClient.HttpClient,
  token: string,
  message: { readonly raw: string; readonly threadId: string | null },
) {
  const raw = Buffer.from(message.raw).toString("base64url");
  const sent = yield* api(
    { http, token },
    `${GMAIL}/messages/send`,
    {},
    {
      method: "POST",
      json: message.threadId === null ? { raw } : { raw, threadId: message.threadId },
    },
  );
  return {
    messageId: text(field(sent, "id")) ?? null,
    threadId: text(field(sent, "threadId")) ?? message.threadId,
    eventId: null,
  };
});

const saveEvent = Effect.fn("KinGoogle.saveEvent")(function* (
  http: HttpClient.HttpClient,
  token: string,
  event: MailEvent,
) {
  const zone = event.timeZone === null ? {} : { timeZone: event.timeZone };
  const body = {
    summary: event.title,
    start: { dateTime: event.start, ...zone },
    end: { dateTime: event.end, ...zone },
    ...(event.location === null ? {} : { location: event.location }),
    ...(event.notes === null ? {} : { description: event.notes }),
    attendees: event.invitees.map((email) => ({ email })),
  };
  const events = calendarOf(event.calendarId);
  const saved = yield* api(
    { http, token },
    event.eventId === null ? events : `${events}/${encodeURIComponent(event.eventId)}`,
    { sendUpdates: "all" },
    { method: event.eventId === null ? "POST" : "PATCH", json: body },
  );
  return { messageId: null, threadId: null, eventId: text(field(saved, "id")) ?? event.eventId };
});

const attachmentOf: MailVendor["attachment"] = Effect.fn("KinGoogle.attachment")(
  function* (context, messageId, attachmentId) {
    const url = `${GMAIL}/messages/${encodeURIComponent(messageId)}`;
    const message = yield* api(
      context,
      url,
      { format: "full", fields: "internalDate,payload" },
      undefined,
      attachmentJsonLimit("Attachment"),
    );
    const found = attachmentPart(field(message, "payload"), attachmentId);
    if (found === undefined)
      return yield* failure(
        "protocol",
        "Avalon Flow couldn't find that mail attachment. Read the thread again with mail_read_thread and use its messageId and attachmentId.",
      );
    const part = { ...found, type: mailFileType(found.name) };
    const problem = checkMailFile(part);
    if (problem !== undefined) return yield* problem;
    const name = safeMailFileName(part.name);
    const data =
      part.fetchId === undefined
        ? part.data
        : text(
            field(
              yield* api(
                context,
                `${url}/attachments/${encodeURIComponent(part.fetchId)}`,
                {},
                undefined,
                attachmentJsonLimit(name),
              ),
              "data",
            ),
          );
    return {
      name,
      mimeType: part.type,
      bytes: yield* attachmentBytes(data, part, "base64url"),
      from: addressesIn(header(message, "From"))[0] ?? null,
      date: mailDate(header(message, "Date"), receivedOf(message)),
    };
  },
);

const google: MailVendor = {
  preset: "google",
  name: GOOGLE.name,
  mailService: "Gmail",
  calendarService: "Google Calendar",
  refused: GOOGLE.refused,
  words: {
    account: "this account",
    threads: "mail threads",
    thread: "mail thread",
    aThread: "a mail thread",
    sameThread: "thread",
    search: "Gmail search words, for example from:ana@example.com newer_than:7d is:unread",
    calendarEvents: "calendar events",
    calendar: "calendar",
    mainCalendar: "the owner's main calendar",
    inviter: "Google",
  },
  signIn: { server: GOOGLE_SERVER, scope: GOOGLE_SCOPES, extra: GOOGLE_AUTH_EXTRA },
  canSend,
  readsCalendar: (granted) => googleGrant(granted).readsCalendar,
  threads: (context, page) =>
    threadsOf(context, {
      ...(page.query === null ? { labelIds: "INBOX" } : { q: page.query }),
      max: page.max,
      ...(page.headersOnly === true ? { headersOnly: true } : {}),
      ...(page.pageToken === undefined ? {} : { pageToken: page.pageToken }),
    }),
  attachment: attachmentOf,
  message: (context, messageId) =>
    api(context, `${GMAIL}/messages/${encodeURIComponent(messageId)}`, { format: "full" }).pipe(
      Effect.map(messageOf(context.mailbox.account, true)),
      Effect.catchIf(
        (error) => answeredWith(error, 404),
        () => Effect.succeed(null),
      ),
    ),
  thread: (context, threadId) =>
    api(context, `${GMAIL}/threads/${encodeURIComponent(threadId)}`, { format: "full" }).pipe(
      Effect.map((thread) =>
        list(field(thread, "messages")).map(messageOf(context.mailbox.account, true)),
      ),
    ),
  agenda: (context, { from, to }) =>
    agendaPages(
      (next) =>
        api(context, calendarOf(undefined), {
          timeMin: from,
          timeMax: to,
          singleEvents: "true",
          showDeleted: "false",
          orderBy: "startTime",
          maxResults: String(AGENDA_LIMIT + 1),
          pageToken: next ?? undefined,
          fields:
            "nextPageToken,items(id,summary,start(date,dateTime,timeZone),end(date,dateTime),htmlLink,recurringEventId,status)",
        }).pipe(
          Effect.map((page) => ({
            events: list(field(page, "items")).flatMap(agendaEvent),
            next: text(field(page, "nextPageToken")) ?? null,
          })),
        ),
      "start",
    ),
  events: (context, query) =>
    api(context, calendarOf(query.calendarId), {
      timeMin: query.timeMin,
      timeMax: query.timeMax,
      q: query.query,
      maxResults: String(query.max),
      pageToken: query.pageToken,
      singleEvents: "true",
      orderBy: "startTime",
    }).pipe(
      Effect.map((page) => ({
        events: list(field(page, "items")).map(eventOf),
        nextPage: text(field(page, "nextPageToken")) ?? null,
      })),
    ),
  event: (context, calendarId, eventId) =>
    api(context, `${calendarOf(calendarId)}/${encodeURIComponent(eventId)}`).pipe(
      Effect.map(eventOf),
    ),
  calendarName: (context, calendarId) =>
    api(context, `${CALENDAR}/${encodeURIComponent(calendarId)}`).pipe(
      Effect.map((calendar) => text(field(calendar, "summary")) ?? null),
    ),
  // Deleted and cancelled events come back as `cancelled`; a series, one occurrence at a time.
  activity: (context, since, _cursor, now) =>
    Effect.all({
      mail: inboxSince(context, since, now),
      events: eventsSince(context, since),
    }).pipe(
      Effect.map(({ mail, events }) => {
        const until = Math.min(mail.until ?? Infinity, events.until ?? Infinity);
        return {
          threads: mail.threads,
          events: events.events,
          cursor: null,
          ...(until === Infinity ? {} : { until }),
        };
      }),
    ),
  mailStart: (context) =>
    api(context, `${GMAIL}/profile`).pipe(
      Effect.flatMap((profile) => {
        const position = text(field(profile, "historyId"));
        return position === undefined
          ? Effect.fail(
              failure("protocol", `${GOOGLE.name} sent an answer Avalon Flow couldn't read.`),
            )
          : Effect.succeed(position);
      }),
    ),
  changes: inboxChanges,
  arrival: arrivalOf,
  account: (http, token) =>
    api({ http, token }, `${GMAIL}/profile`).pipe(
      Effect.map((profile) => text(field(profile, "emailAddress")) ?? null),
    ),
  sendAs: googleSendAs,
  sentSince,
  sendMessage,
  saveEvent,
  deleteEvent: (http, token, { calendarId, eventId, revision }) =>
    api(
      { http, token },
      `${calendarOf(calendarId)}/${encodeURIComponent(eventId)}`,
      { sendUpdates: "all" },
      { method: "DELETE", revision },
    ).pipe(Effect.as({ messageId: null, threadId: null, eventId })),
};

/** Gmail and Google Calendar behind Kin's mail tools. */
export const googleMail = mailProvider(google);
