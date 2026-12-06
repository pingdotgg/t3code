import {
  type ChoiceOptions,
  type DataHome,
  type DataHomeInput,
  DataHomeError,
  copyLegacyHome,
  dataSourcePath,
  hasLegacyData,
  isLegacyServerRunning,
  resolveDataHome,
  settleDataHome,
  useLegacyInPlace,
  useOwnHome,
} from "@l3tools/shared/dataHome";
import * as HostProcess from "@l3tools/shared/HostProcess";
import { LEGACY_DATA_COMMANDS, LEGACY_PRODUCT_NAME } from "@l3tools/shared/legacyT3";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { dataHomeInput } from "../os-jank.ts";

export type DataChoice = "in-place" | "copy" | "fresh";

const COMMAND = {
  "in-place": `l3 data ${LEGACY_DATA_COMMANDS.useInPlace}`,
  copy: `l3 data ${LEGACY_DATA_COMMANDS.copy}`,
  fresh: "l3 data fresh",
} as const satisfies Record<DataChoice, string>;

const isDataHomeError = Schema.is(DataHomeError);

const toDataHomeError = (cause: unknown) =>
  isDataHomeError(cause)
    ? cause
    : new DataHomeError({
        code: "copy-failed",
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const applyChoice = (choice: DataChoice, input: DataHomeInput, options?: ChoiceOptions) =>
  choice === "copy"
    ? Effect.tryPromise({ try: () => copyLegacyHome(input, options), catch: toDataHomeError })
    : Effect.try({
        try: () =>
          choice === "in-place" ? useLegacyInPlace(input, options) : useOwnHome(input, options),
        catch: toDataHomeError,
      });

const toUserError = (error: DataHomeError) => new CliError.UserError({ cause: error.message });

const promptChoice = (dataHome: DataHome) =>
  Prompt.run(
    Prompt.Select<DataChoice>({
      message: `${LEGACY_PRODUCT_NAME} data found in ${dataHome.legacyHome}. How should L3 Code use it?`,
      choices: [
        {
          title: `Use ${LEGACY_PRODUCT_NAME} data in place`,
          value: "in-place",
          description: `Share ${dataHome.legacyHome}. Only one of the two apps can run at a time.`,
        },
        {
          title: "Copy to L3 Code",
          value: "copy",
          description: `Copy it into ${dataHome.l3Home}. ${LEGACY_PRODUCT_NAME} is not changed.`,
        },
        {
          title: "Start fresh",
          value: "fresh",
          description: `Start with empty data in ${dataHome.l3Home}.`,
        },
      ],
    }),
  ).pipe(Effect.catchTags({ QuitError: () => Effect.undefined }));

const interactiveTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/**
 * Before a server starts on the default home: records L3's own home when there is nothing to
 * choose, and otherwise asks on a terminal or fails naming the fix.
 */
export const settleServerDataHome = Effect.fn("cli.data.settleServerDataHome")(function* (
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly devUrl: Option.Option<URL>;
    readonly bootstrapFd: Option.Option<number>;
  },
  options?: {
    readonly interactive?: boolean;
    readonly choose?: (dataHome: DataHome) => Effect.Effect<DataChoice | undefined>;
  },
) {
  // An explicit home, a dev server, or a desktop-launched backend (its app chose already).
  // Read like resolveServerConfig reads them, so both agree on what is explicit.
  const configured = yield* Config.all(
    ["L3CODE_HOME", "VITE_DEV_SERVER_URL", "L3CODE_BOOTSTRAP_FD"].map((name) =>
      Config.String(name).pipe(Config.withDefault("")),
    ),
  );
  if (
    Option.isSome(flags.baseDir) ||
    Option.isSome(flags.devUrl) ||
    Option.isSome(flags.bootstrapFd) ||
    configured.some((value) => value.trim().length > 0)
  ) {
    return;
  }
  const input = yield* dataHomeInput();
  const dataHome = yield* Effect.try({
    try: () => settleDataHome(input),
    catch: (cause) => toUserError(toDataHomeError(cause)),
  });
  if (!dataHome.needsChoice) return;
  if (!(options?.interactive ?? interactiveTerminal())) {
    return yield* new CliError.UserError({
      cause: `${LEGACY_PRODUCT_NAME} data found in ${dataHome.legacyHome}, and L3 Code cannot ask how to use it without a terminal. Run \`${COMMAND["in-place"]}\`, \`${COMMAND.copy}\` or \`${COMMAND.fresh}\` once, or set L3CODE_HOME, then start L3 Code again.`,
    });
  }
  const choose = options?.choose ?? promptChoice;
  for (;;) {
    const choice = yield* choose(dataHome);
    if (choice === undefined) {
      return yield* new CliError.UserError({ cause: "No data home chosen. Nothing changed." });
    }
    const applied = yield* applyChoice(choice, input, { firstLaunch: true }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.code === "legacy-running",
        (error) => Console.error(error.message).pipe(Effect.as(false)),
      ),
      Effect.mapError(toUserError),
    );
    if (applied) return;
  }
});

const formatStatus = (dataHome: DataHome, homeDirectory: string) => {
  const legacyFound = hasLegacyData(dataHome.legacyHome);
  const legacyState = !legacyFound
    ? "no data"
    : isLegacyServerRunning(dataHome.legacyHome)
      ? "running"
      : "found";
  const chosenBy =
    dataHome.source === "env"
      ? "L3CODE_HOME"
      : dataHome.source === "pointer"
        ? dataSourcePath(homeDirectory)
        : dataHome.needsChoice
          ? `not chosen yet. Run \`${COMMAND["in-place"]}\`, \`${COMMAND.copy}\` or \`${COMMAND.fresh}\``
          : `default (no ${LEGACY_PRODUCT_NAME} data)`;
  return [
    `Data home:  ${dataHome.home} (${dataHome.mode === "l3" ? "L3 Code's own data" : `${LEGACY_PRODUCT_NAME} data, used in place`})`,
    `Chosen by:  ${chosenBy}`,
    `${`${LEGACY_PRODUCT_NAME}:`.padEnd(12)}${dataHome.legacyHome} (${legacyState})`,
  ].join("\n");
};

const runDataCommand = Effect.fn("cli.data.run")(function* (
  choice: DataChoice,
  done: (dataHome: DataHome) => string,
) {
  const input = yield* dataHomeInput();
  if (choice === "copy") {
    yield* Console.log(`Copying ${LEGACY_PRODUCT_NAME} data. Nothing is written to its folder.`);
  }
  yield* applyChoice(choice, input).pipe(Effect.mapError(toUserError));
  const dataHome = resolveDataHome(input);
  const env = yield* HostProcess.Environment;
  const override = env.L3CODE_HOME?.trim()
    ? "\nL3CODE_HOME is set, so it overrides this choice until you unset it."
    : "";
  yield* Console.log(`${done(dataHome)} Restart L3 Code if it is running.${override}`);
});

const statusCommand = Command.make("status").pipe(
  Command.withDescription("Show which data L3 Code uses."),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const env = yield* HostProcess.Environment;
      const input = yield* dataHomeInput();
      const dataHome = resolveDataHome({
        ...input,
        env: { ...input.env, L3CODE_HOME: env.L3CODE_HOME },
      });
      yield* Console.log(formatStatus(dataHome, input.homeDirectory));
    }),
  ),
);

const useInPlaceCommand = Command.make(LEGACY_DATA_COMMANDS.useInPlace).pipe(
  Command.withDescription(
    `Use ${LEGACY_PRODUCT_NAME}'s data in place. Quit ${LEGACY_PRODUCT_NAME} first; only one app can use it at a time.`,
  ),
  Command.withHandler(() =>
    runDataCommand(
      "in-place",
      (dataHome) => `L3 Code now uses ${LEGACY_PRODUCT_NAME} data in place at ${dataHome.home}.`,
    ),
  ),
);

const copyCommand = Command.make(LEGACY_DATA_COMMANDS.copy).pipe(
  Command.withDescription(
    `Copy ${LEGACY_PRODUCT_NAME}'s data into L3 Code's own folder. ${LEGACY_PRODUCT_NAME}'s files are not changed.`,
  ),
  Command.withHandler(() =>
    runDataCommand("copy", (dataHome) => `Copied ${LEGACY_PRODUCT_NAME} data to ${dataHome.home}.`),
  ),
);

const freshCommand = Command.make("fresh").pipe(
  Command.withDescription("Use L3 Code's own data folder. Nothing is deleted."),
  Command.withHandler(() =>
    runDataCommand("fresh", (dataHome) => `L3 Code now uses its own data at ${dataHome.home}.`),
  ),
);

export const dataCommand = Command.make("data").pipe(
  Command.withDescription(
    `Choose whether L3 Code uses ${LEGACY_PRODUCT_NAME}'s data, a copy, or its own.`,
  ),
  Command.withSubcommands([statusCommand, useInPlaceCommand, copyCommand, freshCommand]),
);
