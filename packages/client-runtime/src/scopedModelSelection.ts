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

/**
 * The instance on another machine that `instanceId` names there. Machines give an account they
 * each added their own ID, so an ID the destination lacks resolves to its only instance signed in
 * to the same account. An ID the destination has keeps meaning that instance.
 */
export function localProviderInstanceId(
  instanceId: ProviderInstanceId,
  from: readonly AccountProvider[] | undefined,
  to: readonly AccountProvider[] | undefined,
): ProviderInstanceId {
  if (!from || !to || to.some((provider) => provider.instanceId === instanceId)) return instanceId;
  const source = from.find((provider) => provider.instanceId === instanceId);
  const account = source && sharedAccount(source);
  if (!account) return instanceId;
  const [match, ...others] = to.filter((provider) => sharedAccount(provider) === account);
  return match && others.length === 0 ? match.instanceId : instanceId;
}

/** `patch` with its model selections naming the destination's own provider instances. */
export function localModelSelectionPatch(
  patch: ServerSettingsPatch,
  source: {
    readonly settings: Pick<ServerSettings, "textGenerators">;
    readonly providers: readonly AccountProvider[] | undefined;
  },
  to: readonly AccountProvider[] | undefined,
): ServerSettingsPatch {
  const local = MODEL_SELECTION_KEYS.flatMap((key) => {
    const selection = patch[key];
    const instanceId = selection?.instanceId;
    // A text generator is configured per machine under its own ID and has no account.
    if (instanceId === undefined || textGeneratorForSelection(source.settings, instanceId)) {
      return [];
    }
    const localId = localProviderInstanceId(instanceId, source.providers, to);
    return localId === instanceId ? [] : [[key, { ...selection, instanceId: localId }] as const];
  });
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
  return others.some((other) =>
    selection === null || other.selection === null
      ? selection !== other.selection
      : !Equal.equals(
          {
            ...selection,
            instanceId: localProviderInstanceId(
              selection.instanceId,
              first.providers,
              other.providers,
            ),
          },
          other.selection,
        ),
  );
}
