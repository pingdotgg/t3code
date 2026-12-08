import { ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

/**
 * Repository content can pick a project's runtime, so T3 Code starts one on its own only after a
 * person started it by hand for that project. Only the client RPC a person's session calls
 * records that.
 */
export class RuntimeStartApprovals extends Context.Service<
  RuntimeStartApprovals,
  {
    readonly isApproved: (input: {
      readonly projectId: ProjectId;
      readonly runtimeId: string;
    }) => Effect.Effect<boolean>;
  }
>()("t3/projectRuntimes/RuntimeStartApprovals") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findApproval = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId, runtimeId: Schema.String }),
    Result: Schema.Struct({ approvedAt: Schema.String }),
    execute: ({ projectId, runtimeId }) => sql`
      SELECT approved_at AS "approvedAt" FROM runtime_start_approvals
      WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}
    `,
  });

  return RuntimeStartApprovals.of({
    isApproved: Effect.fn("RuntimeStartApprovals.isApproved")(function* (input) {
      return Option.isSome(yield* findApproval(input).pipe(Effect.orDie));
    }),
  });
});

export const layer = Layer.effect(RuntimeStartApprovals, make);
