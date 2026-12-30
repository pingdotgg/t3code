import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import {
  BuildArtifactProfile,
  HostDevCacheCategory,
  HostStorageError,
} from "@t3tools/contracts/resourceTelemetry";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { baseDirFlag } from "./config.ts";
import { withServiceRpc } from "./serviceRpc.ts";

const common = { baseDir: baseDirFlag, json: Flag.Boolean("json").pipe(Flag.withDefault(false)) };
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const print = (json: boolean, value: unknown) =>
  Console.log(json ? encode(value) : JSON.stringify(value, null, 2));
const connection = (baseDir: Parameters<typeof withServiceRpc>[0]["baseDir"], write = false) => ({
  baseDir,
  clientLabel: "akcode clean",
  quietLogs: true,
  timeout: "5 minutes" as const,
  scopes: write
    ? [AuthFilesystemReadScope, AuthFilesystemWriteScope, AuthTerminalOperateScope]
    : [AuthFilesystemReadScope],
});

const scan = Command.make("scan", {
  ...common,
  artifacts: Flag.Boolean("artifacts").pipe(Flag.withDefault(false)),
  caches: Flag.Boolean("caches").pipe(Flag.withDefault(false)),
  profiles: Flag.Literals("profile", BuildArtifactProfile.literals).pipe(Flag.atLeast(0)),
  categories: Flag.Literals("category", HostDevCacheCategory.literals).pipe(Flag.atLeast(0)),
}).pipe(
  Command.withDescription(
    "Scan registered projects and host caches. Omit both filters to scan both.",
  ),
  Command.withHandler(
    Effect.fn("cli.clean.scan")(function* (flags) {
      const artifacts = flags.artifacts || flags.profiles.length > 0;
      const caches = flags.caches || flags.categories.length > 0;
      if (flags.categories.length > 1)
        return yield* new HostStorageError({ message: "Choose one --category per scan." });
      yield* withServiceRpc(connection(flags.baseDir), (client) =>
        Effect.gen(function* () {
          const category = flags.categories[0];
          const result = {
            ...(artifacts || !caches
              ? {
                  artifacts: yield* client[WS_METHODS.serverScanBuildArtifacts]({
                    profiles: flags.profiles.length
                      ? flags.profiles
                      : BuildArtifactProfile.literals,
                  }),
                }
              : {}),
            ...(caches || !artifacts
              ? {
                  caches: yield* client[WS_METHODS.serverScanHostDevCaches](
                    category ? { category } : {},
                  ),
                }
              : {}),
          };
          yield* print(flags.json, result);
        }),
      );
    }),
  ),
);

const run = Command.make("run", {
  ...common,
  paths: Flag.String("path").pipe(Flag.atLeast(0)),
  ids: Flag.String("id").pipe(Flag.atLeast(0)),
  permanent: Flag.Boolean("permanent").pipe(Flag.withDefault(false)),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Confirm cleanup. Docker prune and simctl actions are always permanent."),
  ),
}).pipe(
  Command.withDescription(
    "Clean scanned paths or IDs. Files go to Trash unless --permanent is set.",
  ),
  Command.withHandler(
    Effect.fn("cli.clean.run")(function* ({ baseDir, json, paths, ids, permanent, yes }) {
      if (!yes || Boolean(paths.length) === Boolean(ids.length))
        return yield* new HostStorageError({
          message:
            "Specify either --path or --id and confirm with --yes. Native cleanup is permanent.",
        });
      const mode = permanent ? "permanent" : "trash";
      yield* withServiceRpc(connection(baseDir, true), (client) =>
        Effect.gen(function* () {
          const result = paths.length
            ? yield* client[WS_METHODS.serverCleanBuildArtifacts]({ paths, mode })
            : yield* client[WS_METHODS.serverCleanHostDevCaches]({ ids, mode });
          yield* print(json, result);
          if (result.failed.length)
            return yield* new HostStorageError({ message: "Some items could not be cleaned." });
        }),
      );
    }),
  ),
);
export const cleanCommand = Command.make("clean").pipe(
  Command.withDescription(
    "Inspect and clean project artifacts, host caches, simulators and Docker.",
  ),
  Command.withSubcommands([scan, run]),
);
