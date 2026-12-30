/**
 * Set on what a provider session launches, so idle cleanup can tell whose dev server is listening.
 * Never put it in an MCP server's own settings: agents key saved tool lists by them.
 */
export const LISTENER_OWNER_ENV = "T3CODE_LISTENER_OWNER";

/** `loadId` tells apart native threads that share one provider process. */
export const listenerOwner = (providerSessionId: string, loadId?: string): string =>
  `${encodeURIComponent(providerSessionId)}${loadId === undefined ? "" : `/${loadId}`}`;
