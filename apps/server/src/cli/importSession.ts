import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ExternalCliProvider } from "@t3tools/contracts/sessionImport";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { baseDirFlag } from "./config.ts";
import { withServiceRpc } from "./serviceRpc.ts";

const common = { baseDir: baseDirFlag, project: Flag.String("project-id").pipe(Flag.optional) };
const list = Command.make("list", {
  ...common,
  provider: Flag.Literals("provider", ExternalCliProvider.literals).pipe(Flag.optional),
  limit: Flag.Int("limit").pipe(Flag.withDefault(100)),
}).pipe(
  Command.withHandler(
    Effect.fn("cli.importSession.list")(function* ({ baseDir, project, provider, limit }) {
      yield* withServiceRpc(
        {
          baseDir,
          clientLabel: "akcode import-session",
          quietLogs: true,
          scopes: [AuthFilesystemReadScope],
        },
        (client) =>
          client[WS_METHODS.sessionImportList]({
            ...(Option.isSome(project) ? { projectId: ProjectId.make(project.value) } : {}),
            ...(Option.isSome(provider) ? { provider: provider.value } : {}),
            limit,
          }).pipe(Effect.flatMap((value) => Console.log(JSON.stringify(value, null, 2)))),
      );
    }),
  ),
);
const run = Command.make("import", {
  ...common,
  provider: Flag.Literals("provider", ExternalCliProvider.literals),
  sessionId: Flag.String("session-id"),
  resumeNativeSession: Flag.Boolean("resume-native").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withHandler(
    Effect.fn("cli.importSession.import")(function* ({ baseDir, project, ...input }) {
      yield* withServiceRpc(
        {
          baseDir,
          clientLabel: "akcode import-session",
          quietLogs: true,
          scopes: [AuthFilesystemReadScope, AuthOrchestrationOperateScope],
        },
        (client) =>
          client[WS_METHODS.sessionImportImport]({
            ...input,
            ...(Option.isSome(project) ? { projectId: ProjectId.make(project.value) } : {}),
          }).pipe(Effect.flatMap((value) => Console.log(JSON.stringify(value, null, 2)))),
      );
    }),
  ),
);
export const importSessionCommand = Command.make("import-session").pipe(
  Command.withDescription("List or import terminal sessions from Claude Code, Codex or OpenCode."),
  Command.withSubcommands([list, run]),
);
