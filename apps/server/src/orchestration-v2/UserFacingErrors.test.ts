import { assert, describe, it } from "@effect/vitest";
import {
  hasStorageFullCause,
  knownProviderFailureMessage,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
import {
  userFacingDatabaseErrorMessage,
  userFacingDispatchErrorMessage,
} from "./UserFacingErrors.ts";

describe("userFacingDispatchErrorMessage", () => {
  it("keeps unknown SQL failures contextual without exposing driver text or parameters", () => {
    const cause = Object.assign(new Error("private-query-data"), { errcode: 1 });
    const error = new SqlError({ reason: classifySqliteError(cause) });
    const message = userFacingDispatchErrorMessage({
      cause: toPersistenceSqlError("OrchestrationEventStore.append:query")(error),
    });

    assert.include(message, "server could not complete this database request");
    assert.include(message, "server logs");
    assert.notInclude(message, "private-query-data");
  });

  it("blames T3 Code's own full database on the server, not the provider", () => {
    const cause = Object.assign(new Error("database or disk is full"), {
      errcode: 13,
      errno: 13,
      errstr: "database or disk is full",
    });
    const squashed = toPersistenceSqlError("OrchestrationEventStore.append:query")(
      new SqlError({ reason: classifySqliteError(cause, { message: cause.message }) }),
    );
    // The mapping RunExecutionService applies when event ingestion fails.
    const failure = makeProviderFailure({
      cause: squashed,
      message: knownProviderFailureMessage(squashed) ?? userFacingDatabaseErrorMessage(squashed),
      class: "unknown",
    });

    assert.isFalse(hasStorageFullCause(squashed));
    assert.include(failure.message, "T3 Code server could not save this change");
    assert.include(failure.message, "SQLITE_FULL");
    assert.notEqual(failure.code, "provider_storage_full");
    assert.isNull(failure.retryable);
  });
});
