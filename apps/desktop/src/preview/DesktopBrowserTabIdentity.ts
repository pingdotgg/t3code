export interface DesktopBrowserTabKey {
  readonly threadId: string;
  readonly tabId: string;
  /** Which server this tab belongs to; bundled tabs omit it. */
  readonly transportId?: string | undefined;
}

export const keyOf = ({ threadId, tabId }: DesktopBrowserTabKey) => `${threadId}\u0000${tabId}`;

/** Tabs of the bundled server cross the bootstrap fds; every remote server gets its own id. */
export const FD_TRANSPORT = "fd";
export const turnKey = (transport: string, threadId: string) => `${transport}\u0000${threadId}`;
export const transportOf = (key: DesktopBrowserTabKey) => key.transportId ?? FD_TRANSPORT;
export const hostedKeyOf = (key: DesktopBrowserTabKey) => `${transportOf(key)}\u0000${keyOf(key)}`;
