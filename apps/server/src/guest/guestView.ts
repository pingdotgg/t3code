import {
  type GuestShareView,
  guestSharePermission,
  type GuestThreadModel,
  GuestThreadProvider,
  type RuntimeMode,
  type OrchestrationV2AppThread,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** The thread's model as the owner's composer labels it, from the configured providers. */
export function guestThreadModel(
  selection: OrchestrationV2AppThread["modelSelection"],
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>,
): GuestThreadModel {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  return {
    driver: provider?.driver ?? null,
    name: model?.name ?? selection.model,
    ...(model?.shortName === undefined ? {} : { shortName: model.shortName }),
    ...(model?.subProvider === undefined ? {} : { subProvider: model.subProvider }),
  };
}

const projectGuestProvider = Schema.decodeSync(Schema.toType(GuestThreadProvider));

export function guestThreadProviders(
  providers: ReadonlyArray<ServerProvider>,
  current: OrchestrationV2AppThread["modelSelection"]["instanceId"],
): ReadonlyArray<GuestThreadProvider> {
  return providers
    .filter(
      (provider) => provider.enabled && (provider.installed || provider.instanceId === current),
    )
    .map((provider) => projectGuestProvider(provider));
}

/** The share as its guest sees it, or null before the guest has joined. */
export function guestShareView(
  thread: OrchestrationV2AppThread,
  model: GuestThreadModel,
  providers: ReadonlyArray<GuestThreadProvider>,
  maxRuntimeMode: RuntimeMode | null,
): GuestShareView | null {
  const share = thread.guestShare;
  if (!share || share.guestName === null) return null;
  const permission = guestSharePermission(share);
  return {
    shareId: share.id,
    permission,
    title: thread.title,
    guestName: share.guestName,
    expiresAt: share.expiresAt,
    messages: share.messages,
    model,
    ...(permission === "full" ? { providers, maxRuntimeMode } : {}),
  };
}
