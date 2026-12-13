import type { ExecutionEnvironmentPlatformOs, ServerProvider } from "@t3tools/contracts";

/**
 * The fork's sign-in commands for agents whose sign-in only runs on their own machine (FORK.md).
 * Pi signs in inside its session, with /login.
 */
const LOGIN: Readonly<Record<string, { readonly binary: string; readonly args: string }>> = {
  muse: { binary: "muse", args: " login" },
  kiro: { binary: "kiro-cli", args: " login" },
  fx: { binary: "fx", args: " login" },
  pi: { binary: "pi", args: "" },
};

/** Whether the agent signs in only by a command on its own machine, which the card then offers. */
export function signsInByTerminal(driver: string): boolean {
  return Object.hasOwn(LOGIN, driver);
}

export function forkProviderLoginCommand(
  provider: ServerProvider,
  config: unknown,
  platform: ExecutionEnvironmentPlatformOs,
  quote: (binaryPath: string, fallback: string, platform: ExecutionEnvironmentPlatformOs) => string,
): string | null {
  const login = LOGIN[provider.driver];
  if (login === undefined) return null;
  const configured =
    typeof config === "object" && config !== null && "binaryPath" in config
      ? config.binaryPath
      : undefined;
  const binaryPath =
    typeof configured === "string" && configured.trim() ? configured.trim() : login.binary;
  return `${quote(binaryPath, login.binary, platform)}${login.args}`;
}
