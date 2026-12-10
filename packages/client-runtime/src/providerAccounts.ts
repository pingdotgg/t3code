import {
  defaultInstanceIdForDriver,
  isManagedDriverAllowed,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";

interface AccountDriver {
  readonly driver: ProviderDriverKind;
  /** The account's product name; Codex accounts are ChatGPT accounts. */
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
  /** Config fields that, locked by policy, leave no room for another account. */
  readonly lockedBy: ReadonlyArray<string>;
  /** Needs the server's `providerAccounts` capability to keep the sign-in apart. */
  readonly needsAccountsCapability: boolean;
}

export const ACCOUNT_DRIVERS: ReadonlyArray<AccountDriver> = [
  {
    driver: ProviderDriverKind.make("claudeAgent"),
    name: "Claude",
    config: { managedHome: true },
    lockedBy: ["homePath"],
    needsAccountsCapability: true,
  },
  {
    driver: ProviderDriverKind.make("codex"),
    name: "ChatGPT",
    config: { setupMode: "existing", managedHome: true },
    lockedBy: ["setupMode", "shadowHomePath", "homePath"],
    needsAccountsCapability: true,
  },
  {
    // Every Antigravity instance already signs in to a profile of its own.
    driver: ProviderDriverKind.make("antigravity"),
    name: "Antigravity",
    config: { enabled: true, authMethod: "oauth-personal" },
    lockedBy: ["authMethod"],
    needsAccountsCapability: false,
  },
];

export const accountDriver = (driver: string) =>
  ACCOUNT_DRIVERS.find((candidate) => candidate.driver === driver);

/** Whether the environment `server` describes lets the user add another `driver` account. */
export function canAddAccount(
  server: Pick<ServerConfig, "managedPolicy" | "environment"> | null | undefined,
  driver: ProviderDriverKind,
): boolean {
  const account = accountDriver(driver);
  if (account === undefined || server == null) return false;
  if (account.needsAccountsCapability && !server.environment.capabilities.providerAccounts) {
    return false;
  }
  const policy = server.managedPolicy;
  if (!isManagedDriverAllowed(policy, driver)) return false;
  const locked = policy?.limits?.providers?.lockedInstanceFields?.[driver] ?? [];
  return !locked.some(
    (path) => path === "config" || account.lockedBy.some((field) => path === `config.${field}`),
  );
}

export const accountDisplayName = (accountName: string, name: string) =>
  `${accountName} - ${name.trim()}`;

/** The instance an account added in the app starts as: turned on, signing in to a folder of its own. */
export function newAccountInstance(input: {
  readonly driver: ProviderDriverKind;
  readonly name: string;
  readonly uniqueId: string;
}): { readonly instanceId: ProviderInstanceId; readonly instance: ProviderInstanceConfig } {
  const account = accountDriver(input.driver);
  if (account === undefined) throw new Error(`${input.driver} has no in-app accounts.`);
  return {
    instanceId: ProviderInstanceId.make(`${input.driver}_${input.uniqueId}`),
    instance: {
      driver: input.driver,
      displayName: accountDisplayName(account.name, input.name),
      enabled: true,
      config: account.config,
    },
  };
}

/** Whether K2 Code owns this instance's sign-in, so removing the account signs it out first. */
export function isManagedAccount(
  instance: ProviderInstanceConfig | undefined,
  provider: Pick<ServerProvider, "driver" | "instanceId">,
): boolean {
  if (provider.driver === "antigravity") {
    return provider.instanceId !== defaultInstanceIdForDriver(provider.driver);
  }
  const config = instance?.config;
  return typeof config === "object" && config !== null && "managedHome" in config
    ? config.managedHome === true
    : false;
}

/** Antigravity reports `unknown` until a session runs, even while its profile holds a sign-in. */
export const mayHoldSignIn = (provider: Pick<ServerProvider, "auth">) =>
  provider.auth.status !== "unauthenticated";
