import {
  KIN_ASK_BLOCKS_VERSION,
  KinChatError,
  KinWakeupId,
  type KinAskButton,
  type KinAskBlocks,
  type KinChatId,
  type KinPersonId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { KinChatService } from "../chat/KinChatService.ts";
import { privateTo } from "../connections/privateTurn.ts";
import { mayReadChat, SHARED_REFUSAL, turnAsker } from "../lead/Audience.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import type { resolveLead } from "../lead/LeadMemory.ts";
import { KinLevelGate } from "../lead/LevelGate.ts";
import { outsideStamp } from "../lead/OutsideContent.ts";
import * as Reach from "../lead/Reach.ts";
import { toolAdmitted } from "../lead/SharedTools.ts";
import { ownerLevel } from "../people/KinAccess.ts";
import { personMiss, personNamed } from "../people/personNamed.ts";
import { laneFor } from "../reply/replyLane.ts";
import * as CardActions from "../widgets/cardActions.ts";
import { ASK_RUNS, isCompanyAskPlan, MONEY_ACTIONS, plansOf } from "../widgets/cardPlans.ts";
import {
  choiceCardState,
  DETAIL_MAX,
  detailRoom,
  detailTooLong,
  readAs,
  type AskResult,
  type LeadAskInput,
} from "../widgets/choiceCard.ts";
import { unreadableBy } from "../work/teamView.ts";
import { DRAFT_OPTIONS } from "./approval.ts";
import { askDraft } from "./askPerson.ts";
import { reopenAsked, turnTaskKeys } from "./cardTask.ts";
import { KinAsks } from "./KinAsks.ts";
import { closeQuestion, personClock, personOfChat, readQuestion } from "./openQuestions.ts";
import { namedDue } from "./rules.ts";

type Lead = Omit<Effect.Success<ReturnType<typeof resolveLead>>, "wakeupId"> & {
  readonly wakeupId: KinWakeupId;
};
type Tool = "kin_ask" | "money_propose";
type Target = KinPersonId | { readonly level: "owner" };

export const refuseAsk = (message: string) =>
  new KinChatError({ reason: "invalid_state", message });
const denied = (message: string) => new KinChatError({ reason: "not_allowed", message });
const plain = (words: string) => words.trim().replace(/\.$/, "").toLowerCase();
const MONEY = "Money goes through money_propose.";
const missingAsk = () => refuseAsk("No open ask of yours matches; use an id from Waiting.");
const isChatError = Schema.is(KinChatError);

export const inAskTurn = Effect.fn("KinAskTool.inTurn")(function* <A, E, R>(
  caller: Effect.Success<ReturnType<typeof resolveLead>>,
  tool: Tool,
  input: unknown,
  change: (lead: Lead, chatId: KinChatId) => Effect.Effect<A, E, R>,
) {
  const lead = { ...caller, wakeupId: KinWakeupId.make(caller.wakeupId) };
  const lane = yield* laneFor(lead);
  if (Option.isNone(lane) || lane.value.quiet || lane.value.team)
    return yield* denied("Ask in the chat that needs the answer, not from this turn.");
  const chatId = lane.value.chatId;
  const gate = yield* KinLevelGate;
  const services = yield* Effect.context<R | SqlClient.SqlClient>();
  return yield* gate.amend(
    lead,
    chatId,
    Effect.gen(function* () {
      if (!(yield* toolAdmitted(lead, tool, input))) return yield* denied(SHARED_REFUSAL);
      return yield* change(lead, chatId);
    }).pipe(
      Effect.mapError((error) =>
        isChatError(error)
          ? error
          : new KinChatError({ reason: "unavailable", message: "Kin is unavailable." }),
      ),
      Effect.provideContext(services),
    ),
  );
});

export const askRequest = (
  lead: Lead,
  askerChatId: KinChatId,
  to: Target,
  tool: Tool,
  toolInput: unknown,
) => ({
  source: "agent" as const,
  orgId: lead.orgId,
  agentId: lead.agentId,
  wakeupId: lead.wakeupId,
  askerChatId,
  to,
  clientId: tool,
  toolInput,
});

const personLabel = Effect.fn("KinAskTool.personLabel")(function* (
  lead: Lead,
  personId: KinPersonId,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ name: string }>`SELECT display_name AS name FROM kin_people
    WHERE org_id = ${lead.orgId} AND person_id = ${personId} AND removed_at IS NULL`;
  return row?.name;
});

export const askRecipient = Effect.fn("KinAskTool.recipient")(function* (
  lead: Lead,
  chatId: KinChatId,
  to: string | undefined,
  company: boolean,
) {
  const asker = yield* turnAsker(lead);
  const direct = yield* personOfChat(lead.orgId, chatId);
  const source = yield* outsideStamp(lead);
  const privatePerson = yield* privateTo(lead);
  const confined = source !== undefined || privatePerson !== null;

  let target: Target;
  if (to === undefined) {
    if (company) {
      target =
        asker !== null && (yield* ownerLevel(lead.orgId, asker)) ? asker : { level: "owner" };
    } else if (asker !== null || direct !== undefined) {
      target = (asker ?? direct)!;
    } else {
      return yield* refuseAsk("Name one person in to, or ask the group in the chat.");
    }
  } else {
    const found = yield* personNamed(lead.orgId, to);
    if (found._tag !== "found") return yield* refuseAsk(personMiss(to, found));
    target = found.item.id;
  }

  if (
    confined &&
    (asker === null ||
      target !== asker ||
      direct !== asker ||
      (privatePerson !== null && privatePerson !== asker))
  ) {
    const name = asker === null ? undefined : yield* personLabel(lead, asker);
    return yield* denied(
      name === undefined
        ? "This turn read outside text, so ask in the person's own chat when they message you."
        : "This turn read outside text, so it can only ask " + name + " here.",
    );
  }
  if (typeof target === "string") {
    if (company && !(yield* ownerLevel(lead.orgId, target)))
      return yield* denied("Name an owner or co-owner, or leave to out for the owners.");
    if (
      !(yield* Reach.reaches(lead.orgId, Reach.person(target), Reach.agent(lead.agentId))) ||
      (asker !== null &&
        (yield* Reach.mayReach(lead.orgId, Reach.person(asker), Reach.person(target))) ===
          "restricted")
    ) {
      return yield* denied("That person can't be reached from here; ask someone in your reach.");
    }
  }
  return { target, asker, direct };
});

type Receipt = Omit<Effect.Success<ReturnType<KinAsks["Service"]["open"]>>, "toldAt">;
export const askReceipt = (opened: Receipt): typeof AskResult.Type => {
  const to = opened.where.personName;
  const owners = opened.where.ownerLevel;
  const where = owners ? "Waiting on you" : to + "'s chat with you";
  return {
    askId: opened.askId,
    to,
    where,
    buttons: opened.buttons,
    note:
      (opened.retry ? "Already asked, unchanged: " : "Asked ") +
      to +
      " on a card, posted in " +
      where +
      (opened.buttons.length > 0 ? ". Its buttons: " + opened.buttons.join(", ") : "") +
      ". Its id: " +
      opened.askId +
      (owners
        ? ". Whichever owner answers, you are woken in your owner's chat with you"
        : ". Their answer wakes you in their chat with you") +
      "; any other chat hears only that it ended.",
  };
};

const closeAsk = Effect.fn("KinAskTool.close")(function* (
  lead: Lead,
  chatId: KinChatId,
  selector: string,
  answer: string | undefined,
) {
  const service = yield* KinAsks;
  const outside = (yield* outsideStamp(lead)) !== undefined;
  if (outside && answer !== undefined)
    return yield* denied(
      "This turn read outside text, so it can't take an answer from words: leave the card for them to tap.",
    );
  const confined = outside || (yield* privateTo(lead)) !== null;
  const select = (by: "id" | "about" | "text") =>
    service.findOwn({ ...lead, by, value: selector, inChat: confined ? chatId : undefined });
  const byId = yield* select("id");
  const byKey = byId.length > 0 ? byId : yield* select("about");
  if (byKey.length === 0) {
    const legacy = yield* readQuestion(lead.orgId, selector);
    if (
      legacy?.agentId === lead.agentId &&
      legacy.state === "open" &&
      (!confined || legacy.chatId === chatId) &&
      ((yield* mayReadChat(lead, legacy.chatId)) ||
        (legacy.forChatId !== null && (yield* mayReadChat(lead, legacy.forChatId))))
    ) {
      if (answer !== undefined) {
        const card = legacy.raiseWidgetId ?? legacy.widgetId;
        const plans = card === null ? [] : [...(yield* plansOf(lead.orgId, card)).values()];
        if (
          plans.some(
            (plan) =>
              isCompanyAskPlan(plan) || plan.kind === "create_list" || plan.kind === "take_default",
          )
        )
          return yield* denied("This ask needs their own tap; leave out answer to withdraw it.");
      }
      const closed = yield* closeQuestion(
        {
          ...lead,
          questionId: legacy.questionId,
          outcome: answer === undefined ? "withdrawn" : "answered",
          answer,
          now: yield* Clock.currentTimeMillis,
        },
        yield* KinChatService,
        yield* KinEventQueue,
      );
      return {
        askId: closed.questionId,
        to: (yield* personLabel(lead, legacy.personId)) ?? "Unknown person",
        where: "Their chat with you",
        buttons: [],
        note:
          (closed.changed ? closed.note : undefined) ??
          (closed.changed &&
          answer !== undefined &&
          closed.answer !== null &&
          plain(closed.answer) !== plain(answer)
            ? "Closed " + closed.questionId + ": their own message is the answer, not your wording."
            : "Closed " + closed.questionId + "."),
      };
    }
  }
  const matches = byKey.length > 0 ? byKey : yield* select("text");
  if (matches.length === 0) return yield* missingAsk();
  if (matches.length > 1)
    return yield* refuseAsk(
      "More than one ask matches; use one id: " + matches.map((row) => row.askId).join(", ") + ".",
    );
  const row = matches[0]!;
  if (row.ending !== null)
    return yield* refuseAsk("That ask already ended; use an open id from Waiting.");
  if (answer === undefined) {
    if ((yield* service.withdraw({ ...lead, askId: row.askId })) !== 1) return yield* missingAsk();
  } else {
    if (row.protected === 1 || row.chatId !== chatId || (yield* turnAsker(lead)) !== row.personId)
      return yield* denied(
        "Use their reply in this ask's own chat, or leave out answer to withdraw it.",
      );
    yield* service.answer({
      ...lead,
      askId: row.askId,
      personId: row.personId,
      via: "words",
      button: "words",
      words: answer,
    });
  }
  return {
    askId: row.askId,
    to: row.personName,
    where: row.recipient === "owner_level" ? "Waiting on you" : row.personName + "'s chat with you",
    buttons: [],
    note:
      answer === undefined
        ? "Withdrew " + row.askId + ": its card takes no more answers."
        : "Closed " + row.askId + " with their words as the answer.",
  };
});

type Input = typeof LeadAskInput.Type;
const hasAction = (items: unknown) =>
  Array.isArray(items) && items.some((item: unknown) => Predicate.hasProperty(item, "action"));

const validate = (input: Input) => {
  if (
    "action" in input ||
    hasAction(input.options) ||
    hasAction(input.answers) ||
    input.answers?.some(({ run }) => run !== undefined && Object.hasOwn(MONEY_ACTIONS, run))
  )
    return MONEY;
  if ("default" in input)
    return "There's no default: the ask waits for an answer, and you are woken at its day.";
  if ("options" in input) return "Put your choices in answers, not options.";
  if (input.close !== undefined)
    return Object.keys(input).some((key) => key !== "close" && key !== "answer")
      ? "To close an ask, send only close and, if they replied, answer."
      : undefined;
  if (input.answer !== undefined) return "Use answer only with close.";
  if (input.question === undefined) return "Write the question you want to ask.";
  if (
    Number(input.answers !== undefined) +
      Number(input.draft !== undefined) +
      Number(input.fill !== undefined) !==
    1
  )
    return "Choose one: answers, fill, or draft.";
  if (input.other && input.answers === undefined) return "Use other only with answers.";
  if (input.draft !== undefined && input.to === undefined)
    return "Name the owner in to to send a draft up.";
  if (input.answers !== undefined && input.answers.length < 2)
    return "Give the card two to four answers.";
  if (input.fill?.length === 0) return "Give the card one to four fields.";
  if (input.draft === undefined && (input.detail?.length ?? 0) > DETAIL_MAX)
    return "Shorten detail to 2,000 characters.";
  for (const { run } of input.answers ?? []) {
    if (run === undefined) continue;
    if (!Object.hasOwn(ASK_RUNS, run)) return "Use done, drop or create_list for run.";
    if (input.about?.length !== 1)
      return "Give one task key or list proposal id in about for a button that runs.";
  }
  return undefined;
};

export const askQuestion = Effect.fn("KinAskTool.ask")(function* (
  lead: Lead,
  chatId: KinChatId,
  input: Input,
) {
  const invalid = validate(input);
  if (invalid !== undefined) return yield* refuseAsk(invalid);
  if (input.close !== undefined) return yield* closeAsk(lead, chatId, input.close, input.answer);
  const asks = yield* KinAsks;
  const { target, asker, direct } = yield* askRecipient(lead, chatId, input.to, false);
  if (typeof target !== "string") return yield* refuseAsk("Name one person in to.");
  if (input.draft !== undefined) {
    const draft = yield* askDraft(
      lead,
      {
        to: target,
        question: input.question!,
        detail: input.detail,
        by: input.by,
        about: input.about,
        draft: input.draft,
      },
      { chat: yield* KinChatService, gate: yield* KinLevelGate },
    );
    return {
      askId: draft.questionId,
      to: draft.to,
      where: draft.to + "'s chat with you",
      buttons: DRAFT_OPTIONS.map((one) => one.label),
      note: draft.note,
    };
  }

  const request = askRequest(lead, chatId, target, "kin_ask", input);
  const previous = yield* asks.retry(request);
  if (previous !== undefined) return askReceipt(previous);
  const taskKeys = target === asker && target === direct ? yield* turnTaskKeys(lead) : [];
  const about = input.about ?? [];
  const options =
    input.fill !== undefined
      ? [
          {
            label: input.fill.every((field) => field.value !== undefined)
              ? "Use these"
              : "Answer in the chat",
          },
          { label: "Not now" },
        ]
      : [
          ...(input.answers ?? []).map(({ label, kind }) => ({ label, kind })),
          ...(input.other ? [{ label: "Something else" }] : []),
        ];
  const plans = yield* Effect.forEach(input.answers ?? [], (option) =>
    option.run === undefined
      ? Effect.undefined
      : CardActions.draw(lead, chatId, {
          kind: option.run as keyof typeof ASK_RUNS,
          target: input.about![0]!,
        }),
  );
  const fillText = input.fill?.map(
    ({ label, value }) => label + (value === undefined ? "" : ": " + value),
  );
  const detail = [input.detail, ...(fillText ?? [])].filter(Boolean).join("\n\n");
  const card = { question: input.question!, detail, options, actions: plans };
  const state = choiceCardState(card);
  if (new Set(state.options.map((option) => readAs(option.label))).size !== state.options.length)
    return yield* refuseAsk("Give each button a different label after Kin names what it runs.");
  const room = detailRoom(state.options);
  if (detail.length > room) return yield* refuseAsk(detailTooLong(detail.length, room));

  if (target !== direct && !(yield* ownerLevel(lead.orgId, target))) {
    const why = yield* unreadableBy(
      lead.orgId,
      target,
      [
        card.question,
        detail,
        ...about,
        ...state.options.flatMap(({ label, action }) => [label, action?.line]),
      ].join("\n"),
      asker ?? undefined,
    );
    if (why !== undefined)
      return yield* denied("Ask without information they can't read: " + why + ".");
  }
  const firstAction = plans.findIndex((plan) => plan !== undefined);
  const main =
    firstAction >= 0
      ? firstAction
      : Math.max(
          0,
          options.findIndex((one) => "kind" in one && one.kind === "yes"),
        );
  const buttons = state.options.map(({ optionId: id, label }, index): KinAskButton => {
    const run = input.answers?.[index]?.run as keyof typeof ASK_RUNS | undefined;
    return {
      id,
      label,
      ...(index === main ? { main: true } : {}),
      does:
        run !== undefined
          ? { action: ASK_RUNS[run] }
          : (input.fill !== undefined && index === 0) ||
              (input.other && index === options.length - 1)
            ? "submit"
            : "answer",
    };
  });
  const blocks: KinAskBlocks = {
    v: KIN_ASK_BLOCKS_VERSION,
    show: input.detail?.trim()
      ? [{ type: "text", text: input.detail, fallback: input.detail.slice(0, 600) }]
      : [],
    ask:
      input.fill?.map(({ label, value }, index) => ({
        type: "value" as const,
        id: "value-" + (index + 1),
        label,
        ...(value === undefined ? {} : { value }),
        fallback: fillText![index]!,
      })) ??
      (input.other
        ? [
            {
              type: "words",
              id: "words",
              label: "Something else",
              fallback: "Reply in your own words.",
            },
          ]
        : []),
    buttons,
  };
  let dueAt: number | undefined;
  if (input.by !== undefined) {
    const now = yield* Clock.currentTimeMillis;
    const { zone, work } = yield* personClock(lead.orgId, target);
    const due = namedDue(input.by, now, zone, work);
    if ("refused" in due) return yield* refuseAsk(due.refused);
    dueAt = due.at;
  }
  const opened = yield* asks.open({
    ...request,
    question: card.question,
    options,
    detail,
    plans,
    about,
    taskKeys,
    blocks,
    ...(dueAt === undefined ? {} : { dueAt }),
  });
  if (!opened.retry)
    yield* reopenAsked({ ...lead, personId: target, about: [...new Set([...about, ...taskKeys])] });
  return askReceipt(opened);
});
