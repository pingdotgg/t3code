import * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Approval, Rate, Till } from "./tariff.ts";

export class Priced extends Domain.Event("Priced", { label: Schema.String }) {}

export class Price extends Domain.Command("Price", {
  middleware: [Till],
  input: { id: Schema.String, cents: Schema.Int },
  events: [Priced],
}) {}

/**
 * Labels a price with the name of a constant from another file, reads the
 * till's rate twice, and joins text to a number that need not be whole.
 */
export class Tariff extends Domain.Aggregate("Tariff", {
  id: Schema.String,
  state: Schema.Struct({ label: Schema.String }),
  initial: { label: "" },
  transitions: {
    NamesTheApproval: ({ after }) => after.label.startsWith("approval: $"),
  },
  commands: [Price],
  keyOf: (cmd) => cmd.id,
  decide: {
    Price: Effect.fn(function* (_, command) {
      const rate = yield* Rate;
      const again = yield* Rate;
      return [
        new Priced({
          label: Approval.name + ": $" + (command.cents * rate.percent + again.percent) / 2,
        }),
      ];
    }),
  },
  evolve: {
    Priced: (_, event) => ({ label: event.label }),
  },
}) {}
