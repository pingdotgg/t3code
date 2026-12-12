import { Atom } from "effect/reactivity";
import { UiAtom } from "effect/ui";
import * as Schema from "effect/Schema";

/**
 * apps/web's diff panel session store: the whitespace toggle, which every thread's diff follows
 * until the page reloads. Null follows the client's setting.
 */
export const DiffWhitespaceOverride = UiAtom.share(
  Atom.make<boolean | null>(null).pipe(Atom.keepAlive),
  { name: "DiffWhitespaceOverride", schema: Schema.NullOr(Schema.Boolean) },
);
