// A static JSON import: rolldown drops the manifest's named exports from the shared chunk when
// binMain reads `.default` off a dynamic `import("../package.json")`, breaking the whole bundle.
import packageJson from "../package.json" with { type: "json" };

// The desktop fork installs k2 alongside the compatible standalone t3 command.
export const cliDisplayName = /(?:^|[\\/])k2(?:\.cmd)?$/i.test(process.env.T3CODE_CLI_PATH ?? "")
  ? "k2"
  : "t3";

/** Prints what Effect's `Command.run` prints for `--version`, without loading Effect's CLI. */
export function printCliVersion(): void {
  const { NO_COLOR, FORCE_COLOR, TERM } = process.env;
  const color =
    TERM !== "dumb" &&
    !NO_COLOR &&
    ((!!FORCE_COLOR && FORCE_COLOR !== "0" && FORCE_COLOR.toLowerCase() !== "false") ||
      process.stdout.isTTY === true);
  const { version } = packageJson;
  process.stdout.write(
    color
      ? `\x1b[1m${cliDisplayName}\x1b[0m \x1b[2mv\x1b[0m\x1b[1m${version}\x1b[0m\n`
      : `${cliDisplayName} v${version}\n`,
  );
}
