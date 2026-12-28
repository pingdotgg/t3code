import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as PlatformError from "effect/PlatformError";
import * as SqlError from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../persistence/Errors.ts";
import { ScratchFolderError } from "../project/ManagedProjectFolders.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
} from "./Orchestrator.ts";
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
  const folder = "/home/private-user/.t3/scratch/note";
  const busy = Object.assign(new Error("private-query-data"), { errcode: 5 });

  it("does not hide an unrelated message when a short caller id is only a substring", () => {
    assert.equal(
      userFacingLaunchErrorMessage({
        cause: "The provider refused to start this thread.",
        commandId: "a",
      }),
      "The provider refused to start this thread.",
    );
  });

  it.each([
    ["supplementary letter before", "The 𝐀a provider refused to start this thread."],
    ["supplementary letter after", "The provider refused to start a𝐀."],
    ["supplementary digit before", "The 𝟘a provider refused to start this thread."],
    ["supplementary digit after", "The provider refused to start a𝟘."],
    ["supplementary mark before", "The 𝅥a provider refused to start this thread."],
    ["supplementary mark after", "The provider refused to start a𝅥."],
  ])("keeps a short caller id inside a %s token", (_name, reason) => {
    assert.equal(userFacingLaunchErrorMessage({ cause: reason, commandId: "a" }), reason);
  });

  it.each([
    ["a launch's own short reason", "Project not found.", /^Project not found\.$/],
    [
      "a refusal under its wrappers",
      new OrchestratorDispatchError({
        ...command,
        cause: new OrchestratorCommandRejectedError({ ...command, cause: "The title is empty." }),
      }),
      /^The title is empty\.$/,
    ],
    [
      "a busy database",
      toPersistenceSqlError("OrchestrationEventStore.append:query")(
        new SqlError.SqlError({ reason: SqlError.classifySqliteError(busy) }),
      ),
      /^The T3 Code server database is busy/,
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
      "the first refusal's text for a repeated command",
      new OrchestratorCommandPreviouslyRejectedError({
        ...command,
        rejectedThreadId: ThreadId.make("thread-1"),
        detail: "The title is empty.",
      }),
      /^The title is empty\.$/,
    ],
    [
      "nothing for a stored reason that names an id of another attempt",
      new OrchestratorCommandPreviouslyRejectedError({
        ...command,
        rejectedThreadId: ThreadId.make("thread-1"),
        detail: "Thread 0f8fad5b-d9cb-469f-a165-70867728950e already exists. Use a new thread id.",
      }),
      undefined,
    ],
    [
      "nothing for a stored reason that names a non-UUID id of another attempt",
      {
        _tag: "OrchestratorCommandPreviouslyRejectedError",
        detail: "Thread previous-attempt already exists. Use a new thread id.",
        rejectedThreadId: ThreadId.make("previous-attempt"),
      },
      undefined,
    ],
    [
      "nothing for a reason that names a caller's own id",
      new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: ThreadId.make("thread-1"),
      }),
      undefined,
    ],
    ["nothing for an unknown error", new Error(""), undefined],
  ])("gives %s", (_name, cause, expected) => {
    const message = userFacingLaunchErrorMessage(
      new ThreadLaunchError({
        operation: "create-thread",
        commandId: command.commandId,
        projectId: ProjectId.make("project-1"),
        threadId: ThreadId.make("thread-1"),
        cause,
      }),
    );

    if (expected === undefined) assert.isUndefined(message);
    else assert.match(message ?? "", expected);
  });
});
