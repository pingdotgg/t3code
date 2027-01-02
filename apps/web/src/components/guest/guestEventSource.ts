const RETRY_MS = 3_000;

/**
 * An `EventSource` that outlives a host restart. Network drops reconnect on their own, but any
 * non-200 response closes a source for good, and the tunnel sends those itself while the host is
 * away. Only a 403 from `probeUrl` means the host refused the guest.
 */
export function openGuestEventSource(options: {
  readonly url: string;
  readonly probeUrl: string;
  readonly onMessage: (data: string) => void;
  readonly onRefused: () => void;
}): { readonly close: () => void } {
  let live = true;
  let source: EventSource;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const open = () => {
    source = new EventSource(options.url);
    source.addEventListener("message", (message) => options.onMessage(message.data));
    source.addEventListener("error", () => {
      if (source.readyState === EventSource.CLOSED) void recover();
    });
  };
  const recover = async () => {
    const response = await fetch(options.probeUrl).catch(() => null);
    if (!live) return;
    if (response?.status === 403) options.onRefused();
    else retry = setTimeout(response?.ok ? open : recover, RETRY_MS);
  };
  open();
  return {
    close: () => {
      live = false;
      clearTimeout(retry);
      source.close();
    },
  };
}
