import type {
  resolveServerUpdateOffer,
  ServerUpdateState,
} from "@l3tools/client-runtime/state/server";

export function serverUpdateButtonState(
  offer: ReturnType<typeof resolveServerUpdateOffer>,
  state: ServerUpdateState,
  connected: boolean,
  denied: boolean,
) {
  if (state.status === "running") return { kind: "progress", state } as const;
  if (denied || !connected) return { kind: "hidden" } as const;
  if (offer.kind === "manual") return offer;
  if (offer.kind === "available" || offer.kind === "no-permission") {
    return {
      kind: "button",
      version: offer.version,
      disabled: offer.kind === "no-permission",
    } as const;
  }
  return { kind: "hidden" } as const;
}
