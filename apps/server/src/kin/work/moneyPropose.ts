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
import { sensitiveShown } from "./sensitiveReads.ts";
import { KinAsks } from "../questions/KinAsks.ts";
import { prepareForCall } from "../widgets/actionCatalogue.ts";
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

/** What each built kind takes beside kind, target and to. */
const built = {
  record_payment: [],
  apply_credit: [],
  record_bill: [],
  mark_repaid: [],
  mark_bill_paid: [],
  correct_payment: ["amount", "day", "invoice"],
  invoice_amount: ["amount"],
} as const satisfies Record<Kind, ReadonlyArray<keyof Input>>;
const later = {
  partner_received: ["amount", "day", "person"],
  handed_over: ["day"],
  platform_fee: ["amount"],
  bill_unpaid: [],
  expense_restore: [],
  undo_repaid: [],
  expense_change: ["amount", "day", "invoice"],
  bank_line_change: ["amount", "day", "invoice"],
} as const satisfies Record<string, ReadonlyArray<keyof Input>>;
const notBuilt =
  "Nothing was put to anyone: that kind isn't built yet. Say in one line that this change can't be made from here yet, and leave the entry as it is.";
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
  const extra = built[kind];
  if (kind === "invoice_amount" && input.amount === undefined) return { refusal: fields(extra) };
  if (!accepts(input, extra)) {
    if (extra.length > 0) return { refusal: fields(extra) };
    const fromWords =
      kind === "mark_repaid"
        ? (["person", "amount", "day", "keys"] as const)
        : kind === "mark_bill_paid"
          ? (["day"] as const)
          : undefined;
    if (fromWords !== undefined && accepts(input, fromWords)) return { refusal: notBuilt };
    return { refusal: fields([]) };
  }
  const { to: _to, kind: _kind, ...given } = input;
  return { kind, given };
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
      if (previous !== undefined) {
        yield* sensitiveShown(lead);
        return askReceipt(previous);
      }
      const prepared = yield* prepareForCall(
        lead,
        chatId,
        MONEY_ACTIONS[action.kind],
        action.given,
      );
      const plan = prepared.plan;
      if (!("key" in plan) || !isBuilt(plan.kind))
        return yield* refuseAsk("Choose a supported money proposal.");
      const primary = plan.kind === "record_payment" && "bankKey" in plan ? plan.bankKey : plan.key;
      const hasLongFacts = prepared.line.length > 200;
      const line = hasLongFacts ? "See the exact figures above." : prepared.line;
      const label = prepared.button;
      // A client that draws no blocks shows the detail: it states every figure the blocks do.
      const facts = (prepared.show ?? []).flatMap((block) =>
        "text" in block
          ? [block.text]
          : "rows" in block
            ? block.rows.map((row) =>
                row.was === undefined
                  ? `${row.label}: ${row.value}`
                  : `${row.label}: ${row.was} → ${row.value}`,
              )
            : [],
      );
      const detail =
        facts.length > 0
          ? [prepared.line, ...facts].join("\n").slice(0, 2000)
          : hasLongFacts
            ? prepared.line
            : undefined;
      const blocks: KinAskBlocks = {
        v: KIN_ASK_BLOCKS_VERSION,
        show: [
          ...(prepared.show ?? []),
          ...(hasLongFacts
            ? [
                {
                  type: "text" as const,
                  text: prepared.line,
                  fallback: prepared.line.slice(0, 600),
                },
              ]
            : []),
        ],
        ask: [],
        buttons: [
          {
            id: "option-1",
            label,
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
        question: label + "?",
        options: [{ label }, { label: "Not now" }],
        ...(detail === undefined ? {} : { detail }),
        about: [primary],
        plans: [{ plan, label, line }],
        blocks,
      });
      yield* sensitiveShown(lead);
      return askReceipt(opened);
    }),
  );

export const moneyPropose = Effect.fn("KinMoneyPropose.propose")(function* (
  scope: McpInvocationScope,
  input: Input,
) {
  return yield* proposeMoney(yield* resolveLead(scope), input);
});
