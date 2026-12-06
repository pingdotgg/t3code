import * as Socket from "effect/socket/Socket";

export const layer = Socket.layerWebSocketConstructorGlobal;

// Only iOS sends upgrade headers and opens a socket before JS loads.
export const supportsUpgradeHeaders = false;

export function setLaunchHint(_hint: string): void {}

export function forgetLaunchHint(_environmentId: string): void {}

export function forgetRelayLaunchHint(): void {}
