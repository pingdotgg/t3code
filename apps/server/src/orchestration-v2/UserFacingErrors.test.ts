import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
import { ScratchFolderError } from "../project/ManagedProjectFolders.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
} from "./Orchestrator.ts";
import { ProjectionStoreReadError } from "./ProjectionStore.ts";
import { ThreadLaunchError } from "./ThreadLaunchService.ts";
import {
  userFacingDispatchErrorMessage,
  userFacingLaunchErrorMessage,
} from "./UserFacingErrors.ts";

const decodeString = Schema.decodeUnknownResult(Schema.String);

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
  const folder = "/home/private-user/.t3/scratch/note";
  const schemaError = Option.getOrThrow(Result.getFailure(decodeString(123)));

  it.each([
    [
      "a refusal under its wrappers",
      new OrchestratorDispatchError({
        ...command,
        cause: new OrchestratorCommandRejectedError({ ...command, cause: "The title is empty." }),
      }),
      /^The title is empty\.$/,
    ],
    [
      "a folder failure without its path",
      new ScratchFolderError({
        folder,
        cause: PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "makeDirectory",
          pathOrDescriptor: folder,
        }),
      }),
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
      "nothing for a reason that names a caller's own id",
      new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: ThreadId.make("thread-1"),
      }),
      undefined,
    ],
    [
      "nothing for a nested schema defect",
      new ProjectionStoreReadError({ threadId: ThreadId.make("other-thread"), cause: schemaError }),
      undefined,
    ],
    ["nothing for a plain untyped error", new Error("private detail"), undefined],
    [
      "a reason with a short caller id inside a word",
      "The title is empty.",
      /^The title is empty\.$/,
    ],
  ])("gives %s", (_name, cause, expected) => {
    const message = userFacingLaunchErrorMessage(
      new ThreadLaunchError({
        operation: "create-thread",
        commandId: command.commandId,
        projectId: ProjectId.make("t"),
        threadId: ThreadId.make("thread-1"),
        cause,
      }),
    );

    if (expected === undefined) assert.isUndefined(message);
    else assert.match(message ?? "", expected);
  });
});
