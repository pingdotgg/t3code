import type {
  resolveServerUpdateOffer,
  ServerUpdateState,
} from "@l3tools/client-runtime/state/server";

export function mobileServerUpdateActions(
  offer: ReturnType<typeof resolveServerUpdateOffer>,
  state: ServerUpdateState,
  canCheck: boolean,
  busy: boolean,
) {
  return {
    check: canCheck && state.status !== "running",
    install:
      canCheck && (offer.kind === "available" || offer.kind === "no-permission")
        ? {
            version: offer.version,
            disabled: busy || state.status === "running" || offer.kind === "no-permission",
          }
        : null,
  };
}
