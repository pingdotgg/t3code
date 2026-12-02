import {
  KinAgentId,
  KinChatId,
  KinMessageId,
  type KinOrgId,
  KinPersonId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type { KinChatHub } from "../chat/KinChatHub.ts";
import type { KinChatRepository } from "../chat/KinChatRepository.ts";
import * as KinLevels from "../lead/KinLevels.ts";
import { directKey } from "../lead/LeadAccess.ts";
import * as Reach from "../lead/Reach.ts";
import { escapeMarkdown } from "../lead/routines.ts";
import { mayActAsOwner } from "../people/KinAccess.ts";
import { commentFailKey, ownerFlagKey } from "./boundIssue.ts";
import { blocksKey, headKey, receiptOf } from "./boundReview.ts";
import { CHECKS_OFFER, claimChecksOffer } from "./headChecks.ts";

/** A trigger's key as handled for an ask whose turn didn't finish: asking again retries it. */
export const UNFINISHED = "unfinished";

export const postedLine = (ref: string, head: string, url: string) =>
  `Review posted on ${ref} at ${head.slice(0, 7)}: ${url}`;
export const reviewAccessRefused = (ref: string) =>
  `Avalon Flow couldn't confirm GitHub access to ${ref}. Ask again once access is restored.`;
export const unfinishedLine = (ref: string) =>
  `The review of ${ref} did not finish. Ask again to retry.`;
const unsureLine = (ref: string) =>
  `Avalon Flow sent the review of ${ref} and GitHub didn't confirm it, so Avalon Flow won't send it again.`;
const TITLE_MAX = 120;

/**
 * A pull request's title as any line of Kin's carries it: one line, at most 120 characters, in
 * straight quotes with its own quotes made typographic, and never read as Markdown.
 */
const quotedTitle = (title: string) => {
  const chars = Array.from(
    title
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
      .trim()
      .replace(/"/g, "\u201d")
      .replace(/'/g, "\u2019"),
  );
  const line =
    chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join("")}\u2026` : chars.join("");
  return `"${escapeMarkdown(line)}"`;
};

/**
 * The owner's line on a review someone below his level asked for that blocks its pull request:
 * Kin's own words, its first sentence whole on a phone.
 */
export const blocksLine = (input: {
  readonly agent: string;
  readonly title: string;
  readonly ref: string;
  readonly author: string;
  readonly asker: string;
  readonly url: string;
}) =>
  `${input.agent} found something that blocks ${quotedTitle(input.title)} (${input.ref}), ${input.author}'s pull request, in the review ${input.asker} asked for: hold the merge until it is fixed. ${input.url}`;

/** The owner's line on Kin's own review of an outsider's pull request that blocks it. */
export const outsideBlocksLine = (input: {
  readonly agent: string;
  readonly title: string;
  readonly ref: string;
  readonly author: string;
  readonly url: string;
}) =>
  `${input.agent} found something that blocks ${quotedTitle(input.title)} (${input.ref}), opened by ${input.author} from outside the company: hold the merge until it is fixed. ${input.url}`;

/** The owner's line on Kin's own review of an outsider's pull request that didn't surely post. */
export const outsideLine = (
  ref: string,
  receipt: Exclude<ReturnType<typeof receiptOf>, { _tag: "posted" }>,
  pullUrl: string,
) =>
  receipt._tag === "unknown"
    ? `Avalon Flow sent a review of ${ref}, opened by someone outside the company, and GitHub didn't confirm it: ${pullUrl}`
    : `The review of ${ref}, opened by someone outside the company, did not post: ${pullUrl}`;

/**
 * An asked review queued before its event carried the asker's chat: the claim gives it their
 * direct chat with the agent, found as an ask finds it (`reviewAsk.ts`), or ends it unheard when
 * that chat or the person is gone, so its turn never answers the owner's chat as theirs.
 */
export const fillAskedChats = Effect.fn("KinGitHubReviewAsk.fillChats")(function* (
  orgId: KinOrgId,
  agentId: KinAgentId,
) {
  const sql = yield* SqlClient.SqlClient;
  const queued = yield* sql<{ eventId: string; personId: string }>`SELECT event_id AS "eventId",
      json_extract(json, '$.askedBy') AS "personId"
    FROM kin_events WHERE org_id = ${orgId} AND agent_id = ${agentId} AND state = 'queued'
      AND tag = 'github' AND json_extract(json, '$.askedBy') IS NOT NULL
      AND json_extract(json, '$.chatId') IS NULL
    ORDER BY event_id`;
  for (const event of queued) {
    const personId = KinPersonId.make(event.personId);
    const [chat] = yield* sql<{ chatId: string }>`SELECT c.chat_id AS "chatId" FROM kin_chats c
      JOIN kin_people p ON p.org_id = c.org_id AND p.person_id = ${personId}
        AND p.removed_at IS NULL
      WHERE c.org_id = ${orgId} AND c.kind = 'direct' AND c.archived_at IS NULL
        AND c.direct_key = ${directKey(personId, agentId)}
        AND EXISTS (SELECT 1 FROM kin_chat_members m WHERE m.org_id = c.org_id
          AND m.chat_id = c.chat_id AND m.principal_kind = 'person' AND m.person_id = ${personId}
          AND m.left_at IS NULL)
      ORDER BY c.chat_id LIMIT 1`;
    if (chat !== undefined) {
      yield* sql`UPDATE kin_events SET json = json_set(json, '$.chatId', ${chat.chatId})
        WHERE org_id = ${orgId} AND event_id = ${event.eventId} AND state = 'queued'`;
      continue;
    }
    const reason = "skipped: the person who asked, or their chat with the agent, is gone";
    yield* sql`UPDATE kin_events SET state = 'expired', json = json_set(json, '$._skipped', ${reason})
      WHERE org_id = ${orgId} AND event_id = ${event.eventId} AND state = 'queued'`;
    yield* Effect.logInfo("Kin asked review skipped", { eventId: event.eventId, reason });
  }
});

const notice = Effect.fn("KinGitHubReviewAsk.notice")(function* (
  deps: {
    readonly repo: KinChatRepository["Service"];
    readonly hub: Option.Option<KinChatHub["Service"]>;
  },
  input: {
    readonly orgId: KinOrgId;
    readonly chatId: KinChatId;
    readonly id: string;
    readonly body: string;
    readonly now: string;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  // Posted already, by an earlier settlement of the same event: any other failure is a failure.
  const [there] = yield* sql`SELECT 1 AS present FROM kin_messages
    WHERE org_id = ${input.orgId} AND message_id = ${input.id}`;
  if (there !== undefined) return;
  const posted = yield* deps.repo.insertMessage({
    orgId: input.orgId,
    chatId: input.chatId,
    // Fixed words from Kin's own records.
    audience: "chat",
    messageId: KinMessageId.make(input.id),
    author: { _tag: "system" },
    kind: "system",
    body: input.body,
    intent: null,
    mentions: [],
    replyTo: null,
    widgetId: null,
    floorRunId: null,
    status: "posted",
    sentBy: null,
    clientMessageId: null,
    createdAt: input.now,
    editedAt: null,
  });
  if (Option.isSome(deps.hub))
    yield* sql.afterCommit(
      deps.hub.value.publish({ type: "message.posted", orgId: input.orgId, message: posted }),
    );
});

/**
 * Run by the queue in the transaction that ends these events, from the receipt each review's post
 * left on its head: a review someone asked for is told in their own chat with the agent, or as not
 * finished, which frees its head for the next ask, and a block of it in the owner's chat; one of an
 * outsider's pull request is told in the owner's chat, as the model's own words never are.
 */
export const settleReviews = Effect.fn("KinGitHubReviewAsk.settle")(function* (
  deps: {
    readonly repo: Option.Option<KinChatRepository["Service"]>;
    readonly hub: Option.Option<KinChatHub["Service"]>;
  },
  orgId: KinOrgId,
  eventIds: ReadonlyArray<string>,
) {
  if (eventIds.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const ended = yield* sql<{
    eventId: string;
    agentId: string;
    personId: string | null;
    key: string;
    repo: string;
    number: number;
    head: string | null;
    pullUrl: string;
    outside: number;
    ownerChatId: string | null;
    ownerPersonId: string | null;
    agentName: string | null;
    title: string | null;
    author: string | null;
    askerName: string | null;
    accessRefused: number;
    checks: string | null;
    offer: number | null;
  }>`SELECT e.event_id AS "eventId", e.agent_id AS "agentId",
      json_extract(e.json, '$.askedBy') AS "personId",
      json_extract(e.json, '$.trigger.key') AS key, json_extract(e.json, '$.repo') AS repo,
      json_extract(e.json, '$.trigger.number') AS number,
      json_extract(e.json, '$.trigger.pull.headSha') AS head,
      json_extract(e.json, '$.trigger.url') AS "pullUrl",
      (json_extract(e.json, '$.trigger.inside') = 0
        AND json_extract(e.json, '$.trigger.kind') IN ('review', 'review_request')) AS outside,
      l.owner_chat_id AS "ownerChatId", a.owner_person_id AS "ownerPersonId",
      l.name AS "agentName", json_extract(e.json, '$.trigger.title') AS title,
      COALESCE(ap.display_name, json_extract(e.json, '$.trigger.author')) AS author,
      p.display_name AS "askerName",
      json_extract(e.json, '$._reviewAccessRefusedIn') IS e.wakeup_id
        AND e.wakeup_id IS NOT NULL AS "accessRefused",
      json_extract(e.json, '$._reviewChecks.line') AS checks,
      json_extract(e.json, '$._reviewChecks.offer') AS offer
    FROM kin_events e
    LEFT JOIN kin_leads l ON l.org_id = e.org_id AND l.agent_id = e.agent_id
    LEFT JOIN kin_agents a ON a.org_id = e.org_id AND a.agent_id = e.agent_id
    LEFT JOIN kin_people p ON p.org_id = e.org_id AND p.person_id = json_extract(e.json, '$.askedBy')
    LEFT JOIN kin_people ap ON ap.org_id = e.org_id AND ap.removed_at IS NULL
      AND lower(ap.github_login) = lower(json_extract(e.json, '$.trigger.author'))
    WHERE e.org_id = ${orgId} AND e.event_id IN ${sql.in(eventIds)} AND e.tag = 'github'
      AND (json_extract(e.json, '$.askedBy') IS NOT NULL
        OR (json_extract(e.json, '$.trigger.inside') = 0
          AND json_extract(e.json, '$.trigger.kind') IN ('review', 'review_request')))
    ORDER BY e.event_id`;
  const now = DateTime.formatIso(yield* DateTime.now);
  for (const event of ended) {
    const ref = `${event.repo}#${event.number}`;
    const key = event.head === null ? event.key : headKey(event.repo, event.number, event.head);
    const [row] = yield* sql<{ url: string | null }>`SELECT review_url AS url
      FROM kin_github_handled WHERE org_id = ${orgId} AND trigger_key = ${key}`;
    const receipt = receiptOf(row?.url ?? null);
    const [blocks] = yield* sql`SELECT 1 AS present FROM kin_github_handled
      WHERE org_id = ${orgId} AND trigger_key = ${blocksKey(key)}`;
    if (event.personId !== null && receipt._tag === "none")
      yield* sql`UPDATE kin_github_handled SET outcome = ${UNFINISHED}
        WHERE org_id = ${orgId} AND trigger_key = ${event.key} AND outcome = 'woke'
          AND review_url IS NULL`;
    if (Option.isNone(deps.repo)) continue;
    const agentId = KinAgentId.make(event.agentId);
    // Kin's own review of an outsider's pull request: the model's words go nowhere, so Kin tells
    // the owner of a block or a post not made, and nothing of a clean one.
    const outsideBody =
      event.outside !== 1 || event.personId !== null
        ? undefined
        : receipt._tag !== "posted"
          ? outsideLine(ref, receipt, event.pullUrl)
          : blocks === undefined
            ? undefined
            : outsideBlocksLine({
                agent: event.agentName ?? "The agent",
                title: event.title ?? ref,
                ref,
                author: event.author ?? "someone",
                url: receipt.url,
              });
    if (outsideBody !== undefined && event.ownerChatId !== null)
      yield* notice(
        { repo: deps.repo.value, hub: deps.hub },
        {
          orgId,
          chatId: KinChatId.make(event.ownerChatId),
          id: `kin-review-outside:${event.eventId}`,
          body: outsideBody,
          now,
        },
      );
    if (event.personId === null) continue;
    const personId = KinPersonId.make(event.personId);
    // A block is the owner's to hear when nobody at his level asked: he holds the merge.
    if (
      receipt._tag === "posted" &&
      blocks !== undefined &&
      event.ownerChatId !== null &&
      !(yield* mayActAsOwner(orgId, personId, { personId: event.ownerPersonId ?? "" }))
    )
      yield* notice(
        { repo: deps.repo.value, hub: deps.hub },
        {
          orgId,
          chatId: KinChatId.make(event.ownerChatId),
          id: `kin-review-blocks:${event.eventId}`,
          body: blocksLine({
            agent: event.agentName ?? "The agent",
            title: event.title ?? ref,
            ref,
            author: event.author ?? "someone",
            asker: event.askerName ?? "someone",
            url: receipt.url,
          }),
          now,
        },
      );
    // Their direct chat, both still in it and the agent not muted there.
    const [chat] = yield* sql<{ chatId: string; ownerChat: number }>`SELECT c.chat_id AS "chatId",
        c.chat_id = l.owner_chat_id AS "ownerChat"
      FROM kin_chats c JOIN kin_leads l ON l.org_id = c.org_id AND l.agent_id = ${agentId}
      WHERE c.org_id = ${orgId} AND c.kind = 'direct' AND c.archived_at IS NULL
        AND c.direct_key = ${directKey(personId, agentId)}
        AND EXISTS (SELECT 1 FROM kin_chat_members m WHERE m.org_id = c.org_id
          AND m.chat_id = c.chat_id AND m.principal_kind = 'person' AND m.person_id = ${personId}
          AND m.left_at IS NULL)
        AND EXISTS (SELECT 1 FROM kin_chat_members m WHERE m.org_id = c.org_id
          AND m.chat_id = c.chat_id AND m.principal_kind = 'agent' AND m.agent_id = ${agentId}
          AND m.left_at IS NULL AND (m.muted_until IS NULL OR m.muted_until <= ${now}))
      ORDER BY c.chat_id LIMIT 1`;
    if (chat === undefined) continue;
    if (!(yield* Reach.reaches(orgId, Reach.person(personId), Reach.agent(agentId)))) continue;
    const chatId = KinChatId.make(chat.chatId);
    if (
      chat.ownerChat !== 1 &&
      !KinLevels.atLeast(yield* KinLevels.effectiveLevel({ orgId, agentId, chatId }), "L1")
    )
      continue;
    yield* notice(
      { repo: deps.repo.value, hub: deps.hub },
      {
        orgId,
        chatId,
        id: `kin-review-settled:${event.eventId}`,
        body:
          receipt._tag === "posted"
            ? `${postedLine(ref, event.head ?? "", receipt.url)}${
                event.checks === null ? "" : `\n\n${event.checks}`
              }${event.offer === 1 && (yield* claimChecksOffer(orgId, event.repo)) ? `\n\n${CHECKS_OFFER}` : ""}`
            : receipt._tag === "unknown"
              ? unsureLine(ref)
              : event.accessRefused === 1
                ? reviewAccessRefused(ref)
                : unfinishedLine(ref),
        now,
      },
    );
  }
});

const TRIAGE_OWNER = {
  security: "reads as a security report",
  data_loss: "reports lost data",
  decision: "asks for something only you can decide",
  rule: "is one your standing rules ask to hear of",
} as const;

export const settleTriage = Effect.fn("KinGitHubIssue.settle")(function* (
  deps: Parameters<typeof settleReviews>[0],
  orgId: KinOrgId,
  eventIds: ReadonlyArray<string>,
) {
  if (eventIds.length === 0 || Option.isNone(deps.repo)) return;
  const sql = yield* SqlClient.SqlClient;
  const ended = yield* sql<{
    key: string;
    repo: string;
    number: number;
    issueUrl: string;
    outside: number;
    ownerChatId: string;
    title: string;
    author: string;
    url: string | null;
  }>`SELECT json_extract(e.json, '$.repo') AS repo,
      json_extract(e.json, '$.trigger.key') AS key,
      json_extract(e.json, '$.trigger.number') AS number,
      json_extract(e.json, '$.trigger.url') AS "issueUrl",
      json_extract(e.json, '$.trigger.inside') = 0 AS outside,
      l.owner_chat_id AS "ownerChatId",
      json_extract(e.json, '$.trigger.title') AS title,
      COALESCE(ap.display_name, json_extract(e.json, '$.trigger.author')) AS author,
      h.review_url AS url
    FROM kin_events e
    JOIN kin_leads l ON l.org_id = e.org_id AND l.agent_id = e.agent_id
    LEFT JOIN kin_people ap ON ap.org_id = e.org_id AND ap.removed_at IS NULL
      AND lower(ap.github_login) = lower(json_extract(e.json, '$.trigger.author'))
    LEFT JOIN kin_github_handled h ON h.org_id = e.org_id
      AND h.trigger_key = json_extract(e.json, '$.trigger.key')
    WHERE e.org_id = ${orgId} AND e.event_id IN ${sql.in(eventIds)} AND e.tag = 'github'
      AND json_extract(e.json, '$.trigger.item') = 'issue'
      AND json_extract(e.json, '$.trigger.kind') IN ('triage', 'triage_reply')
      AND l.owner_chat_id IS NOT NULL
    ORDER BY e.event_id`;
  const now = DateTime.formatIso(yield* DateTime.now);
  for (const event of ended) {
    const { key, repo, number, issueUrl, title, author } = event;
    const receipt = receiptOf(event.url);
    const ref = `${repo}#${number}`;
    const origin = event.outside === 1 ? " from outside the company" : "";
    const [flag] = yield* sql<{ outcome: keyof typeof TRIAGE_OWNER | "failed" }>`
      SELECT outcome FROM kin_github_handled WHERE org_id = ${orgId}
      AND trigger_key IN (${ownerFlagKey(key)}, ${commentFailKey(key)})
      ORDER BY trigger_key = ${ownerFlagKey(key)} DESC LIMIT 1`;
    const body =
      flag !== undefined && flag.outcome !== "failed"
        ? `${quotedTitle(title)} (#${number}) on ${repo}, ${escapeMarkdown(author)}'s new issue${origin}, ${TRIAGE_OWNER[flag.outcome]}: ${receipt._tag === "posted" ? receipt.url : issueUrl}`
        : receipt._tag === "unknown"
          ? `Avalon Flow sent a reply to ${ref} and GitHub didn't confirm it: ${issueUrl}`
          : receipt._tag === "none" && flag?.outcome === "failed"
            ? `The reply to ${ref}, a new issue${origin}, did not post: ${issueUrl}`
            : undefined;
    if (body !== undefined)
      yield* notice(
        { repo: deps.repo.value, hub: deps.hub },
        {
          orgId,
          chatId: KinChatId.make(event.ownerChatId),
          id: `kin-triage:${repo.toLowerCase()}#${number}`,
          body,
          now,
        },
      );
  }
});
