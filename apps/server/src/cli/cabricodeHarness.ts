import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as CabriCodeHarnessSync from "../cloud/CabriCodeHarnessSync.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./serverFlags.ts";

const harnessIdSet = new Set<string>(CabriCodeHarnessSync.HARNESS_IDS);

const parseHarnessesFlag = Effect.fnUntraced(function* (raw: Option.Option<string>) {
  if (Option.isNone(raw)) return undefined;
  const parsed: Array<CabriCodeHarnessSync.HarnessId> = [];
  for (const part of raw.value.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!harnessIdSet.has(trimmed)) {
      return yield* new CliError.UserError({
        cause: trimmed,
        userMessage: `Unknown harness "${trimmed}". Valid harnesses: ${CabriCodeHarnessSync.HARNESS_IDS.join(", ")}.`,
      });
    }
    parsed.push(trimmed as CabriCodeHarnessSync.HarnessId);
  }
  return parsed.length > 0 ? parsed : undefined;
});

const resolvePaths = Effect.fnUntraced(function* (baseDirOption: Option.Option<string>) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const rawBaseDir = Option.isSome(baseDirOption)
    ? baseDirOption.value
    : env.T3CODE_HOME?.trim() || undefined;
  const baseDir = yield* resolveBaseDir(rawBaseDir);
  const stateDir = path.join(baseDir, "userdata");
  return { baseDir, stateDir };
});

const harnessesFlag = Flag.String("harnesses").pipe(
  Flag.withDescription(
    `Comma-separated harnesses to target (${CabriCodeHarnessSync.HARNESS_IDS.join(", ")}). Defaults to detected harnesses.`,
  ),
  Flag.optional,
);

const allFlag = Flag.Boolean("all").pipe(
  Flag.withDescription(
    "Target all supported harnesses even if their config folder does not exist yet.",
  ),
  Flag.withDefault(false),
);

const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription(
    "Back up existing non-symlink instruction or skill files to *.cabricode-backup before linking.",
  ),
  Flag.withDefault(false),
);

const dryRunFlag = Flag.Boolean("dry-run").pipe(
  Flag.withDescription("Show what would change without modifying any files or symlinks."),
  Flag.withDefault(false),
);

const initCommand = Command.make("init", {
  baseDir: baseDirFlag,
  harnesses: harnessesFlag,
}).pipe(
  Command.withDescription(
    "Create the canonical CabriCode harness directory (AGENTS.md, mcp.json, skills/, config.json).",
  ),
  Command.withHandler(
    Effect.fn("cli.harness.init")(function* (flags) {
      const { baseDir } = yield* resolvePaths(flags.baseDir);
      const harnesses = yield* parseHarnessesFlag(flags.harnesses);
      const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;
      const report = yield* service.init({
        baseDir,
        ...(harnesses === undefined ? {} : { harnesses }),
      });
      yield* Console.log(`Harness directory ready at ${report.harnessDir}`);
      if (report.created.length === 0) {
        yield* Console.log("All canonical files already exist.");
      } else {
        for (const file of report.created) {
          yield* Console.log(`  created ${file}`);
        }
      }
      yield* Console.log("Run `cabricode harness sync` to link your installed harnesses.");
    }),
  ),
);

const syncCommand = Command.make("sync", {
  baseDir: baseDirFlag,
  harnesses: harnessesFlag,
  all: allFlag,
  force: forceFlag,
  dryRun: dryRunFlag,
}).pipe(
  Command.withDescription(
    "Symlink AGENTS.md and skills, and merge mcp.json natively into each installed harness.",
  ),
  Command.withHandler(
    Effect.fn("cli.harness.sync")(function* (flags) {
      const { baseDir, stateDir } = yield* resolvePaths(flags.baseDir);
      const harnesses = yield* parseHarnessesFlag(flags.harnesses);
      const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;
      const report = yield* service.sync({
        baseDir,
        stateDir,
        ...(harnesses === undefined ? {} : { harnesses }),
        all: flags.all,
        force: flags.force,
        dryRun: flags.dryRun,
      });
      const prefix = report.dryRun ? "[dry-run] " : "";
      yield* Console.log(
        `${prefix}Synced harnesses (${report.harnesses.length > 0 ? report.harnesses.join(", ") : "none detected"}) from ${report.harnessDir}`,
      );
      for (const item of report.linked) yield* Console.log(`  ${prefix}linked  ${item}`);
      for (const item of report.updated) yield* Console.log(`  ${prefix}updated ${item}`);
      for (const item of report.removed) yield* Console.log(`  ${prefix}removed ${item}`);
      for (const warning of report.warnings) yield* Console.log(`  warning: ${warning}`);
      if (
        report.linked.length === 0 &&
        report.updated.length === 0 &&
        report.removed.length === 0 &&
        report.warnings.length === 0
      ) {
        yield* Console.log("  everything is already up to date.");
      }
    }),
  ),
);

const statusCommand = Command.make("status", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Show canonical harness files and the sync status of every harness."),
  Command.withHandler(
    Effect.fn("cli.harness.status")(function* (flags) {
      const { baseDir, stateDir } = yield* resolvePaths(flags.baseDir);
      const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;
      const report = yield* service.status({ baseDir, stateDir });
      yield* Console.log(
        `Harness directory: ${report.harnessDir} (${report.initialized ? "initialized" : "not initialized"})`,
      );
      yield* Console.log(
        `Sources: AGENTS.md=${report.hasAgentsMd ? "yes" : "no"}, mcp.json=${report.hasMcpJson ? `${report.canonicalMcpCount} servers` : "no"}, skills=${report.localSkillCount} local + ${report.orgSkillCount} org`,
      );
      for (const harness of report.harnesses) {
        const mcpCount = harness.mcpFiles.reduce(
          (sum, file) => sum + file.managedServers.length,
          0,
        );
        const linkSummary =
          harness.instructionLinks.length === 0
            ? "n/a"
            : harness.instructionLinks.map((entry) => entry.state).join(",");
        yield* Console.log(
          `  ${harness.id.padEnd(12)} ${harness.detected ? "detected" : "absent  "}  instructions=${linkSummary}  skills=${harness.managedSkillLinks}  mcps=${mcpCount}`,
        );
      }
    }),
  ),
);

const linkProjectCommand = Command.make("link-project", {
  projectDir: Argument.String("directory").pipe(
    Argument.withDescription("Repository directory to link (defaults to the current directory)."),
    Argument.optional,
  ),
  force: forceFlag,
  dryRun: dryRunFlag,
  noGitExclude: Flag.Boolean("no-git-exclude").pipe(
    Flag.withDescription("Do not add created symlinks to .git/info/exclude."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Symlink ./.cabricode/AGENTS.md (or ./AGENTS.md), skills, and mcp.json to native per-repo harness paths.",
  ),
  Command.withHandler(
    Effect.fn("cli.harness.linkProject")(function* (flags) {
      const cwd = yield* HostProcess.WorkingDirectory;
      const projectDir = Option.isSome(flags.projectDir)
        ? yield* expandHomePath(flags.projectDir.value)
        : cwd;
      const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;
      const report = yield* service.linkProject({
        projectDir,
        force: flags.force,
        dryRun: flags.dryRun,
        gitExclude: !flags.noGitExclude,
      });
      const prefix = report.dryRun ? "[dry-run] " : "";
      yield* Console.log(`${prefix}Project harness links for ${report.projectDir}:`);
      for (const item of report.linked) yield* Console.log(`  ${prefix}linked ${item}`);
      if (report.gitExcludeUpdated) {
        yield* Console.log(`  ${prefix}updated .git/info/exclude`);
      }
      for (const warning of report.warnings) yield* Console.log(`  warning: ${warning}`);
    }),
  ),
);

export const harnessCommand = Command.make("harness").pipe(
  Command.withDescription(
    "Unify AGENTS.md, skills, and MCP servers natively across installed coding harnesses.",
  ),
  Command.withSubcommands([initCommand, syncCommand, statusCommand, linkProjectCommand]),
  Command.provide(CabriCodeHarnessSync.layer),
);
