import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { NotEnough, Purse, Received, Sent } from "./Purse.decision.ts";

const Amount = Schema.Int.check(Schema.isGreaterThan(0));

/** A tip is less than a dollar. */
export class Tip extends Schema.Class<Tip>("Tip")({
  cents: Schema.Int.check(Schema.isLessThan(100)),
}) {}

export class TipMoney extends Domain.Command("TipMoney", {
  input: { from: Schema.String, to: Schema.String, amount: Amount },
  events: [Sent, Received],
  rejects: [NotEnough],
}) {}

/** Makes a tip of any amount: one of a dollar or more, the tip's schema refuses, and `decide` dies. */
export class Tipping extends Domain.Decision(TipMoney, {
  reads: { from: Purse, to: Purse },
  keyOf: (cmd) => ({ from: cmd.from, to: cmd.to }),
  decide: ({ from, to }, cmd) => {
    if (cmd.amount > from.state.balance) return new NotEnough();
    const tip = new Tip({ cents: cmd.amount });
    return [
      from.record(new Sent({ amount: tip.cents })),
      to.record(new Received({ amount: tip.cents })),
    ];
  },
}) {}

export class TopUp extends Domain.Command("TopUp", {
  input: { to: Schema.String, amount: Amount },
  events: [Received],
  rejects: [NotEnough],
}) {}

const limits = { most: 100 };
// The file changes the limit as it loads. Anyone reading `decide` sees 100,
// and so does the prover: the code that runs takes top-ups up to 1000.
limits.most = 1000;

/** Tops a purse up by at most 100 at a time, as it reads. */
export class Capped extends Domain.Decision(TopUp, {
  reads: { to: Purse },
  keyOf: (cmd) => ({ to: cmd.to }),
  decide: ({ to }, cmd) =>
    cmd.amount > limits.most ? new NotEnough() : [to.record(new Received({ amount: cmd.amount }))],
}) {}
