import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";

/** What a provider instance says about who is signed in to it. */
export interface AccountProvider extends Pick<ServerProvider, "instanceId" | "driver"> {
  readonly auth: Pick<
    ServerProvider["auth"],
    "status" | "type" | "email" | "workspaceId" | "endpoint" | "endpointUnknown"
  >;
}

export const providerAccount = ({ instanceId, driver, auth }: ServerProvider): AccountProvider => ({
  instanceId,
  driver,
  auth: {
    status: auth.status,
    type: auth.type,
    email: auth.email,
    workspaceId: auth.workspaceId,
    endpoint: auth.endpoint,
    endpointUnknown: auth.endpointUnknown,
  },
});

const MODEL_SELECTION_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies readonly (keyof ServerSettings)[];
type ModelSelectionKey = (typeof MODEL_SELECTION_KEYS)[number];

export const isModelSelectionKey = (key: string): key is ModelSelectionKey =>
  (MODEL_SELECTION_KEYS as readonly string[]).includes(key);

/** A signed-in account two machines can share. A custom endpoint is not the account's own service. */
function sharedAccount({ driver, auth }: AccountProvider): string | undefined {
  const address = auth.email?.trim().toLowerCase();
  return auth.status === "authenticated" &&
    address &&
    auth.workspaceId &&
    !auth.endpoint &&
    !auth.endpointUnknown
    ? JSON.stringify([driver, address, auth.workspaceId])
    : undefined;
}

const email = ({ auth }: AccountProvider) => auth.email?.trim().toLowerCase();

/** Two instances known to be signed in differently. What either does not report is no conflict. */
function conflicts(a: AccountProvider, b: AccountProvider): boolean {
  if (a.driver !== b.driver) return true;
  if (a.auth.status !== "authenticated" || b.auth.status !== "authenticated") return false;
  const differ = (left: string | undefined, right: string | undefined) =>
    left !== undefined && right !== undefined && left !== right;
  return (
    (a.auth.type === "apiKey") !== (b.auth.type === "apiKey") ||
    (!a.auth.endpointUnknown && !b.auth.endpointUnknown && a.auth.endpoint !== b.auth.endpoint) ||
    differ(email(a), email(b)) ||
    differ(a.auth.workspaceId, b.auth.workspaceId)
  );
}

/**
 * The instance on another machine that `instanceId` names there, or null when it has none. A
 * signed-in account is found by who it is, since machines reuse default IDs for different accounts.
 * Otherwise the same ID counts unless the two instances are known to be signed in differently.
 */
export function localProviderInstanceId(
  instanceId: ProviderInstanceId,
  from: readonly AccountProvider[] | undefined,
  to: readonly AccountProvider[] | undefined,
): ProviderInstanceId | null {
  const source = from?.find((provider) => provider.instanceId === instanceId);
  if (!to || !source) return instanceId;
  const account = sharedAccount(source);
  if (account) {
    const matches = to.filter((provider) => sharedAccount(provider) === account);
    const [match] = matches;
    if (matches.some((provider) => provider.instanceId === instanceId)) return instanceId;
    if (match) return matches.length === 1 ? match.instanceId : null;
  }
  const slot = to.find((provider) => provider.instanceId === instanceId);
  if (!slot) return account ? null : instanceId;
  return conflicts(slot, source) ? null : instanceId;
}

/** A reset to the built-in default, which every machine takes as it is and resolves by itself. */
export const isModelSelectionReset = (key: ModelSelectionKey, selection: unknown): boolean =>
  Equal.equals(selection, DEFAULT_SERVER_SETTINGS[key]);

/**
 * `patch` with its model selections naming the destination's own provider instances, or null when
 * the destination has no instance for one of them.
 */
export function localModelSelectionPatch(
  patch: ServerSettingsPatch,
  source: {
    readonly settings: Pick<ServerSettings, "textGenerators">;
    readonly providers: readonly AccountProvider[] | undefined;
  },
  to: readonly AccountProvider[] | undefined,
): ServerSettingsPatch | null {
  const local: Array<readonly [ModelSelectionKey, unknown]> = [];
  for (const key of MODEL_SELECTION_KEYS) {
    const selection = patch[key];
    const instanceId = selection?.instanceId;
    // A text generator is configured per machine under its own ID and has no account.
    if (
      instanceId === undefined ||
      isModelSelectionReset(key, selection) ||
      textGeneratorForSelection(source.settings, instanceId)
    ) {
      continue;
    }
    const localId = localProviderInstanceId(instanceId, source.providers, to);
    if (localId === null) return null;
    if (localId !== instanceId) local.push([key, { ...selection, instanceId: localId }]);
  }
  return local.length === 0 ? patch : { ...patch, ...Object.fromEntries(local) };
}

/** Whether machines differ in a model selection, reading the first one's in each other's IDs. */
export function modelSelectionsAreMixed(
  targets: ReadonlyArray<{
    readonly selection: ModelSelection | null;
    readonly providers: readonly AccountProvider[] | undefined;
  }>,
  /** The setting compared. Its untouched default on two machines is one value, not two accounts. */
  key?: ModelSelectionKey,
): boolean {
  const [first, ...others] = targets;
  if (first === undefined) return false;
  const { selection } = first;
  return others.some((other) => {
    if (selection === null || other.selection === null) return selection !== other.selection;
    if (key && isModelSelectionReset(key, selection) && Equal.equals(selection, other.selection)) {
      return false;
    }
    const instanceId = localProviderInstanceId(
      selection.instanceId,
      first.providers,
      other.providers,
    );
    return instanceId === null || !Equal.equals({ ...selection, instanceId }, other.selection);
  });
}
