/**
 * The command this fork installs, which also names its executable and release archives. T3 Code
 * installs `t3` and the context-agent engine installs `context-agent`, so the fork runs beside both.
 * Imports nothing, so `--version` can print it without loading Effect.
 */
export const CLI_COMMAND_NAME = "ca-desktop";
