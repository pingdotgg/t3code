import {
  KinAgentId,
  KinChatError,
  KinChatId,
  type KinEvent,
  type KinOrgId,
  KinPersonId,
  KinWakeupId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { peopleBehind, SHARED_REFUSAL, turnChat } from "../lead/Audience.ts";
import { teammatesLimited } from "../lead/KinBudget.ts";
import * as LeadAccess from "../lead/LeadAccess.ts";
import { resolveLead } from "../lead/LeadMemory.ts";
import * as Reach from "../lead/Reach.ts";
import { toolAdmitted } from "../lead/SharedTools.ts";
import { isOwnerHimself, KIN_OWN_REFUSAL, kinOwnTurn, mayActAsOwner } from "../people/KinAccess.ts";
import { reviewAccessRefused } from "./askedFor.ts";
import { blocksKey, boundReview, headKey, POSTING, receiptOf } from "./boundReview.ts";
import {
  type ApiAnswer,
  agentPostsOf,
  botLoginOf,
  claimTrigger,
  FIRST_REVIEW_HEAD,
  KinGitHubApi,
  ownerGitHubReview,
  PER_THREAD_HOURLY,
  postedResult,
  sendReview,
  DIFF_CAP,
  readDiff,
  pieceEnd,
  wholeDiff,
  readThread,
  reclaimable,
  writesTo,
} from "./GitHubWatch.ts";
import { decideTriggers } from "./githubTriggers.ts";
import {
  CHECKS_OFFER,
  checkAuthorLinked,
  checksAt,
  checksFollowUp,
  checksLine,
  claimChecksOffer,
} from "./headChecks.ts";
import { companyRepo, isMemoryRepo, repoList } from "./githubWatchStore.ts";
import { gitHubApp } from "./KinGitHubApp.ts";

/**
 * A person's request, in their own chat with an agent, for a review of pull requests on the
 * company's watched repos they can read. It enters the watch's own path (`claimTrigger`) as a
 * re-requested review would: same lane, key and caps, a turn with no shell bound to that pull
 * request and head, and the outcome told to them from the post's receipt (`askedFor.ts`).
 */

export const AskInput = Schema.Struct({
  repo: Schema.optional(Schema.String.annotate({ description: "owner/name." })),
  number: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
export const AskResult = Schema.Struct({
  pulls: Schema.Array(
    Schema.Struct({
      repo: Schema.String,
      number: Schema.Int,
      head: Schema.String,
      outcome: Schema.String,
    }),
  ),
  next: Schema.String,
});

const LIST_PAGE = 100;
const QUEUED = "queued";
const NOTHING = "Nothing was started.";
const short = (sha: string) => sha.slice(0, 7);

export const ASK_REFUSAL = {
  chat: `A review is asked for only in a person's own direct chat with you. ${NOTHING}`,
  restricted: (name: string, agent: string) =>
    `${name} and ${agent} can't message each other. The owner can lift that. ${NOTHING}`,
  limit: (name: string) =>
    `${name} has reached today's limit. They can ask again later. ${NOTHING}`,
  disconnected: `GitHub isn't connected to Avalon Flow. The owner or a co-owner connects it in Settings, Connections, GitHub. ${NOTHING}`,
  unreachable: `Avalon Flow couldn't reach GitHub just now. ${NOTHING}`,
  memory: (repo: string) =>
    `${repo} is Avalon Flow's memory repo, which Avalon Flow never reviews. ${NOTHING}`,
  unwatched: (repo: string, ownerLevel: boolean) =>
    `${repo} isn't a repo Avalon Flow watches, so nothing was started. ${ownerLevel ? "They add it in Settings, Connections." : "Only the owner can add it, in Settings, Connections: pass them that one step now with kin_relay, the step and the repo first, then who asked. Nothing brings it back to you: tell the asker it is with them and to ask again once it is added."}`,
  noLogin: (name: string) =>
    `Avalon Flow can review only named public repos for ${name} until the owner or a co-owner sets a GitHub username in Team. ${NOTHING}`,
} as const;
export const PULL_REFUSAL = {
  missing: `Avalon Flow can't find this pull request. ${NOTHING}`,
  closed: `It isn't open. ${NOTHING}`,
  draft: `It is a draft: mark it ready and ask again. ${NOTHING}`,
  kins: `Avalon Flow wrote it, so Avalon Flow doesn't review it. ${NOTHING}`,
  capped: `Avalon Flow has worked on it ${PER_THREAD_HOURLY} times this past hour. Ask again later. ${NOTHING}`,
  diff: `Avalon Flow couldn't read that pull request's changes just now. ${NOTHING}`,
  underWay: "a review of this head is already under way",
  refused: "GitHub refused for now",
  already: (sha: string) => `already reviewed at ${short(sha)}; nothing new since`,
} as const;
export const POST_REFUSAL = {
  other: (ref: string) =>
    `This turn reviews only ${ref}, the pull request someone asked for. Nothing was posted.`,
  only: (ref: string) => `This turn reviews only ${ref}. Nothing was posted.`,
  again: (ref: string) => `The review of ${ref} is already posted. Nothing more was posted.`,
  unsure: (ref: string) =>
    `A review of ${ref} was sent and GitHub never said whether it took it, so Avalon Flow sends no other. Nothing was posted.`,
  unknown: (ref: string) =>
    `GitHub didn't say whether it took the review of ${ref}, so Avalon Flow won't send it again. It may be on the pull request.`,
} as const;

const OpenPull = Schema.Struct({
  number: Schema.Int,
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  head: Schema.Struct({ sha: Schema.String }),
});
const decodeOpenPulls = Schema.decodeUnknownOption(Schema.Array(OpenPull));
const decodeVisibility = Schema.decodeUnknownOption(Schema.Struct({ private: Schema.Boolean }));

const refuse = (message: string) =>
  Effect.fail(new KinChatError({ reason: "not_allowed", message }));

/**
 * Whether a person may see `repo` on GitHub: it is public, or the GitHub username on their Kin
 * profile is a collaborator there; the owner's own ask reads as the connected login. GitHub's
 * answer when it gave none. The one check for both a review ask and `kin_github_read`.
 */
export const maySee = Effect.fn("KinGitHubReviewAsk.mayAsk")(function* (
  get: (path: string) => Effect.Effect<ApiAnswer>,
  repo: string,
  who: { readonly himself: boolean; readonly login: string | null },
) {
  if (who.himself) return "yes" as const;
  const answer = yield* get(`repos/${repo}`);
  const visibility = answer.status === 200 ? decodeVisibility(answer.body) : Option.none();
  if (Option.isNone(visibility)) return answer;
  if (!visibility.value.private) return "yes" as const;
  if (who.login === null) return "no" as const;
  const member = yield* get(`repos/${repo}/collaborators/${encodeURIComponent(who.login)}`);
  return member.status === 204
    ? ("yes" as const)
    : member.status === 404
      ? ("no" as const)
      : member;
});

const mayReadAskedReview = Effect.fn("KinGitHubReviewAsk.mayRead")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: string;
  readonly askedBy: string;
  readonly repo: string;
}) {
  if (yield* isMemoryRepo(input.repo)) return false;
  const sql = yield* SqlClient.SqlClient;
  const [asker] = yield* sql<{ login: string | null; owner: string }>`SELECT
      p.github_login AS login, a.owner_person_id AS owner
    FROM kin_people p JOIN kin_agents a ON a.org_id = p.org_id AND a.agent_id = ${input.agentId}
    WHERE p.org_id = ${input.orgId} AND p.person_id = ${input.askedBy} AND p.removed_at IS NULL`;
  if (asker === undefined) return false;
  const api = yield* KinGitHubApi;
  if ((yield* api.connected()) === null) return false;
  const himself = isOwnerHimself({ personId: asker.owner }, input.askedBy);
  const get = (path: string) => api.call({ path });
  if ((yield* maySee(get, input.repo, { himself, login: asker.login })) !== "yes") return false;
  // The connected login must still reach the repo before a queued excerpt is used.
  return !himself || (yield* get(`repos/${input.repo}`)).status === 200;
});

/** Before the prompt receives the queued excerpt. The queue's settlement tells the asker. */
export const askedReviewMayStart = Effect.fn("KinGitHubReviewAsk.mayStart")(function* (
  event: Extract<KinEvent, { _tag: "github" }>,
  wakeupId: KinWakeupId,
) {
  if (event.askedBy === undefined) return true;
  if (yield* mayReadAskedReview({ ...event, askedBy: event.askedBy })) return true;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE kin_events SET json = json_set(json, '$._reviewAccessRefusedIn', ${wakeupId})
    WHERE org_id = ${event.orgId} AND event_id = ${event.eventId}
      AND wakeup_id = ${wakeupId} AND state = 'claimed'`;
  return false;
});

/** The one person whose own direct chat with this agent the turn answers, or undefined. */
export const askerOf = Effect.fn("KinGitHubReviewAsk.asker")(function* (turn: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly wakeupId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const chat = yield* turnChat(turn);
  if (chat === undefined || !chat.asked) return undefined;
  const suffix = `:${turn.agentId}`;
  const [direct] = yield* sql<{ key: string | null }>`SELECT direct_key AS key FROM kin_chats
    WHERE org_id = ${turn.orgId} AND chat_id = ${chat.chatId} AND kind = 'direct'
      AND archived_at IS NULL`;
  if (direct?.key == null || !direct.key.endsWith(suffix)) return undefined;
  const personId = KinPersonId.make(direct.key.slice(0, -suffix.length));
  const behind = yield* peopleBehind(turn);
  if (
    behind === undefined ||
    !behind.askers.has(personId) ||
    [...behind.readers, ...behind.askers].some((person) => person !== personId)
  )
    return undefined;
  const [person] = yield* sql<{ name: string; login: string | null }>`SELECT
      display_name AS name, github_login AS login FROM kin_people
    WHERE org_id = ${turn.orgId} AND person_id = ${personId} AND removed_at IS NULL`;
  return person === undefined
    ? undefined
    : { personId, chatId: KinChatId.make(chat.chatId), ...person };
});

/**
 * Which pull requests a person's ask names, checked, and each one that passes queued as the watch
 * queues a re-requested review. The server decides which and whether; the model only asks.
 */
export const askReview = Effect.fn("KinGitHubReviewAsk.ask")(function* (
  scope: McpInvocationScope,
  input: typeof AskInput.Type,
) {
  const lead = yield* resolveLead(scope);
  if (!(yield* toolAdmitted(lead, "kin_github_review_ask", input)))
    return yield* refuse(SHARED_REFUSAL);
  const sql = yield* SqlClient.SqlClient;
  const { orgId } = lead;
  const agentId = KinAgentId.make(lead.agentId);
  const asker = yield* askerOf(lead);
  if (asker === undefined) return yield* refuse(ASK_REFUSAL.chat);
  const [agent] = yield* sql<{ name: string; ownerPersonId: string }>`SELECT l.name,
      a.owner_person_id AS "ownerPersonId" FROM kin_leads l
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
    WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId}`;
  const agentName = agent?.name ?? "this agent";
  const owner = { personId: agent?.ownerPersonId ?? "" };
  if (
    (yield* Reach.mayReach(orgId, Reach.person(asker.personId), Reach.agent(agentId))) !== "allowed"
  )
    return yield* refuse(ASK_REFUSAL.restricted(asker.name, agentName));
  const now = yield* Clock.currentTimeMillis;
  // Each review is a turn of theirs, counted as ChatWake counts their messages, owner-level never.
  const exempt = yield* mayActAsOwner(orgId, asker.personId, owner);
  const dailyTurns = yield* LeadAccess.dailyTurns;
  const overLimit = exempt
    ? Effect.succeed(false)
    : Effect.gen(function* () {
        if (!(yield* teammatesLimited(orgId))) return false;
        const used = yield* LeadAccess.recentTurns({ orgId, personId: asker.personId, now });
        return used.turns >= dailyTurns;
      });
  if (yield* overLimit) return yield* refuse(ASK_REFUSAL.limit(asker.name));

  const api = yield* KinGitHubApi;
  const account = yield* api.connected();
  if (account === null) return yield* refuse(ASK_REFUSAL.disconnected);
  const get = (path: string, headers?: Record<string, string>) =>
    api.call({ path, ...(headers === undefined ? {} : { headers }) });
  // The connected login is the owner's: his own ask reads as him, anyone else's as themselves.
  const himself = isOwnerHimself(owner, asker.personId);
  const login = asker.login ?? (himself ? account.login : null);
  const mayAsk = (repo: string) =>
    maySee(get, repo, { himself, login }).pipe(
      Effect.map((may) => (typeof may === "string" ? may : ("error" as const))),
    );
  // One answer for a repo they may not ask about and one Kin doesn't watch.
  const notAllowed = (repo: string) =>
    login === null ? ASK_REFUSAL.noLogin(asker.name) : ASK_REFUSAL.unwatched(repo, exempt);
  const watched = (yield* repoList(orgId)).filter((repo) => repo.watched);
  const repos: Array<string> = [];
  if (input.repo !== undefined) {
    const repo = input.repo.trim();
    if (yield* isMemoryRepo(repo)) return yield* refuse(ASK_REFUSAL.memory(repo));
    const entry = watched.find((one) => one.repo.toLowerCase() === repo.toLowerCase());
    if (entry === undefined) return yield* refuse(notAllowed(repo));
    const may = yield* mayAsk(entry.repo);
    if (may === "error") return yield* refuse(ASK_REFUSAL.unreachable);
    if (may === "no") return yield* refuse(notAllowed(repo));
    repos.push(entry.repo);
  } else {
    if (login === null) return yield* refuse(ASK_REFUSAL.noLogin(asker.name));
    for (const entry of watched) {
      const may = yield* mayAsk(entry.repo);
      if (may === "error") return yield* refuse(ASK_REFUSAL.unreachable);
      if (may === "yes") repos.push(entry.repo);
    }
  }

  // One PR by repo and number; otherwise the open ones there, theirs unless Kin has no login.
  const candidates: Array<{ repo: string; number: number; head: string }> = [];
  const cut: Array<string> = [];
  if (input.repo !== undefined && input.number !== undefined)
    candidates.push({ repo: repos[0]!, number: input.number, head: "" });
  else
    for (const repo of repos) {
      const answer = yield* get(`repos/${repo}/pulls?state=open&per_page=${LIST_PAGE}`);
      const open = answer.status === 200 ? decodeOpenPulls(answer.body) : Option.none();
      if (Option.isNone(open)) return yield* refuse(ASK_REFUSAL.unreachable);
      if (open.value.length >= LIST_PAGE) cut.push(repo);
      for (const pull of open.value)
        if (
          (login === null || pull.user?.login.toLowerCase() === login.toLowerCase()) &&
          (input.number === undefined || pull.number === input.number)
        )
          candidates.push({ repo, number: pull.number, head: pull.head.sha });
    }
  candidates.sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);

  const app = yield* gitHubApp;
  const bot = yield* botLoginOf(app);
  const posts = yield* agentPostsOf(
    yield* Effect.serviceOption(ServerConfig),
    yield* Effect.serviceOption(FileSystem.FileSystem),
  );
  /** What is known of a head: undefined while it may be claimed, else what to tell them. */
  const told = Effect.fn("KinGitHubReviewAsk.told")(function* (
    repo: string,
    number: number,
    head: string,
  ) {
    const key = headKey(repo, number, head);
    const [row] = yield* sql<{ outcome: string; at: number; url: string | null }>`
      SELECT outcome, at, review_url AS url FROM kin_github_handled
      WHERE org_id = ${orgId} AND trigger_key = ${key}`;
    if (row === undefined || reclaimable(row, now)) return undefined;
    if (row.outcome === "capped") return PULL_REFUSAL.capped;
    // The watch's first look at a PR holds its head under the PR's own first-review key.
    const ran = row.outcome === FIRST_REVIEW_HEAD ? `review:${repo.toLowerCase()}#${number}` : key;
    const [event] = yield* sql<{ state: string; checks: string | null; offer: number | null }>`
      SELECT state, json_extract(json, '$._reviewChecks.line') AS checks,
        json_extract(json, '$._reviewChecks.offer') AS offer FROM kin_events
      WHERE org_id = ${orgId} AND tag = 'github' AND json_extract(json, '$.trigger.key') = ${ran}
      ORDER BY queued_at DESC, rowid DESC LIMIT 1`;
    if (event?.state === "queued" || event?.state === "claimed") return PULL_REFUSAL.underWay;
    const already = PULL_REFUSAL.already(head);
    if (receiptOf(row.url)._tag !== "posted" || event?.checks == null) return already;
    const offer = event.offer === 1 && (yield* claimChecksOffer(orgId, repo));
    return `${already}\n\n${event.checks}${offer ? `\n\n${CHECKS_OFFER}` : ""}`;
  });
  const pulls: Array<(typeof AskResult.Type)["pulls"][number]> = [];
  let queued = 0;
  // Once GitHub refuses Kin for now, the rest aren't asked of it: each reads as refused.
  let refused: { readonly until: number | undefined } | undefined;
  for (const candidate of candidates) {
    const line = (outcome: string, head = candidate.head) =>
      pulls.push({ repo: candidate.repo, number: candidate.number, head: short(head), outcome });
    if (refused !== undefined) {
      line(PULL_REFUSAL.refused);
      continue;
    }
    // A head already handled reads as that with no call to GitHub.
    const known =
      candidate.head === ""
        ? undefined
        : yield* told(candidate.repo, candidate.number, candidate.head);
    if (known !== undefined) {
      line(known);
      continue;
    }
    if (yield* overLimit) {
      line(ASK_REFUSAL.limit(asker.name));
      continue;
    }
    const read = yield* readThread(
      get,
      { repo: candidate.repo, number: candidate.number, reviewRequested: true },
      now,
    );
    if (read !== undefined && "refused" in read) {
      refused = read.refused;
      line(PULL_REFUSAL.refused);
      continue;
    }
    const thread = read?.thread;
    if (thread === undefined || thread.item !== "pull" || thread.pull === undefined) {
      line(PULL_REFUSAL.missing);
      continue;
    }
    const pull = thread.pull;
    const facts = (outcome: string) => line(outcome, pull.headSha);
    if (!thread.open) {
      facts(PULL_REFUSAL.closed);
      continue;
    }
    if (thread.draft) {
      facts(PULL_REFUSAL.draft);
      continue;
    }
    // The watch's own decision for a review asked of the owner: none for Kin's own PRs.
    const inside =
      thread.author.toLowerCase() === account.login.toLowerCase() ||
      (yield* writesTo(get, thread.repo, thread.author)) === true;
    const trigger = decideTriggers(thread, {
      writes: (author) => inside && author.toLowerCase() === thread.author.toLowerCase(),
      ownerLogin: account.login,
      agents: [],
      defaultAgentId: agentId,
      mentions: false,
      since: Number.POSITIVE_INFINITY,
      draftSeen: false,
      botLogin: bot,
      agentPosts: posts,
    }).find((one) => one.kind === "review_request");
    if (trigger === undefined) {
      facts(PULL_REFUSAL.kins);
      continue;
    }
    const before = yield* told(thread.repo, thread.number, pull.headSha);
    if (before !== undefined) {
      facts(before);
      continue;
    }
    // This turn has no shell: the server reads the diff of the head it admits.
    const diff = yield* readDiff(get, thread.repo, {
      base: pull.baseSha ?? pull.baseRef,
      headSha: pull.headSha,
    });
    if (diff === undefined) {
      facts(PULL_REFUSAL.diff);
      continue;
    }
    const outcome = yield* claimTrigger({
      orgId,
      thread,
      trigger,
      ownerLogin: account.login,
      agentId,
      now,
      woken: 0,
      happenedAt: now,
      diff,
      askedBy: asker.personId,
      asked: { chatId: asker.chatId, wakeupId: KinWakeupId.make(lead.wakeupId) },
    });
    if (outcome === "woke") queued += 1;
    facts(
      outcome === "woke"
        ? QUEUED
        : outcome === "seen"
          ? ((yield* told(thread.repo, thread.number, pull.headSha)) ??
            PULL_REFUSAL.already(pull.headSha))
          : PULL_REFUSAL.capped,
    );
  }
  const refusedNote =
    refused === undefined
      ? ""
      : ` GitHub refused Avalon Flow's requests for now, so ${pulls
          .filter((pull) => pull.outcome === PULL_REFUSAL.refused)
          .map((pull) => `${pull.repo}#${pull.number}`)
          .join(", ")} weren't queued${
          refused.until === undefined
            ? ""
            : `; GitHub takes requests again in about ${Math.max(1, Math.ceil((refused.until - now) / 60_000))} minutes`
        }: tell them so, and to ask again then.`;
  const cutNote =
    cut.length === 0
      ? ""
      : ` ${cut.join(", ")} has more than ${LIST_PAGE} open pull requests and Kin read only the newest ${LIST_PAGE}: for another, ask by number.`;
  return {
    pulls,
    next:
      (pulls.length === 0
        ? `${asker.name} has no open pull requests there. ${NOTHING}`
        : queued > 0
          ? "Tell them each line as it reads. You haven't read a queued one yet: Kin tells them in this chat when its review is posted, or that it didn't finish."
          : "Tell them each line as it reads.") +
      refusedNote +
      cutNote,
  };
});

export const DiffInput = Schema.Struct({
  from: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "The character to read on from, as the diff or the last answer names it.",
    }),
  ),
});
export const DiffResult = Schema.Struct({
  diff: Schema.String,
  from: Schema.Int,
  to: Schema.Int,
  length: Schema.Int,
  next: Schema.String,
});
export const DIFF_REFUSAL = {
  unbound:
    "kin_github_diff reads only the pull request a review turn is for; read any other with gh. Nothing was read.",
  unread: "Avalon Flow couldn't read that pull request's changes just now. Nothing was read.",
} as const;
/** How `kin_github_diff` ends: the diff's end, or as far as GitHub's answer went. */
export const DIFF_NEXT = {
  end: "That is the end of the diff.",
  partial:
    "That is as far as Avalon Flow could read: GitHub's answer stopped there, so the rest of the diff stays unread and your review is partial.",
} as const;
const decodeRange = Schema.decodeUnknownOption(
  Schema.Struct({
    baseRef: Schema.String,
    baseSha: Schema.NullOr(Schema.String),
    from: Schema.NullOr(Schema.String),
    whole: Schema.NullOr(Schema.Number),
  }),
);

/**
 * `kin_github_diff`: the diff a review turn's prompt shows, read on in pieces from where it was
 * cut, of the same range at the same head, so a review with no shell can read all of it.
 */
export const readReviewDiff = Effect.fn("KinGitHubReviewAsk.diff")(function* (
  lead: { readonly orgId: KinOrgId; readonly agentId: string; readonly wakeupId: string },
  input: typeof DiffInput.Type,
) {
  const bound = yield* boundReview(lead);
  if (bound === undefined || bound.head === undefined) return yield* refuse(DIFF_REFUSAL.unbound);
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    askedBy: string | null;
    baseRef: string;
    baseSha: string | null;
    from: string | null;
    whole: number | null;
  }>`SELECT json_extract(json, '$.askedBy') AS "askedBy",
      json_extract(json, '$.trigger.pull.baseRef') AS "baseRef",
      json_extract(json, '$.trigger.pull.baseSha') AS "baseSha",
      json_extract(json, '$.trigger.pull.reReview.from') AS "from",
      json_extract(json, '$.trigger.pull.reReview.whole') AS whole
    FROM kin_events WHERE org_id = ${lead.orgId} AND event_id = ${bound.eventId}`;
  const range = decodeRange(row);
  if (Option.isNone(range)) return yield* refuse(DIFF_REFUSAL.unread);
  if (
    row?.askedBy != null &&
    !(yield* mayReadAskedReview({ ...lead, repo: bound.repo, askedBy: row.askedBy }))
  )
    return yield* refuse(reviewAccessRefused(`${bound.repo}#${bound.number}`));
  const api = yield* KinGitHubApi;
  const read = yield* wholeDiff(
    (path, headers) => api.call({ path, ...(headers === undefined ? {} : { headers }) }),
    bound.repo,
    {
      base:
        range.value.from !== null && range.value.whole !== 1
          ? range.value.from
          : (range.value.baseSha ?? range.value.baseRef),
      headSha: bound.head,
    },
  );
  if (read === undefined) return yield* refuse(DIFF_REFUSAL.unread);
  const { text, partial } = read;
  const from = Math.min(input.from ?? 0, text.length);
  const to = pieceEnd(text, Math.min(text.length, from + DIFF_CAP));
  return {
    diff: text.slice(from, to),
    from,
    to,
    length: text.length,
    next:
      to < text.length
        ? `More follows: call again with from ${to}.`
        : partial
          ? DIFF_NEXT.partial
          : DIFF_NEXT.end,
  };
});

/**
 * `kin_github_review`. A turn bound to one pull request at one head (`boundReview`) posts there
 * once, against that head, its receipt on the head's row. An asked or outside review posts only
 * there, an outside one as a comment only; a teammate's re-review may post elsewhere unbound, as it
 * has a shell. The head is claimed before anything is sent and kept unless GitHub refused it.
 */
export const postReview = Effect.fn("KinGitHubReviewAsk.post")(function* (
  lead: { readonly orgId: KinOrgId; readonly agentId: string; readonly wakeupId: string },
  input: Parameters<typeof sendReview>[1],
) {
  const bound = yield* boundReview(lead);
  if (bound === undefined) {
    if (yield* kinOwnTurn(lead.orgId, lead.agentId, lead.wakeupId))
      return yield* refuse(KIN_OWN_REFUSAL.review);
    return yield* ownerGitHubReview(lead, input);
  }
  const sql = yield* SqlClient.SqlClient;
  const ref = `${bound.repo}#${bound.number}`;
  if (input.repo.trim().toLowerCase() !== bound.repo.toLowerCase() || input.number !== bound.number)
    return bound.asked
      ? yield* refuse(POST_REFUSAL.other(ref))
      : bound.outside
        ? yield* refuse(POST_REFUSAL.only(ref))
        : yield* ownerGitHubReview(lead, input);
  const receipt = receiptOf(bound.url);
  if (receipt._tag !== "none")
    return yield* refuse(
      receipt._tag === "posted" ? POST_REFUSAL.again(ref) : POST_REFUSAL.unsure(ref),
    );
  if (bound.head === undefined || bound.head === "")
    return yield* refuse("Avalon Flow couldn't read the pull request's head. Nothing was posted.");
  const claimed = yield* sql`UPDATE kin_github_handled SET review_url = ${POSTING}
    WHERE org_id = ${lead.orgId} AND trigger_key = ${bound.key} AND review_url IS NULL
    RETURNING trigger_key`;
  if (claimed.length === 0) return yield* refuse(POST_REFUSAL.again(ref));
  // The queue sees the turn acted, so a failure after this isn't run again.
  yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash)
    VALUES (${lead.orgId}, ${lead.wakeupId}, ${`github-review:${bound.eventId}`},
      ${input.event ?? "COMMENT"})
    ON CONFLICT DO NOTHING`;
  // What the agent meant, by the head, which a requeued event keeps: a block is told (`askedFor.ts`).
  if (input.event === "REQUEST_CHANGES")
    yield* sql`INSERT INTO kin_github_handled (org_id, trigger_key, repo, number, agent_id, outcome, at)
      VALUES (${lead.orgId}, ${blocksKey(bound.key)}, ${bound.repo.toLowerCase()}, ${bound.number},
        ${lead.agentId}, 'blocks', ${yield* Clock.currentTimeMillis})
      ON CONFLICT DO NOTHING`;
  const giveBack = sql`UPDATE kin_github_handled SET review_url = NULL
    WHERE org_id = ${lead.orgId} AND trigger_key = ${bound.key} AND review_url = ${POSTING}`.pipe(
    Effect.andThen(
      sql`DELETE FROM kin_lead_tool_calls WHERE org_id = ${lead.orgId}
        AND wakeup_id = ${lead.wakeupId} AND call_key = ${`github-review:${bound.eventId}`}`,
    ),
    Effect.andThen(
      sql`DELETE FROM kin_github_handled WHERE org_id = ${lead.orgId}
        AND trigger_key = ${blocksKey(bound.key)}`,
    ),
  );
  // Nothing left this server before a failure here: the head is given back. An outsider's pull
  // request gets a comment only; whether it blocks is kept above, for the owner.
  const ours = yield* companyRepo(lead.orgId, bound.repo).pipe(Effect.tapError(() => giveBack));
  const checks =
    ours === undefined || input.body === undefined
      ? undefined
      : yield* checksAt(lead.orgId, ours.repo, bound.head);
  const [event] = yield* sql<{ author: string | null }>`
    SELECT json_extract(json, '$.trigger.author') AS author FROM kin_events
    WHERE org_id = ${lead.orgId} AND event_id = ${bound.eventId}
      AND json_extract(json, '$.trigger.inside') = 1
      AND json_extract(json, '$.trigger.pull.fork') = 0
  `.pipe(Effect.orElseSucceed(() => []));
  const inside = event?.author != null && (yield* checkAuthorLinked(lead.orgId, event.author));
  const line = checks === undefined ? undefined : checksLine(checks, bound.head, inside);
  const offer =
    ours !== undefined &&
    checks !== undefined &&
    (yield* checksFollowUp({ ...lead, repo: ours.repo, headSha: bound.head, checks }));
  const sent = yield* sendReview(
    lead,
    {
      ...input,
      ...(line === undefined ? {} : { body: `${input.body}\n\n${line}` }),
      ...(bound.outside ? { event: "COMMENT" } : {}),
    },
    bound.head,
  ).pipe(Effect.tapError(() => giveBack));
  if (sent === undefined) {
    yield* giveBack;
    return undefined;
  }
  switch (sent._tag) {
    case "posted":
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE kin_github_handled SET review_url = ${sent.url}
          WHERE org_id = ${lead.orgId} AND trigger_key = ${bound.key}`;
          if (line !== undefined)
            yield* sql`UPDATE kin_events
            SET json = json_set(json, '$._reviewChecks', json_object('line', ${line}, 'offer',
              ${offer ? 1 : 0} AND json_extract(json, '$.trigger.inside') = 1))
            WHERE org_id = ${lead.orgId} AND event_id = ${bound.eventId}`;
        }),
      );
      return postedResult(sent, bound.asked ? "asked" : bound.outside ? "outside" : "kins", line);
    case "refused":
      yield* giveBack;
      return yield* new KinChatError({ reason: sent.reason, message: sent.message });
    case "unknown":
      return yield* new KinChatError({
        reason: "unavailable",
        message: POST_REFUSAL.unknown(ref),
      });
  }
});
