// oxlint-disable effecttsgo/node-builtin-import -- verifies HMACs over raw bytes, as `sendWebhook` signs them.
import * as NodeCrypto from "node:crypto";

import {
  CabriCodeAuthError,
  CabriCodeChatOpsIssueInput,
  type CabriCodeChatOpsProvider,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  type CabriCodeRateLimitError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, eq } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { lockActiveOrg } from "../admin/guards.ts";
import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { decryptSecretWithFallback, type SecretUse } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { organization } from "../persistence/auth-schema.ts";
import { Uuid } from "../persistence/paging.ts";
import { isStorableJson } from "../policy/policyDocument.ts";
import { chatOpsEndpoints, issueDispatchRules, issueScopes } from "../persistence/schema.ts";
import { consumeRateLimit, enforceRateLimit } from "../rateLimits.ts";
import {
  auditDispatches,
  type DispatchRow,
  issueKeyOf,
  queueDispatch,
  queueTriggered,
  ruleProblem,
} from "./dispatches.ts";
import { insertIssue } from "./Issues.ts";
import * as IssueStream from "./IssueStream.ts";

/** How far a signed time may be from ours, as Slack recommends. */
const MAX_SKEW_SECONDS = 5 * 60;
/** Longer than a signed request is taken for, on either side of our clock. */
const REPLAY_WINDOW_SECONDS = 3 * MAX_SKEW_SECONDS;
const MAX_PER_MINUTE = 30;
const MAX_TITLE_LENGTH = 1_024;
const MAX_BODY_LENGTH = 65_536;

/** Bound to its endpoint: a secret copied to another endpoint's row does not decrypt. */
export const chatOpsSecretUse = (endpointId: string): SecretUse => ({
  purpose: "cabricode-chatops-secret",
  rowId: endpointId,
});

const SIGNATURES = {
  slack: {
    signature: "x-slack-signature",
    timestamp: "x-slack-request-timestamp",
    prefix: "v0=",
    signed: (timestamp: string) => `v0:${timestamp}:`,
  },
  generic: {
    signature: "x-cabricode-signature-256",
    timestamp: "x-cabricode-timestamp",
    prefix: "sha256=",
    signed: (timestamp: string) => `${timestamp}.`,
  },
} as const satisfies Record<CabriCodeChatOpsProvider, unknown>;

export interface ChatOpsRequest {
  readonly endpointId: string;
  readonly headers: NonNullable<AuditHeaders>;
  /** As it came in: a body that was parsed and written again has another signature. */
  readonly body: Uint8Array;
}

export interface ChatOpsReply {
  readonly status: 200 | 201;
  readonly body: Readonly<Record<string, unknown>>;
}

type ChatOpsError =
  | CabriCodeAuthError
  | CabriCodeNotFoundError
  | CabriCodeConflictError
  | CabriCodeForbiddenError
  | CabriCodeValidationError
  | CabriCodeRateLimitError
  | CloudDb.CloudDbError;

/** Files issues from Slack and from scripts. The signature is the only credential. */
export class ChatOps extends Context.Service<
  ChatOps,
  { readonly receive: (request: ChatOpsRequest) => Effect.Effect<ChatOpsReply, ChatOpsError> }
>()("@cabricode/cloud/issues/ChatOps") {}

const isUuid = Schema.is(Uuid);
const isRefusal = Schema.is(
  Schema.Union([
    CabriCodeConflictError,
    CabriCodeForbiddenError,
    CabriCodeNotFoundError,
    CabriCodeValidationError,
  ]),
);
const notFound = () => new CabriCodeNotFoundError({ detail: "Endpoint not found." });
const unsigned = () =>
  new CabriCodeAuthError({ detail: "The signature or its timestamp is missing or wrong." });
const invalid = (detail: string) => new CabriCodeValidationError({ detail });

const matches = (expected: string, given: string) => {
  const [left, right] = [Buffer.from(expected), Buffer.from(given)];
  return left.length === right.length && NodeCrypto.timingSafeEqual(left, right);
};

/** A signed time in seconds, close enough to `now` that the request is not an old one again. */
const isFresh = (timestamp: string | null, now: number): timestamp is string =>
  timestamp !== null &&
  /^\d{1,12}$/.test(timestamp) &&
  Math.abs(now - Number(timestamp)) <= MAX_SKEW_SECONDS;

/** What a message asks for, whichever way it came. */
interface Filed {
  readonly title: string;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
  readonly externalLinks?: ReadonlyArray<string>;
  /** False files the issue alone, true refuses it when no agent can start. */
  readonly dispatch: boolean | undefined;
  readonly ruleId: string | undefined;
  /** The same for each time that a message is delivered. */
  readonly deliveryId: string;
}
type Message = { readonly file: Filed } | { readonly reply: Readonly<Record<string, unknown>> };

const decodeGeneric = Schema.decodeUnknownEffect(Schema.fromJsonString(CabriCodeChatOpsIssueInput));
const SlackEvent = Schema.Struct({
  type: Schema.String,
  challenge: Schema.optional(Schema.String),
  event_id: Schema.optional(Schema.String),
  event: Schema.optional(
    Schema.Struct({
      type: Schema.String,
      text: Schema.optional(Schema.String),
      user: Schema.optional(Schema.String),
      channel: Schema.optional(Schema.String),
      bot_id: Schema.optional(Schema.String),
    }),
  ),
});
const decodeSlackEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(SlackEvent));

const ephemeral = (text: string) => ({ response_type: "ephemeral", text });

/** The three characters Slack escapes. In one pass: `&amp;lt;` stands for `&lt;`. */
const unescapeSlack = (text: string) =>
  text.replace(/&(amp|lt|gt);/g, (_, name) => ({ amp: "&", lt: "<", gt: ">" })[name as string]!);

/** The first line is the title, and the rest the body. Null without any text. */
const parseSlackText = (text: string, from: { readonly by: string; readonly channel: string }) => {
  const lines = unescapeSlack(text).replaceAll("\0", "").trim().split(/\r?\n/);
  const title = lines[0]!.trim();
  if (title === "") return null;
  const source = `Filed from Slack by ${from.by} in ${from.channel}.`.replace(/[\s\0]+/g, " ");
  const rest = [title.slice(MAX_TITLE_LENGTH), ...lines.slice(1)].join("\n").trim();
  return {
    title: title.slice(0, MAX_TITLE_LENGTH).trim(),
    body: `${rest}\n\n${source}`.trim().slice(0, MAX_BODY_LENGTH),
  };
};

const parseSlack = Effect.fnUntraced(function* (
  text: string,
  contentType: string,
  signature: string,
): Effect.fn.Return<Message, CabriCodeValidationError> {
  const filed = { labels: [], dispatch: undefined, ruleId: undefined };
  if (contentType.startsWith("application/x-www-form-urlencoded")) {
    // `response_url` is left alone: calling an address that a request names could reach anything.
    const form = new URLSearchParams(text);
    const parsed = parseSlackText(form.get("text") ?? "", {
      by: form.get("user_name") ?? "someone",
      channel: `#${form.get("channel_name") ?? "unknown"}`,
    });
    if (parsed === null) {
      return { reply: ephemeral("Write the title of the issue after the command.") };
    }
    return { file: { ...filed, ...parsed, deliveryId: signature } };
  }
  const message = yield* decodeSlackEvent(text).pipe(
    Effect.mapError(() => invalid("This is not an event of Slack's Events API.")),
  );
  if (message.type === "url_verification") return { reply: { challenge: message.challenge ?? "" } };
  const { event } = message;
  // A bot's own message could mention it again, without end.
  if (event?.type !== "app_mention" || event.bot_id !== undefined) return { reply: { ok: true } };
  const parsed = parseSlackText((event.text ?? "").replace(/^\s*(?:<@[^>]+>\s*)+/, ""), {
    by: event.user ?? "someone",
    channel: event.channel ?? "a channel",
  });
  return parsed === null
    ? { reply: { ok: true } }
    : { file: { ...filed, ...parsed, deliveryId: message.event_id ?? signature } };
});

const parseGeneric = Effect.fnUntraced(function* (
  text: string,
  signature: string,
): Effect.fn.Return<Message, CabriCodeValidationError> {
  const input = yield* decodeGeneric(text).pipe(
    Effect.mapError(() => invalid("The body is not the JSON of an issue.")),
  );
  if (!isStorableJson(text)) {
    return yield* invalid("The issue contains a character that cannot be stored.");
  }
  if (input.dispatch === false && input.ruleId !== undefined) {
    return yield* invalid("Leave out ruleId when dispatch is false.");
  }
  return {
    file: {
      title: input.title,
      body: input.body ?? "",
      labels: input.labels ?? [],
      ...(input.externalUrl !== undefined && { externalLinks: [input.externalUrl] }),
      dispatch: input.dispatch,
      ruleId: input.ruleId,
      deliveryId: signature,
    },
  };
});

export const layer = Layer.effect(
  ChatOps,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret, previousAuthSecrets, publicOrigin } = yield* CloudConfig.CloudConfig;
    const stream = yield* IssueStream.IssueStream;

    const findEndpoint = Effect.fnUntraced(function* (endpointId: string) {
      const [endpoint] = yield* db.run("find-chatops-endpoint", (tx) =>
        tx
          .select({
            id: chatOpsEndpoints.id,
            orgId: chatOpsEndpoints.orgId,
            scopeId: chatOpsEndpoints.scopeId,
            scopeKey: issueScopes.key,
            provider: chatOpsEndpoints.provider,
            name: chatOpsEndpoints.name,
            secretEncrypted: chatOpsEndpoints.secretEncrypted,
            defaultRuleId: chatOpsEndpoints.defaultRuleId,
            defaultLabel: chatOpsEndpoints.defaultLabel,
            suspendedAt: organization.suspendedAt,
          })
          .from(chatOpsEndpoints)
          .innerJoin(issueScopes, eq(issueScopes.id, chatOpsEndpoints.scopeId))
          .innerJoin(organization, eq(organization.id, chatOpsEndpoints.orgId))
          .where(and(eq(chatOpsEndpoints.id, endpointId), eq(chatOpsEndpoints.enabled, true))),
      );
      return endpoint ?? (yield* notFound());
    });
    type Endpoint = Effect.Success<ReturnType<typeof findEndpoint>>;

    /** The rule of the message or else of the endpoint, when it can run on this new issue. */
    const pickRule = async (
      tx: CloudDb.CloudDatabase,
      endpoint: Endpoint,
      issueId: string,
      { dispatch, ruleId }: Filed,
    ) => {
      if (dispatch === false) return undefined;
      const wanted = ruleId ?? endpoint.defaultRuleId;
      const [rule] =
        wanted !== null && isUuid(wanted)
          ? await tx
              .select()
              .from(issueDispatchRules)
              .where(
                and(
                  eq(issueDispatchRules.id, wanted),
                  eq(issueDispatchRules.scopeId, endpoint.scopeId),
                ),
              )
              .for("key share")
          : [];
      const problem = rule
        ? await ruleProblem(tx, rule, issueId, null)
        : "There is no such dispatch rule for this endpoint.";
      if (problem === undefined) return rule;
      // Whoever asked for an agent by name shall know that none starts, and files nothing.
      if (dispatch === true || ruleId !== undefined) throw invalid(problem);
      return undefined;
    };

    const file = (endpoint: Endpoint, filed: Filed, headers: AuditHeaders) =>
      db
        .transaction("file-chatops-issue", async (tx) => {
          const refused = await lockActiveOrg(tx, endpoint.orgId);
          if (refused) throw refused;
          // In here, so that a message whose issue could not be saved may be sent again.
          const { allowed: isFirst } = await consumeRateLimit(tx, {
            bucket: "chatops-delivery",
            subject: NodeCrypto.createHash("sha256")
              .update(`${endpoint.id}:${filed.deliveryId}`)
              .digest("base64url"),
            max: 1,
            windowSeconds: REPLAY_WINDOW_SECONDS,
          });
          if (!isFirst) return null;
          const created = await insertIssue(tx, endpoint.scopeId, {
            ...filed,
            labels: [...filed.labels, ...(endpoint.defaultLabel ? [endpoint.defaultLabel] : [])],
            authorUserId: null,
          });
          const rule = await pickRule(tx, endpoint, created.issue.id, filed);
          const queued: Array<DispatchRow> = [];
          if (rule) {
            queued.push(
              await queueDispatch(tx, {
                dispatched: created,
                work: rule,
                triggerSource: "chatops",
                requestedByUserId: null,
              }),
            );
          }
          queued.push(...(await queueTriggered(tx, created, "issue_created", null)));
          const issueKey = issueKeyOf(created);
          await recordAudit(tx, {
            action: "chatops.issue_created",
            orgId: endpoint.orgId,
            targetType: "issue",
            targetId: issueKey,
            metadata: {
              endpointId: endpoint.id,
              name: endpoint.name,
              provider: endpoint.provider,
            },
            headers,
          });
          await auditDispatches(tx, created, queued, headers);
          return { issueKey, dispatchIds: queued.map(({ id }) => id) };
        })
        .pipe(Effect.mapError((error) => (isRefusal(error.cause) ? error.cause : error)));

    return ChatOps.of({
      receive: Effect.fn("ChatOps.receive")(function* ({ endpointId, headers, body }) {
        if (!isUuid(endpointId)) return yield* notFound();
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
        // What cannot be valid for any provider never reaches the database.
        const mayBeSigned = Object.values(SIGNATURES).some(
          (format) =>
            headers.get(format.signature) !== null && isFresh(headers.get(format.timestamp), now),
        );
        if (!mayBeSigned) return yield* unsigned();
        // This one read has to come before the check: the endpoint holds the secret.
        const endpoint = yield* findEndpoint(endpointId);
        const format = SIGNATURES[endpoint.provider];
        const signature = headers.get(format.signature) ?? "";
        const timestamp = headers.get(format.timestamp);
        if (!isFresh(timestamp, now)) return yield* unsigned();
        // Dies when it was encrypted under a BETTER_AUTH_SECRET that is no longer listed.
        const secret = yield* Effect.sync(
          () =>
            decryptSecretWithFallback(
              authSecret,
              previousAuthSecrets,
              chatOpsSecretUse(endpoint.id),
              endpoint.secretEncrypted,
            ).plaintext,
        );
        const expected = NodeCrypto.createHmac("sha256", secret)
          .update(format.signed(timestamp))
          .update(body)
          .digest("hex");
        if (!matches(`${format.prefix}${expected}`, signature)) return yield* unsigned();
        if (endpoint.suspendedAt !== null) {
          return yield* new CabriCodeConflictError({ detail: "The organization is suspended." });
        }
        yield* enforceRateLimit(
          db,
          { bucket: "chatops", subject: endpoint.id, max: MAX_PER_MINUTE, windowSeconds: 60 },
          "Too many messages. Try again in a moment.",
        );

        const text = Buffer.from(body).toString("utf8");
        const slack = endpoint.provider === "slack";
        const contentType = headers.get("content-type")?.toLowerCase() ?? "";
        const message = yield* slack
          ? parseSlack(text, contentType, signature)
          : parseGeneric(text, signature);
        if ("reply" in message) return { status: 200, body: message.reply };

        const created = yield* file(endpoint, message.file, headers);
        if (created === null) {
          return {
            status: 200,
            body: slack ? ephemeral("This was filed already.") : { duplicate: true },
          };
        }
        const { issueKey, dispatchIds } = created;
        yield* stream.publish(endpoint.orgId, [
          { type: "issue", scopeKey: endpoint.scopeKey, issueKey },
        ]);
        const url = `${publicOrigin}/cabricode/issue/${issueKey}`;
        if (!slack) return { status: 201, body: { issueKey, url, dispatchIds } };
        const started = dispatchIds.length > 0 ? " An agent will start on it." : "";
        return { status: 200, body: ephemeral(`Filed ${issueKey}: ${url}${started}`) };
      }),
    });
  }),
);
