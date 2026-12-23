import type {
  GuestShareParticipant,
  GuestShareView,
  GuestThreadModel,
  OrchestrationV2AppThread,
  ServerProvider,
  ThreadGuestMessage,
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

export function isGuestMessageFrom(
  message: ThreadGuestMessage,
  guest: GuestShareParticipant | undefined,
): boolean {
  return message.guest?.id === guest?.id;
}

export function guestShareView(
  thread: OrchestrationV2AppThread,
  model: GuestThreadModel,
  guest: GuestShareParticipant | undefined,
): GuestShareView | null {
  const share = thread.guestShare;
  const name = guest?.name ?? share?.guestName;
  if (!share || name == null) return null;
  return {
    shareId: share.id,
    ...(guest === undefined ? {} : { guestId: guest.id }),
    title: thread.title,
    guestName: name,
    expiresAt: share.expiresAt,
    messages: share.messages.filter((message) => isGuestMessageFrom(message, guest)),
    model,
  };
}
