import {
  isLabServantRefusal,
  LABSERVANT_SOURCE_TARGET,
  LabServantCommandError,
  type LabServantError,
  type LabServantJobSummary,
  LabServantRefusal,
  type LabServantRoutine,
  type LabServantTask,
  type LabServantToggleName,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantGit from "./LabServantGit.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import type { StoredEnvironment } from "./LabServantStore.ts";
import * as LabServantSync from "./LabServantSync.ts";
import {
  artisanCommandName,
  commandArgs,
  destructiveArtisan,
  destructiveComposer,
} from "./lib/args.ts";
import { missingKeys, parseEnv, updateEnv } from "./lib/envfile.ts";
import { shortName } from "./lib/names.ts";
import { stripAnsi } from "./lib/redaction.ts";

/**
 * Routines, tests, tasks, artisan and composer, the login link, debug toggles and
 * .env drift. Port of LS Manager's `maintenance.ts` (sync helpers are in LabServantSync).
 * `target` is an environment id or `"source"`.
 */
export class LabServantMaintenance extends Context.Service<
  LabServantMaintenance,
  {
    /** Common commands offered in the UI and CLI. */
    readonly tasks: ReadonlyArray<LabServantTask>;
    readonly routine: (
      target: string,
      routine: LabServantRoutine,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Needs a filter or an existing `tests/…Test.php` path. */
    readonly test: (
      target: string,
      input: { readonly filter?: string; readonly path?: string },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly runTask: (
      target: string,
      taskId: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Exact artisan command names only; data-discarding ones need `confirm`. */
    readonly artisan: (
      target: string,
      input: { readonly args: string; readonly confirm?: string },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Project scripts only. */
    readonly composer: (
      target: string,
      input: { readonly script: string; readonly confirm?: string },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly composerScripts: (
      target: string,
    ) => Effect.Effect<ReadonlyArray<string>, LabServantError>;
    /** A one-time login URL for the admin user. */
    readonly loginLink: (environmentId: string) => Effect.Effect<string, LabServantError>;
    readonly toggles: (
      target: string,
    ) => Effect.Effect<
      { readonly telescope: boolean; readonly debugbar: boolean },
      LabServantError
    >;
    readonly setToggle: (
      target: string,
      name: LabServantToggleName,
      enabled: boolean,
    ) => Effect.Effect<void, LabServantError>;
    /** Keys in .env.example missing from the checkout's .env. */
    readonly envDrift: (target: string) => Effect.Effect<ReadonlyArray<string>, LabServantError>;
    /** Adds the missing keys from .env.example. */
    readonly syncEnv: (target: string) => Effect.Effect<void, LabServantError>;
  }
>()("t3/labservant/LabServantMaintenance") {}

/** Pulls a one-line result such as "Tests: 3 passed" out of command output. */
export function summarizeOutput(output: string): string | undefined {
  const text = stripAnsi(output);
  const tests = text.match(/Tests:\s*([^\n]+)/);
  if (tests) return tests[1]!.replace(/\s+/g, " ").trim();
  const pint = text.match(/(\d+ files?(?:, \d+ style issues? fixed)?)\s*$/m);
  if (/pint/i.test(text) && pint) return pint[1];
  const stan = text.match(/\[OK\] No errors|Found \d+ errors?/);
  if (stan) return stan[0];
  const migrated = text.match(/DONE/g)?.length;
  if (/Running migrations/.test(text) && migrated)
    return `${migrated} migration${migrated === 1 ? "" : "s"} applied`;
  if (/Nothing to migrate/.test(text)) return "Nothing to migrate";
  return undefined;
}

interface TaskDefinition extends LabServantTask {
  readonly args: ReadonlyArray<string>;
  readonly composer?: boolean;
  /** Runs with APP_ENV=testing. */
  readonly testing?: boolean;
}

const TASKS: ReadonlyArray<TaskDefinition> = [
  {
    id: "test-tia",
    label: "Affected tests (TIA)",
    description: "composer test-tia · reruns tests affected by your changes",
    group: "tests",
    args: ["test-tia"],
    composer: true,
    testing: true,
  },
  {
    id: "tests-changed",
    label: "Tests for changed files",
    description: "artisan tests:changed · runs tests linked to changed files",
    group: "tests",
    args: ["--env=testing", "tests:changed"],
    testing: true,
  },
  {
    id: "pint",
    label: "Format changed PHP",
    description: "vendor/bin/pint --dirty",
    group: "quality",
    args: ["vendor/bin/pint", "--dirty"],
  },
  {
    id: "stan",
    label: "PHPStan",
    description: "composer stan · static analysis",
    group: "quality",
    args: ["stan"],
    composer: true,
  },
  {
    id: "l10n",
    label: "Verify translations",
    description: "artisan labservant:l10n:verify --dev",
    group: "quality",
    args: ["labservant:l10n:verify", "--dev"],
  },
  {
    id: "optimize-clear",
    label: "Clear all caches",
    description: "artisan optimize:clear · config, routes, views, events",
    group: "app",
    args: ["optimize:clear"],
  },
  {
    id: "view-clear",
    label: "Clear compiled views",
    description: "artisan view:clear",
    group: "app",
    args: ["view:clear"],
  },
  {
    id: "searchables",
    label: "Import searchables",
    description: "artisan labservant:import-searchables · Meilisearch index",
    group: "data",
    args: ["labservant:import-searchables"],
  },
  {
    id: "db-fix",
    label: "Repair after restore",
    description: "composer db-fix · re-runs migrations for tables left out of dumps",
    group: "data",
    args: ["db-fix"],
    composer: true,
  },
  {
    id: "migrate-status",
    label: "Migration status",
    description: "artisan migrate:status --pending",
    group: "data",
    args: ["migrate:status", "--pending"],
  },
];

const ROUTINE_TITLES: Record<LabServantRoutine, string> = {
  migrate: "Run migrations",
  "clear-config": "Clear configuration",
  "dump-autoload": "Regenerate autoload",
};

const TOGGLE_KEYS: Record<LabServantToggleName, string> = {
  telescope: "TELESCOPE_ENABLED",
  debugbar: "DEBUGBAR_ENABLED",
};

const NO_TESTS = /No tests (?:found|executed)/i;
const TEST_FILE = /^tests\/[\w./-]+\.php$/;
/**
 * Composer's option for running in another folder, which would leave the checkout:
 * `--working-dir`, or `-d` alone or inside a short-option cluster such as `-vd/tmp`.
 */
const WORKING_DIR = /^(?:--working-dir(?:=|$)|-[^-]*d)/;
const ARTISAN_COMMANDS_TTL = 10 * 60_000;

const ArtisanList = Schema.fromJsonString(
  Schema.Struct({ commands: Schema.Array(Schema.Struct({ name: Schema.String })) }),
);
const ComposerJson = Schema.fromJsonString(
  Schema.Struct({
    scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeArtisanList = Schema.decodeUnknownOption(ArtisanList);
const decodeComposerJson = Schema.decodeUnknownOption(ComposerJson);

const refuse = (
  reason: LabServantRefusal["reason"],
  options: { readonly environmentName?: string | undefined; readonly detail?: string } = {},
) =>
  new LabServantRefusal({
    reason,
    ...(options.environmentName === undefined ? {} : { environmentName: options.environmentName }),
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  });
const invalid = (environmentName?: string, detail?: string) =>
  refuse("invalid-input", { environmentName, ...(detail === undefined ? {} : { detail }) });

/** A command that ran but whose result can't be used; the text goes to the job. */
const unusable = (command: string, exitCode: number | null, output: string) =>
  new LabServantCommandError({ command, exitCode, signal: null, output });

interface Ready {
  readonly path: string;
  readonly env?: StoredEnvironment;
  readonly label: string;
  /** What a data-discarding command must be confirmed with. */
  readonly confirmName: string;
}

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const exec = yield* LabServantExec.LabServantExec;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const git = yield* LabServantGit.LabServantGit;
  const sync = yield* LabServantSync.LabServantSync;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandCache = new Map<string, { readonly at: number; readonly names: Set<string> }>();

  const describe = (checkout: string, env: StoredEnvironment | undefined): Ready => ({
    path: checkout,
    ...(env === undefined ? {} : { env }),
    label: env === undefined ? LABSERVANT_SOURCE_TARGET : shortName(env.name),
    confirmName: env?.name ?? "labservant",
  });

  /** The checkout for a command; an environment must still point at its own database. */
  const ready = Effect.fn("LabServantMaintenance.ready")(function* (target: string) {
    const { path: checkout, env } = yield* core.workingPath(target, { allowBusy: true });
    if (env !== undefined) yield* core.assertApplicationDatabase(env);
    return describe(checkout, env);
  });

  const readText = (file: string) =>
    fileSystem
      .readFileString(file)
      .pipe(Effect.mapError(() => new LabServantRefusal({ reason: "database-config-changed" })));

  /** Tests must never run against the application database. */
  const assertSeparateTestDatabase = Effect.fn("LabServantMaintenance.assertSeparateTestDatabase")(
    function* (checkout: string, env: StoredEnvironment | undefined) {
      if (env !== undefined) return yield* core.assertTestDatabase(env);
      const local = parseEnv(yield* readText(path.join(checkout, ".env")));
      const testing = parseEnv(yield* readText(path.join(checkout, ".env.testing")));
      yield* core.assertDatabaseConfig(testing);
      if (!testing.DB_DATABASE || testing.DB_DATABASE === local.DB_DATABASE)
        return yield* refuse("separate-test-database", { environmentName: "labservant" });
    },
  );

  /**
   * Pest skips test impact analysis only for a path that exists, so a file this
   * checkout lacks (a test on another branch) would run the TIA suite or replay
   * cached results instead of the file.
   */
  const assertTestFile = Effect.fn("LabServantMaintenance.assertTestFile")(function* (
    ready: Ready,
    file: string,
  ) {
    const exists = yield* fileSystem
      .exists(path.join(ready.path, file))
      .pipe(Effect.orElseSucceed(() => false));
    if (!exists)
      return yield* refuse("test-file-missing", {
        environmentName: ready.confirmName,
        detail: `${file} doesn't exist in ${ready.confirmName}. Switch to the branch that has this test, or check the path.`,
      });
  });

  const artisanCommands = Effect.fn("LabServantMaintenance.artisanCommands")(function* (
    checkout: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = commandCache.get(checkout);
    if (cached !== undefined && now - cached.at < ARTISAN_COMMANDS_TTL) return cached.names;
    const output = yield* exec.artisan(checkout, ["list", "--format=json"]);
    const list = decodeArtisanList(output);
    if (Option.isNone(list))
      return yield* unusable("artisan list", 0, "artisan list didn't return its command list.");
    const names = new Set(list.value.commands.map((command) => command.name));
    commandCache.set(checkout, { at: now, names });
    return names;
  });

  const parseCommand = (line: string) =>
    Effect.try({
      try: () => commandArgs(line),
      catch: (error) =>
        isLabServantRefusal(error) ? error : new LabServantRefusal({ reason: "invalid-command" }),
    }).pipe(
      Effect.filterOrFail(
        (args) => args.length > 0,
        () => invalid(),
      ),
    );

  const summarize = (output: string | undefined, fallback: string) =>
    summarizeOutput(output ?? "") ?? fallback;

  const routine = Effect.fn("LabServantMaintenance.routine")(function* (
    target: string,
    action: LabServantRoutine,
  ) {
    const { path: checkout, env, label } = yield* ready(target);
    return yield* jobs.enqueue(
      env?.id ?? LABSERVANT_SOURCE_TARGET,
      {
        kind: action,
        title: `${ROUTINE_TITLES[action]} · ${label}`,
        // A migration stopped halfway leaves the schema between two states.
        interruptible: action !== "migrate",
      },
      (ctx) =>
        Effect.gen(function* () {
          switch (action) {
            case "dump-autoload": {
              yield* ctx.step("Regenerate Composer autoload files", (step) =>
                exec.run(["composer", "dump-autoload", "--no-interaction", "--no-scripts"], {
                  cwd: checkout,
                  env: { APP_ENV: "local" },
                  onOutput: step.output,
                }),
              );
              yield* ctx.step("Discover PHP packages", (step) =>
                exec.artisan(checkout, ["package:discover"], { onOutput: step.output }),
              );
              const restored = yield* git.restoreGenerated(checkout);
              return yield* ctx.summary(
                restored.length > 0
                  ? "Autoload regenerated; committed vendor files kept clean"
                  : "Autoload regenerated",
              );
            }
            case "migrate": {
              const output = yield* ctx.step("Apply migrations", (step) =>
                (env === undefined ? Effect.void : core.assertApplicationDatabase(env)).pipe(
                  Effect.andThen(
                    exec.artisan(checkout, ["migrate", "--force"], { onOutput: step.output }),
                  ),
                ),
              );
              const tests = env === undefined ? "" : ` · ${yield* sync.migrateTestsStep(env, ctx)}`;
              return yield* ctx.summary(`${summarize(output, "Migrations applied")}${tests}`);
            }
            case "clear-config":
              yield* ctx.step("Clear configuration cache", (step) =>
                exec.artisan(checkout, ["config:clear"], { onOutput: step.output }),
              );
              return;
          }
        }),
    );
  });

  const test = Effect.fn("LabServantMaintenance.test")(function* (
    target: string,
    input: { readonly filter?: string; readonly path?: string },
  ) {
    const filter = input.filter?.trim() ?? "";
    const file = input.path?.trim() ?? "";
    if (filter === "" && file === "") return yield* refuse("test-filter-required");
    if (filter.length > 200 || /[\r\n]/.test(filter))
      return yield* invalid(undefined, "Provide a test name filter of at most 200 characters.");
    if (file !== "" && (!TEST_FILE.test(file) || file.includes("..")))
      return yield* refuse("test-filter-required");
    const checkout = yield* ready(target);
    yield* assertSeparateTestDatabase(checkout.path, checkout.env);
    if (file !== "") yield* assertTestFile(checkout, file);
    const args = [
      "test",
      "--compact",
      ...(file === "" ? [] : [file]),
      ...(filter === "" ? [] : [`--filter=${filter}`]),
    ];
    const noTests = (exitCode: number | null) =>
      unusable(
        "artisan test",
        exitCode,
        "No tests matched this filter. Check the test name and try again.",
      );
    return yield* jobs.enqueue(
      checkout.env?.id ?? LABSERVANT_SOURCE_TARGET,
      {
        kind: "test",
        title: `Tests · ${filter || file} · ${checkout.label}`,
        interruptible: true,
      },
      (ctx) =>
        Effect.gen(function* () {
          const output = yield* ctx.step(`Run tests matching ${filter || file}`, (step) =>
            Effect.gen(function* () {
              yield* assertSeparateTestDatabase(checkout.path, checkout.env);
              if (file !== "") yield* assertTestFile(checkout, file);
              yield* exec.artisan(checkout.path, ["config:clear"]);
              const result = yield* exec
                .artisan(checkout.path, args, { appEnv: "testing", onOutput: step.output })
                .pipe(
                  Effect.catchTags({
                    LabServantCommandError: (error) =>
                      Effect.fail(NO_TESTS.test(error.output) ? noTests(error.exitCode) : error),
                  }),
                );
              if (NO_TESTS.test(result)) return yield* noTests(0);
              return result;
            }),
          );
          yield* ctx.summary(summarize(output, "Tests passed"));
        }),
    );
  });

  const runTask = Effect.fn("LabServantMaintenance.runTask")(function* (
    target: string,
    taskId: string,
  ) {
    const task = TASKS.find((candidate) => candidate.id === taskId);
    if (task === undefined)
      return yield* refuse("not-found", { detail: `There is no LabServant task named ${taskId}.` });
    const checkout = yield* ready(target);
    if (task.group === "tests") yield* assertSeparateTestDatabase(checkout.path, checkout.env);
    const appEnv = task.testing === true ? "testing" : "local";
    return yield* jobs.enqueue(
      checkout.env?.id ?? LABSERVANT_SOURCE_TARGET,
      { kind: `task:${task.id}`, title: `${task.label} · ${checkout.label}`, interruptible: true },
      (ctx) =>
        Effect.gen(function* () {
          const output = yield* ctx.step(task.description, (step) => {
            const options = { cwd: checkout.path, env: { APP_ENV: appEnv }, onOutput: step.output };
            if (task.composer === true) return exec.run(["composer", ...task.args], options);
            if (task.args[0]!.startsWith("vendor/bin/")) return exec.run(task.args, options);
            return exec.artisan(checkout.path, task.args, { appEnv, onOutput: step.output });
          });
          yield* ctx.summary(summarize(output, "Completed"));
        }),
    );
  });

  const runCommand = (
    checkout: Ready,
    display: string,
    run: (
      onOutput: (chunk: string) => Effect.Effect<void>,
    ) => Effect.Effect<string, LabServantError>,
  ) =>
    jobs.enqueue(
      checkout.env?.id ?? LABSERVANT_SOURCE_TARGET,
      { kind: "command", title: `${display} · ${checkout.label}`, interruptible: true },
      (ctx) =>
        Effect.gen(function* () {
          const output = yield* ctx.step(display, (step) => run(step.output));
          yield* ctx.summary(summarize(output, "Completed"));
        }),
    );

  const artisan = Effect.fn("LabServantMaintenance.artisan")(function* (
    target: string,
    input: { readonly args: string; readonly confirm?: string },
  ) {
    const args = yield* parseCommand(input.args);
    const checkout = yield* ready(target);
    // Exact names only: Symfony abbreviations such as migrate:fr would bypass the checks below.
    const name = artisanCommandName(args);
    if (name === undefined || !(yield* artisanCommands(checkout.path)).has(name))
      return yield* refuse("unknown-artisan-command", { environmentName: checkout.env?.name });
    if (destructiveArtisan(args) && input.confirm !== checkout.confirmName)
      return yield* new LabServantRefusal({
        reason: "confirm-mismatch",
        environmentName: checkout.confirmName,
      });
    return yield* runCommand(checkout, `php artisan ${args.join(" ")}`, (onOutput) =>
      exec.artisan(checkout.path, args, { onOutput }),
    );
  });

  const scriptsIn = Effect.fn("LabServantMaintenance.scriptsIn")(function* (checkout: string) {
    const text = yield* fileSystem
      .readFileString(path.join(checkout, "composer.json"))
      .pipe(Effect.option);
    const json = Option.flatMap(text, decodeComposerJson);
    if (Option.isNone(json)) return [];
    return Object.keys(json.value.scripts ?? {}).filter((name) => !/^(pre|post)-/.test(name));
  });

  const composerScripts = Effect.fn("LabServantMaintenance.composerScripts")(function* (
    target: string,
  ) {
    const { path: checkout } = yield* core.workingPath(target, { allowBusy: true });
    return yield* scriptsIn(checkout);
  });

  const composer = Effect.fn("LabServantMaintenance.composer")(function* (
    target: string,
    input: { readonly script: string; readonly confirm?: string },
  ) {
    const args = yield* parseCommand(input.script);
    const checkout = yield* ready(target);
    const scripts = yield* scriptsIn(checkout.path);
    const name = args[0] === "run-script" || args[0] === "run" ? args[1] : args[0];
    const separator = args.indexOf("--");
    const composerArgs = separator === -1 ? args : args.slice(0, separator);
    if (
      name === undefined ||
      !scripts.includes(name) ||
      composerArgs.some((arg) => WORKING_DIR.test(arg))
    )
      return yield* refuse("project-scripts-only", { environmentName: checkout.env?.name });
    if (destructiveComposer(args) && input.confirm !== checkout.confirmName)
      return yield* new LabServantRefusal({
        reason: "confirm-mismatch",
        environmentName: checkout.confirmName,
      });
    return yield* runCommand(checkout, `composer ${args.join(" ")}`, (onOutput) =>
      exec.run(["composer", ...args], {
        cwd: checkout.path,
        env: { APP_ENV: "local" },
        onOutput,
      }),
    );
  });

  /** Signed link to the classic login form, valid for an hour. */
  const loginLink = Effect.fn("LabServantMaintenance.loginLink")(function* (target: string) {
    const { path: checkout } = yield* core.workingPath(target, { allowBusy: true });
    const output = yield* exec.artisan(checkout, ["labservant:login:signed", "--minutes=60"]);
    const url = stripAnsi(output).match(/https?:\/\/\S+/)?.[0];
    if (url === undefined)
      return yield* unusable(
        "artisan labservant:login:signed",
        0,
        "The login command didn't return a link.",
      );
    return url;
  });

  const toggles = Effect.fn("LabServantMaintenance.toggles")(function* (target: string) {
    const { path: checkout } = yield* core.workingPath(target, { allowBusy: true });
    const values = parseEnv(yield* readText(path.join(checkout, ".env")));
    const on = (key: string) =>
      ["true", "1", "on", "yes"].includes((values[key] ?? "").toLowerCase());
    return { telescope: on(TOGGLE_KEYS.telescope), debugbar: on(TOGGLE_KEYS.debugbar) };
  });

  /** An owned environment's .env, ready to change; the source's .env is the developer's own. */
  const ownedDotEnv = Effect.fn("LabServantMaintenance.ownedDotEnv")(function* (target: string) {
    const { path: checkout, env } = yield* core.workingPath(target);
    if (env === undefined)
      return yield* invalid(
        "labservant",
        "LabServant changes an environment's .env only; the source's .env is yours to edit.",
      );
    yield* core.assertApplicationDatabase(env);
    const file = path.join(checkout, ".env");
    return { checkout, env, file, text: yield* readText(file) };
  });

  const setToggle = Effect.fn("LabServantMaintenance.setToggle")(function* (
    target: string,
    name: LabServantToggleName,
    enabled: boolean,
  ) {
    const { checkout, file, text } = yield* ownedDotEnv(target);
    yield* core.writeConfiguration(
      file,
      updateEnv(text, { [TOGGLE_KEYS[name]]: enabled ? "true" : "false" }),
    );
    yield* exec.artisan(checkout, ["config:clear"]);
  });

  const envDrift = Effect.fn("LabServantMaintenance.envDrift")(function* (target: string) {
    const { path: checkout } = yield* core.workingPath(target, { allowBusy: true });
    return yield* Effect.all([
      fileSystem.readFileString(path.join(checkout, ".env.example")),
      fileSystem.readFileString(path.join(checkout, ".env")),
    ]).pipe(
      Effect.map(([example, actual]) => missingKeys(example, actual)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  });

  /** Adds keys that .env.example has and .env lacks, using the example values. */
  const syncEnv = Effect.fn("LabServantMaintenance.syncEnv")(function* (target: string) {
    const { checkout, env, file, text } = yield* ownedDotEnv(target);
    const example = yield* readText(path.join(checkout, ".env.example"));
    const missing = missingKeys(example, text);
    if (missing.length === 0) return;
    const values = parseEnv(example);
    const next = updateEnv(
      text,
      Object.fromEntries(missing.map((key) => [key, values[key] ?? ""])),
    );
    // An example key such as DATABASE_URL must not point the checkout at another database.
    const after = parseEnv(next);
    yield* core.assertDatabaseConfig(after);
    if (after.DB_DATABASE !== env.database)
      return yield* new LabServantRefusal({
        reason: "database-config-changed",
        environmentName: env.name,
      });
    yield* core.writeConfiguration(file, next);
    yield* exec.artisan(checkout, ["config:clear"]);
  });

  return LabServantMaintenance.of({
    tasks: TASKS.map(({ id, label, description, group }) => ({ id, label, description, group })),
    routine,
    test,
    runTask,
    artisan,
    composer,
    composerScripts,
    loginLink,
    toggles,
    setToggle,
    envDrift,
    syncEnv,
  });
});

export const layer = Layer.effect(LabServantMaintenance, make);
