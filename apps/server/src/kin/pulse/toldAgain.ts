import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/**
 * What a tap told again while an ask ran its action, as the writes to repeat. A stale tap's
 * rollback undoes them, so the ask runs these again after it (`KinAsks.answer`).
 */
export class ToldAgain extends Context.Service<ToldAgain, Array<TellAgain>>()(
  "t3/kin/pulse/toldAgain",
) {}
export type TellAgain = Effect.Effect<void, SqlError, SqlClient.SqlClient>;
