import {
  KIN_TEXT_LOCALE,
  KinChatError,
  KinDay,
  KinPulseFact,
  KinPulseFamily,
  KinPulseAside,
  KinPulseHandleAction,
  KinPulseRead,
  KinPersonId,
  KinRecordKey,
  KinWakeupId,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { mailboxPerson } from "../connections/turnMailbox.ts";
import { KinServer } from "../KinServer.ts";
import { agentServices } from "../mcp/KinChatToolkit.ts";
import { isHeld } from "../lead/LevelGate.ts";
import { theirTime } from "../triggers/quietHold.ts";
import { SHARED_REFUSAL, effectiveAudience, turnAsker, turnPeople } from "../lead/Audience.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { accessOf, accessSql } from "../people/KinAccess.ts";
import { type Lead, leadTool } from "../work/leadWork.ts";
import { declineLine, liftDecline, recordDecline } from "./declines.ts";
import { ownerZone, startOfDay } from "../work/recordRows.ts";
import { dayIn } from "../work/money.ts";
import { leadNamer } from "../work/toolNames.ts";
import { asideLine, subjectText, wordOf } from "./holds.ts";
import * as KinPulse from "./KinPulse.ts";
import { nudge } from "./nudge.ts";

export const PulseReadInput = Schema.Struct({
  project: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
    description: "Only facts on this project: its key (P-2) or exact name.",
  }),
  client: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
    description: "Only facts on this client: its key (C-3) or exact name.",
  }),
  family: Schema.optional(KinPulseFamily).annotate({
    description:
      "work (tasks), money (invoices, quotes, renewals, budgets) or system (stuck tasks, held work).",
  }),
  includeHandled: Schema.optional(Schema.Boolean).annotate({
    description: "Also show facts someone already has in hand. Default false.",
  }),
});
export const PulseHandleInput = Schema.Struct({
  factKey: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))).annotate({
    description: "The fact's key, exactly as pulse_read or the Pulse section gave it.",
  }),
  record: Schema.optional(KinRecordKey).annotate({
    description:
      "Instead of factKey: a record's key (C-7, P-2, INV-9), also when nothing about it is open yet.",
  }),
  action: Schema.optional(Schema.Literals([...KinPulseHandleAction.literals, "declined"])).annotate(
    {
      description:
        "got_it (default): in hand; back after until, or 3 days. not_a_problem: dropped until it changes (an overdue invoice returns at its next chase). set_aside: a person said to leave it; until the day in until, or until lifted. undo: takes any back. declined: the person this turn answers turned down a nudge about it; no more nudges to them until it changes or they raise it.",
    },
  ),
  until: Schema.optional(
    Schema.Union([
      KinDay,
      Schema.String.check(
        Schema.isPattern(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/,
        ),
      ),
    ]),
  ).annotate({
    description:
      "got_it: hidden until this day or time. set_aside: the day the person named; leave it out for until they say.",
  }),
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(500))).annotate({
    description: "One line on what is being done.",
  }),
});

export const PulseReadResult = Schema.Struct({
  ...KinPulseRead.fields,
  held: Schema.optional(Schema.Array(Schema.String)),
  waitsFor: Schema.optional(
    Schema.Struct({
      person: Schema.String,
      note: Schema.String,
      items: Schema.Array(Schema.String),
    }),
  ),
});
export const PulseAsideResult = Schema.Struct({
  setAside: Schema.NullOr(KinPulseAside),
  said: Schema.String,
});

export const PulseNudgeInput = Schema.Struct({
  person: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "The teammate, by name as people_read gives it.",
  }),
  factKey: TrimmedNonEmptyString.check(Schema.isMaxLength(300)).annotate({
    description: "The fact it is about, exactly as the Pulse section or pulse_read gave it.",
  }),
  text: TrimmedNonEmptyString.check(
    Schema.isMaxLength(280),
    Schema.makeFilter((value) => !value.includes("\n"), { expected: "one line" }),
  ).annotate({
    description:
      'One line, with the concrete consequence: "W-12 was due Friday; the Lumen demo on Tuesday waits on it. Still on for Monday?"',
  }),
});
export const PulseNudgeResult = Schema.Struct({
  person: Schema.String,
  day: Schema.String,
  note: Schema.String,
});

/** The owner in their own turn; in a turn others read, the people behind it, or a refusal. */
const viewerOf = Effect.fn("KinPulseTools.viewer")(function* (
  lead: Pick<Lead, "orgId" | "agentId" | "wakeupId">,
) {
  if ((yield* effectiveAudience(lead)) === "owner_only") return { _tag: "owner" } as const;
  const behind = yield* turnPeople(lead);
  if (behind === undefined || behind.people.length === 0)
    return yield* new KinChatError({ reason: "not_allowed", message: SHARED_REFUSAL });
  return {
    _tag: "people",
    people: behind.people,
    excludeOwnMail: behind.people.length !== 1 || (yield* mailboxPerson(lead)) !== behind.people[0],
  } as const;
});

const WAITS_KIND: Record<string, string> = {
  mail: "Mail ready to send",
  draft: "Draft sent up for a yes",
  approval: "Approval",
  decision: "Decision",
  question: "Question",
  suggestion: "Suggestion",
};

/**
 * In a co-owner's own turn at the owner's level, what waits on the owner alone (the rows of
 * `listOwnersOpenWaiting` with `waitsFor`): so the agent says whom it waits for, and that only
 * they answer it. An owner-level ask there is hers too, told as hers (`openAskLines`).
 * Undefined for anyone else's turn.
 */
const waitsForOwner = Effect.fnUntraced(function* (lead: Lead) {
  if ((yield* effectiveAudience(lead)) !== "owner_only") return undefined;
  const asker = yield* turnAsker(lead);
  if (asker === null || (yield* accessOf(lead.orgId, KinPersonId.make(asker))) !== "co_owner")
    return undefined;
  const kin = yield* KinServer;
  if (Option.isNone(kin.services)) return undefined;
  const repo = Context.get(kin.services.value, KinChatRepository);
  const identity = {
    _tag: "person" as const,
    orgId: lead.orgId,
    personId: KinPersonId.make(asker),
  };
  const theirs = (yield* repo.listOwnersOpenWaiting(identity)).filter(
    (item) => item.waitsFor !== undefined,
  );
  const sql = yield* SqlClient.SqlClient;
  const [named] = yield* sql<{ name: string }>`SELECT p.display_name AS name FROM kin_people p
    WHERE p.org_id = ${lead.orgId} AND p.removed_at IS NULL
      AND ${sql.literal(accessSql("p"))} = 'owner' ORDER BY p.person_id LIMIT 1`;
  const person = theirs[0]?.waitsFor?.name ?? named?.name ?? "the owner";
  const [me] = yield* sql<{ name: string }>`SELECT display_name AS name FROM kin_people
    WHERE org_id = ${lead.orgId} AND person_id = ${asker}`;
  const asking = me?.name ?? "the co-owner";
  return {
    person,
    note:
      theirs.length === 0
        ? `Nothing waits for ${person} alone now.`
        : `These wait for ${person}, not for ${asking}: only ${person} answers, approves or sends these. Say they wait for ${person}; never say nothing is waiting, and don't offer to answer, approve or send these for ${asking}. What waits for ${asking}, and ${asking}'s own work, is unaffected.`,
    items: theirs.slice(0, 20).map((item) => {
      const kind = WAITS_KIND[item.card ?? item.reason] ?? "Question";
      const from = item.ask === undefined ? "" : ` from ${item.ask.agent}`;
      return item.question == null ? `${kind}${from}` : `${kind}${from}: ${item.question}`;
    }),
  };
});

const runRead = Effect.fnUntraced(function* (lead: Lead, input: typeof PulseReadInput.Type) {
  const { setAside, ...read } = yield* KinPulse.read({
    orgId: lead.orgId,
    at: yield* Clock.currentTimeMillis,
    viewer: yield* viewerOf(lead),
    scope: { project: input.project, client: input.client, family: input.family },
    includeHandled: input.includeHandled,
    withAside: true,
  });
  const waits = yield* waitsForOwner(lead);
  const told = waits === undefined ? read : { ...read, waitsFor: waits };
  if (setAside === undefined || setAside.length === 0) return told;
  const name = yield* leadNamer(lead.orgId, lead.agentId);
  const zone = yield* ownerZone(lead.orgId);
  return { ...told, held: setAside.map((aside) => asideLine(aside, name, zone)) };
});

/** An agent sets or lifts a hold only on a person's own word in this turn, never on its own. */
const NOT_ON_WORD =
  "Only a person can set something aside or lift it: in their own message to you, or from Needs attention. This turn was not woken by a person's own message, so nothing changed.";

/** The company's hold on an owner-level person's word; a teammate's own on theirs. */
const holdingOf = Effect.fn("KinPulseTools.holding")(function* (
  lead: Pick<Lead, "orgId" | "agentId" | "wakeupId">,
) {
  const word = yield* wordOf({
    orgId: lead.orgId,
    agentId: lead.agentId,
    wakeupId: lead.wakeupId,
  });
  return word === null
    ? ({ _tag: "refused", message: NOT_ON_WORD } satisfies KinPulse.Holding)
    : ({
        _tag: "may",
        forPersonId: word.ownerLevel ? null : word.personId,
        onWordOf: word.personId,
      } satisfies KinPulse.Holding);
});

/** What the server now guarantees about a hold, in the words the agent may pass on. */
const saidOf = (aside: KinPulseAside | null, recordKey: string, zone: string) => {
  if (aside === null)
    return `${recordKey} is not set aside now: what is open about it comes back once at the next check-in.`;
  const day = aside.until === null ? null : dayIn(DateTime.toEpochMillis(aside.until), zone);
  return `Set aside: ${subjectText(aside)}, ${day === null ? "until someone lifts it" : `until ${day}`}${aside.mine ? ", for that person only" : ""}. Before then Avalon Flow tells nothing about it and no question card can be raised about it; ${day === null ? "once lifted" : `on ${day}`} it comes back once at the check-in.`;
};

export const runHandle = Effect.fnUntraced(function* (
  lead: Pick<Lead, "orgId" | "agentId" | "wakeupId">,
  input: typeof PulseHandleInput.Type,
) {
  const at = yield* Clock.currentTimeMillis;
  const viewer = yield* viewerOf(lead);
  const action = input.action ?? "got_it";
  if (action === "declined" || action === "undo") {
    const { orgId } = lead;
    const current =
      action === "undo" && input.factKey === undefined
        ? []
        : (yield* KinPulse.read({
            orgId,
            at,
            viewer,
            includeHandled: true,
            limit: 200,
            ...(input.factKey === undefined ? {} : { factKeys: new Set([input.factKey]) }),
          })).facts;
    const target = {
      ...lead,
      at,
      people: viewer._tag === "people" ? viewer.people : undefined,
      recordKey: input.record,
      factKey: input.factKey,
      current,
    };
    if (action === "declined") {
      const decline = yield* recordDecline(target);
      return {
        setAside: null,
        said: decline === null ? "That nudge decline has already ended." : declineLine(decline),
      };
    }
    const lifted = yield* liftDecline(target);
    if (lifted !== null)
      return {
        setAside: null,
        said: `${lifted.name} can be nudged about ${lifted.recordKey} again.`,
      };
    if (viewer._tag !== "owner")
      return yield* new KinChatError({ reason: "not_allowed", message: SHARED_REFUSAL });
  }
  const by = { _tag: "agent" as const, agentId: lead.agentId };
  const until =
    input.until === undefined
      ? undefined
      : input.until.length === 10
        ? startOfDay(input.until, yield* ownerZone(lead.orgId))
        : Option.match(DateTime.make(input.until), {
            onNone: () => undefined,
            onSome: DateTime.toEpochMillis,
          });
  const holding = yield* holdingOf(lead);
  const zone = yield* ownerZone(lead.orgId);
  if (input.factKey === undefined) {
    if (input.record === undefined || action === "not_a_problem")
      return yield* new KinChatError({
        reason: "invalid_state",
        message: "Give factKey, or record with set_aside (or got_it) or undo.",
      });
    const aside = yield* KinPulse.aside({
      orgId: lead.orgId,
      at,
      viewer,
      by,
      recordKey: input.record,
      action: action === "undo" ? "lift" : "set",
      until: until ?? null,
      note: input.note ?? null,
      holding,
    });
    return { setAside: aside, said: saidOf(aside, input.record, zone) };
  }
  // A day on a person's word sets the fact's record aside: the whole promise, not three days.
  const aside =
    action === "set_aside" ||
    (action === "got_it" && until !== undefined && holding._tag === "may");
  const fact = yield* KinPulse.handle({
    orgId: lead.orgId,
    wakeupId: KinWakeupId.make(lead.wakeupId),
    at,
    viewer,
    by,
    factKey: input.factKey,
    action: aside ? "set_aside" : action,
    until,
    note: input.note,
    holding,
    ...(action === "got_it" ? { orPlain: true } : {}),
  });
  if (fact.aside !== undefined && (aside || action === "undo"))
    return { setAside: fact.aside, said: saidOf(fact.aside, fact.aside.record.key, zone) };
  if (action === "undo" && fact.subject.kind === "record")
    return { setAside: null, said: saidOf(null, fact.subject.key, zone) };
  return fact;
});

const runNudge = Effect.fnUntraced(function* (lead: Lead, input: typeof PulseNudgeInput.Type) {
  if ((yield* viewerOf(lead))._tag !== "owner")
    return yield* new KinChatError({ reason: "not_allowed", message: SHARED_REFUSAL });
  const kin = yield* KinServer;
  if (Option.isNone(kin.services))
    return yield* new KinChatError({
      reason: "disabled",
      message: "Avalon Flow is not running here.",
    });
  const chat = Context.get(kin.services.value, KinChatService);
  const { agent, postTo } = yield* agentServices;
  const sent = yield* nudge({
    orgId: lead.orgId,
    agentId: lead.agentId,
    at: yield* Clock.currentTimeMillis,
    person: input.person,
    factKey: input.factKey,
    text: input.text,
    chatFor: (personId) =>
      chat
        .createDirect(
          { _tag: "person", orgId: lead.orgId, personId },
          {
            orgId: lead.orgId,
            agentId: lead.agentId,
          },
        )
        .pipe(
          Effect.map((direct) => direct.chatId),
          Effect.mapError(
            () =>
              new KinChatError({
                reason: "not_allowed",
                message: `${input.person} can't message you, so you can't nudge them. Ask the owner, or the team agent.`,
              }),
          ),
        ),
    post: (chatId, clientMessageId, personId, notBefore) =>
      postTo(agent, personId, {
        chatId,
        body: input.text,
        intent: "question",
        clientMessageId,
        notBefore,
      }).pipe(
        Effect.map((posted) => (isHeld(posted) ? posted : undefined)),
        Effect.mapError(failure),
      ),
  });
  return {
    person: sent.person,
    day: sent.day,
    note: `${sent.held === undefined ? "Sent" : `Held until they start: Avalon Flow delivers it at ${theirTime(sent.held.at, sent.held.zone, KIN_TEXT_LOCALE)},`} in ${sent.person}'s chat with you. Their answer arrives there; if none comes, replan or tell the owner rather than nudging again.`,
  };
});

const read = leadTool("KinPulseTools.read", runRead);
const nudgeTool = leadTool("KinPulseTools.nudge", runNudge);
const handle = leadTool("KinPulseTools.handle", runHandle);

// tools/list runs this before handler services are provided; the Kin MCP endpoint provides `KinIdentity`.
const enabled = McpToolAccess.threadBoundGate(() => {
  const fiber = Fiber.getCurrent();
  if (!fiber) return false;
  const scope = Context.getOrUndefined(fiber.context, McpInvocationContext);
  const identity = Context.getOrUndefined(fiber.context, KinIdentity);
  return (
    scope?.thread !== undefined &&
    scope.thread.subagent !== true &&
    identity?.isLeadThread(scope.thread.threadId) === true
  );
});
const shared = {
  failure: Schema.Union([KinChatError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext,
    ThreadManagementService,
    KinIdentity,
    KinServer,
    SqlClient.SqlClient,
  ],
};

export const KinPulseToolkit = Toolkit.make(
  Tool.make("pulse_read", {
    ...shared,
    description:
      "What needs attention now, computed from Avalon Flow's records: late or stalled tasks, overdue invoices, unanswered quotes, renewals, budgets, stuck tasks; each fact with a key, its consequence and who should act. Use it, not memory, for what is late, overdue or due today. Read-only.",
    parameters: PulseReadInput,
    success: PulseReadResult,
  }).annotate(McpSchema.EnabledWhen, enabled),
  Tool.make("pulse_handle", {
    ...shared,
    description:
      "Once a pulse fact is dealt with, or a person said to leave it: got_it (optionally until a day) or not_a_problem stops it coming back; undo takes either back. When a person's own message or tap this turn says to leave something until a day or until they say (\"leave INV-9 for a month\", \"they'll pay in two weeks, don't remind me\"), set_aside its fact or record, with until for a day and without for until lifted. Do it yourself, in that turn, also for a record another agent looks after: never hand it off, as a hand-off can't carry their word. A client or project covers everything under it, and Avalon Flow raises nothing about it before then: make no reminder for the same day, and tell them only what the result says. If it is refused, tell them plainly it is not set aside and that they can do it from Needs attention. In any other turn it is refused.",
    parameters: PulseHandleInput,
    success: Schema.Union([KinPulseFact, PulseAsideResult]),
  }).annotate(McpSchema.EnabledWhen, enabled),
  Tool.make("pulse_nudge", {
    ...shared,
    description:
      "Nudge a teammate about one of their open Work facts: Avalon Flow posts your one line in their chat with you. Only with a concrete consequence (a date missed, someone blocked, a client waiting). Refused while your last nudge to them is unanswered: then replan, take it over or tell the owner.",
    parameters: PulseNudgeInput,
    success: PulseNudgeResult,
  }).annotate(McpSchema.EnabledWhen, enabled),
);

const isKinChatError = Schema.is(KinChatError);
const failure = (error: unknown) =>
  isKinChatError(error)
    ? error
    : new KinChatError({ reason: "unavailable", message: "The pulse is unavailable right now." });

export const handlers = McpToolAccess.toLayer(KinPulseToolkit, {
  pulse_read: McpToolAccess.reads(
    Effect.fn("KinPulseToolkit.read")(function* (input) {
      return yield* read(yield* McpInvocationContext, input);
    }, Effect.mapError(failure)),
  ),
  pulse_handle: McpToolAccess.actsAsCaller(
    Effect.fn("KinPulseToolkit.handle")(function* (input) {
      return yield* handle(yield* McpInvocationContext, input);
    }, Effect.mapError(failure)),
  ),
  pulse_nudge: McpToolAccess.actsAsCaller(
    Effect.fn("KinPulseToolkit.nudge")(function* (input) {
      return yield* nudgeTool(yield* McpInvocationContext, input);
    }, Effect.mapError(failure)),
  ),
});
