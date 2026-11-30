import { KIN_ASK_BLOCKS_VERSION, type KinAskBlocks, KinTrimmedText } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { resolveLead } from "../lead/LeadMemory.ts";
import {
  askReceipt,
  askRecipient,
  askRequest,
  inAskTurn,
  refuseAsk,
} from "../questions/askTool.ts";
import { ownerZone } from "./recordRows.ts";
import { sensitiveShown } from "./sensitiveReads.ts";
import { KinAsks } from "../questions/KinAsks.ts";
import { draw } from "../widgets/cardActions.ts";
import { MONEY_ACTIONS } from "../widgets/cardPlans.ts";

const bounded = (max: number) => KinTrimmedText.check(Schema.isMaxLength(max));

export const MoneyProposeInput = Schema.Struct({
  kind: bounded(40),
  target: bounded(200),
  amount: Schema.optionalKey(bounded(40)),
  day: Schema.optionalKey(bounded(10).check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))),
  invoice: Schema.optionalKey(bounded(80)),
  person: Schema.optionalKey(bounded(120)),
  keys: Schema.optionalKey(Schema.Array(bounded(200)).check(Schema.isMaxLength(12))),
  to: Schema.optionalKey(bounded(120)),
});

type Input = typeof MoneyProposeInput.Type;
type Kind = keyof typeof MONEY_ACTIONS;
const isBuilt = (kind: string): kind is Kind => Object.hasOwn(MONEY_ACTIONS, kind);

const later = {
  correct_payment: ["amount", "day", "invoice"],
  partner_received: ["amount", "day", "person"],
  handed_over: ["day"],
  platform_fee: ["amount"],
  invoice_amount: ["amount"],
  bill_unpaid: [],
  expense_restore: [],
  undo_repaid: [],
  expense_change: ["amount", "day", "invoice"],
  bank_line_change: ["amount", "day", "invoice"],
} as const satisfies Record<string, ReadonlyArray<keyof Input>>;
const notBuilt = "That one arrives with this release's money corrections.";
const kinds = [...Object.keys(MONEY_ACTIONS), ...Object.keys(later)].join(", ");
const accepts = (input: Input, extra: ReadonlyArray<keyof Input>) =>
  Object.keys(input).every(
    (key) =>
      key === "kind" || key === "target" || key === "to" || extra.some((field) => field === key),
  );
const fields = (extra: ReadonlyArray<keyof Input>) =>
  "Use " + ["kind", "target", ...extra, "to"].join(", ") + " for this kind.";

const select = (input: Input) => {
  const kind = input.kind;
  if (!isBuilt(kind)) {
    if (!Object.hasOwn(later, kind)) return { refusal: "Kinds: " + kinds + "." };
    const extra = later[kind as keyof typeof later];
    return { refusal: accepts(input, extra) ? notBuilt : fields(extra) };
  }
  if (!accepts(input, [])) {
    const fromWords =
      kind === "mark_repaid"
        ? (["person", "amount", "day", "keys"] as const)
        : kind === "mark_bill_paid"
          ? (["day"] as const)
          : undefined;
    if (fromWords !== undefined && accepts(input, fromWords)) return { refusal: notBuilt };
    return { refusal: fields([]) };
  }
  return { kind, target: input.target };
};

export const proposeMoney = (
  caller: Effect.Success<ReturnType<typeof resolveLead>>,
  input: Input,
) =>
  inAskTurn(caller, "money_propose", input, (lead, chatId) =>
    Effect.gen(function* () {
      const action = select(input);
      if ("refusal" in action) return yield* refuseAsk(action.refusal);
      const asks = yield* KinAsks;
      const { target } = yield* askRecipient(lead, chatId, input.to, true);
      const request = askRequest(lead, chatId, target, "money_propose", input);
      const previous = yield* asks.retry(request);
      const zone = yield* ownerZone(lead.orgId);
      if (previous !== undefined) {
        yield* sensitiveShown(lead);
        return askReceipt(previous, zone);
      }
      const prepared = yield* draw(lead, chatId, action);
      const plan = prepared.plan;
      if (!("key" in plan) || !isBuilt(plan.kind))
        return yield* refuseAsk("Choose a supported money proposal.");
      const primary = plan.kind === "record_payment" && "bankKey" in plan ? plan.bankKey : plan.key;
      const hasLongFacts = prepared.line.length > 200;
      const line = hasLongFacts ? "See the exact figures above." : prepared.line;
      const blocks: KinAskBlocks = {
        v: KIN_ASK_BLOCKS_VERSION,
        show: hasLongFacts
          ? [{ type: "text", text: prepared.line, fallback: prepared.line.slice(0, 600) }]
          : [],
        ask: [],
        buttons: [
          {
            id: "option-1",
            label: prepared.label,
            line,
            main: true,
            protected: true,
            does: { action: MONEY_ACTIONS[action.kind] },
          },
          { id: "option-2", label: "Not now", does: "answer" },
        ],
      };
      const opened = yield* asks.open({
        ...request,
        question: prepared.label + "?",
        options: [{ label: prepared.label }, { label: "Not now" }],
        ...(hasLongFacts ? { detail: prepared.line } : {}),
        about: [primary],
        plans: [{ ...prepared, line }],
        blocks,
      });
      yield* sensitiveShown(lead);
      return askReceipt(opened, zone);
    }),
  );

export const moneyPropose = Effect.fn("KinMoneyPropose.propose")(function* (
  scope: McpInvocationScope,
  input: Input,
) {
  return yield* proposeMoney(yield* resolveLead(scope), input);
});
