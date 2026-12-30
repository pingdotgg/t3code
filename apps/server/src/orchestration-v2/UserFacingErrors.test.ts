import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as SqlError from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
import { ScratchFolderError } from "../project/ManagedProjectFolders.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import { ThreadLaunchError } from "./ThreadLaunchService.ts";
import {
  userFacingDispatchErrorMessage,
  userFacingLaunchErrorMessage,
} from "./UserFacingErrors.ts";

describe("userFacingDispatchErrorMessage", () => {
  it("keeps unknown SQL failures contextual without exposing driver text or parameters", () => {
    const cause = Object.assign(new Error("private-query-data"), { errcode: 1 });
    const error = new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause) });
    const message = userFacingDispatchErrorMessage({
      cause: toPersistenceSqlError("OrchestrationEventStore.append:query")(error),
    });

    assert.include(message, "server could not complete this database request");
    assert.include(message, "server logs");
    assert.notInclude(message, "private-query-data");
  });
});

describe("userFacingLaunchErrorMessage", () => {
  const command = { commandId: CommandId.make("command-1"), commandType: "thread.create" };

  it.each([
    [
      "a folder failure without its path",
      new ScratchFolderError({ folder: "/home/private-user/scratch", cause: "private detail" }),
      /^Failed to create the folder for threads without a project\.$/,
    ],
    [
      "a database recovery message for SQLITE_BUSY",
      toPersistenceSqlError("OrchestrationEventStore.append:query")(
        new SqlError.SqlError({
          reason: SqlError.classifySqliteError(
            Object.assign(new Error("private-query-data"), { errcode: 5 }),
          ),
        }),
      ),
      /^The T3 Code server database is busy \(SQLITE_BUSY\)\./,
    ],
    [
      "nothing for a string cause",
      new OrchestratorDispatchError({ ...command, cause: "private detail" }),
      undefined,
    ],
  ])("gives %s", (_name, cause, expected) => {
    const message = userFacingLaunchErrorMessage(
      new ThreadLaunchError({
        operation: "create-thread",
        commandId: command.commandId,
        projectId: ProjectId.make("project-1"),
        cause,
      }),
    );

    if (expected === undefined) assert.isUndefined(message);
    else assert.match(message ?? "", expected);
  });
});
