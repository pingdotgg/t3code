import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  type ServerSettingsPatch,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";

type AccountProvider = Pick<ServerProvider, "instanceId" | "driver" | "auth">;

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
  const email = auth.email?.trim().toLowerCase();
  return auth.status === "authenticated" &&
    email &&
    auth.workspaceId &&
    !auth.endpoint &&
    !auth.endpointUnknown
    ? JSON.stringify([driver, email, auth.workspaceId])
    : undefined;
}

/** The same ID is not the same account when the destination says who is signed in and it differs. */
function contradicts(slot: AccountProvider, source: AccountProvider): boolean {
  if (slot.driver !== source.driver) return true;
  const { auth } = slot;
  if (auth.status !== "authenticated") return false;
  return (
    auth.type === "apiKey" ||
    auth.endpoint !== undefined ||
    auth.email?.trim().toLowerCase() !== source.auth.email?.trim().toLowerCase() ||
    (auth.workspaceId !== undefined && auth.workspaceId !== source.auth.workspaceId)
  );
}

/**
 * The instance on another machine that `instanceId` names there, or null when it has none. A
 * signed-in account is found by who it is, since machines reuse default IDs for different accounts.
 * The ID alone counts while the destination reports no other account, or the source's is unknown.
 */
export function localProviderInstanceId(
  instanceId: ProviderInstanceId,
  from: readonly AccountProvider[] | undefined,
  to: readonly AccountProvider[] | undefined,
): ProviderInstanceId | null {
  const source = from?.find((provider) => provider.instanceId === instanceId);
  const account = source && sharedAccount(source);
  if (!to || !source || !account) return instanceId;
  const matches = to.filter((provider) => sharedAccount(provider) === account);
  const [match] = matches;
  if (matches.some((provider) => provider.instanceId === instanceId)) return instanceId;
  if (match) return matches.length === 1 ? match.instanceId : null;
  const slot = to.find((provider) => provider.instanceId === instanceId);
  return slot && !contradicts(slot, source) ? instanceId : null;
}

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
    if (instanceId === undefined || textGeneratorForSelection(source.settings, instanceId)) {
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
): boolean {
  const [first, ...others] = targets;
  if (first === undefined) return false;
  const { selection } = first;
  return others.some((other) => {
    if (selection === null || other.selection === null) return selection !== other.selection;
    const instanceId = localProviderInstanceId(
      selection.instanceId,
      first.providers,
      other.providers,
    );
    return instanceId === null || !Equal.equals({ ...selection, instanceId }, other.selection);
  });
}
