import type {
  GuestId,
  GuestShareView,
  GuestThreadModel,
  OrchestrationV2AppThread,
  ServerProvider,
} from "@t3tools/contracts";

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

/**
 * The share as one guest sees it, or null before that guest has joined. A session from before
 * links had several guests has no `guestId` and reads as the first guest.
 */
export function guestShareView(
  thread: OrchestrationV2AppThread,
  model: GuestThreadModel,
  guestId?: GuestId,
): GuestShareView | null {
  const share = thread.guestShare;
  if (!share || share.guestName === null) return null;
  const guestName =
    guestId === undefined
      ? share.guestName
      : share.guests?.find((candidate) => candidate.id === guestId)?.name;
  if (guestName === undefined) return null;
  return {
    shareId: share.id,
    title: thread.title,
    ...(guestId === undefined ? {} : { guestId }),
    guestName,
    expiresAt: share.expiresAt,
    ...(share.autoSend === true ? { autoSend: true } : {}),
    messages: share.messages,
    model,
  };
}
