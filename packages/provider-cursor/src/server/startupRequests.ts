import * as NodeAsyncHooks from "node:async_hooks";

interface PluginResponse {
  readonly clone: () => PluginResponse;
}

export interface CursorStartupRequests {
  readonly signal: AbortSignal;
  readonly plugins: <Response extends PluginResponse>(
    transport: object,
    load: () => Promise<Response>,
    refresh?: boolean,
  ) => Promise<Response>;
}

const STARTUP_REQUESTS_HOOK = Symbol.for("@cursor/sdk.startupRequests");
const startupRequests = new NodeAsyncHooks.AsyncLocalStorage<{
  readonly requests: CursorStartupRequests;
  active: boolean;
}>();

/** Shares dashboard reads only while this local send prepares its prompt. */
export async function withCursorStartupRequests<A>(
  signal: AbortSignal,
  start: (close: () => void) => Promise<A>,
): Promise<A> {
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[STARTUP_REQUESTS_HOOK] ??= () => {
    const scope = startupRequests.getStore();
    return scope?.active ? scope.requests : undefined;
  };
  const controller = new AbortController();
  const plugins = new Map<object, Promise<PluginResponse>>();
  const scope = {
    active: !signal.aborted,
    requests: {
      signal: controller.signal,
      plugins: async <Response extends PluginResponse>(
        transport: object,
        load: () => Promise<Response>,
        refresh = false,
      ): Promise<Response> => {
        if (!scope.active) return (await load()).clone() as Response;
        let read = plugins.get(transport);
        if (read === undefined || refresh) {
          const pending = Promise.resolve()
            .then(load)
            .catch((cause: unknown) => {
              if (plugins.get(transport) === pending) plugins.delete(transport);
              throw cause;
            });
          plugins.set(transport, pending);
          read = pending;
        }
        return (await read).clone() as Response;
      },
    } satisfies CursorStartupRequests,
  };
  const close = () => {
    scope.active = false;
    plugins.clear();
    signal.removeEventListener("abort", close);
    controller.abort(signal.reason);
  };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  try {
    return await startupRequests.run(scope, () => start(close));
  } finally {
    close();
  }
}
