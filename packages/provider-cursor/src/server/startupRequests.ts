import * as NodeAsyncHooks from "node:async_hooks";

interface PluginResponse {
  readonly clone: () => PluginResponse;
}

export interface CursorStartupRequests {
  readonly plugins: <Response extends PluginResponse>(
    transport: object,
    load: () => Promise<Response>,
    refresh?: boolean,
  ) => Promise<Response>;
}

// While the SDK prepares a run, several of its services read the same plugin list. The @cursor/sdk
// patch sends those reads through this hook. The hook is global: async context finds the send.
const STARTUP_REQUESTS_HOOK = Symbol.for("@cursor/sdk.startupRequests");
const startupRequests = new NodeAsyncHooks.AsyncLocalStorage<{
  requests: CursorStartupRequests | undefined;
}>();

function makeStartupRequests(): CursorStartupRequests {
  const plugins = new Map<object, Promise<PluginResponse>>();
  return {
    plugins: async <Response extends PluginResponse>(
      transport: object,
      load: () => Promise<Response>,
      refresh = false,
    ) => {
      let read = plugins.get(transport) as Promise<Response> | undefined;
      if (read === undefined || refresh) {
        const pending = load().catch((cause: unknown) => {
          if (plugins.get(transport) === pending) plugins.delete(transport);
          throw cause;
        });
        plugins.set(transport, pending);
        read = pending;
      }
      return (await read).clone() as Response;
    },
  };
}

/** Shares plugin list reads until `close` is called or `start` settles. */
export async function withCursorStartupRequests<A>(
  start: (close: () => void) => Promise<A>,
): Promise<A> {
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[STARTUP_REQUESTS_HOOK] ??= () => startupRequests.getStore()?.requests;
  const scope: { requests: CursorStartupRequests | undefined } = {
    requests: makeStartupRequests(),
  };
  const close = () => {
    scope.requests = undefined;
  };
  try {
    return await startupRequests.run(scope, () => start(close));
  } finally {
    close();
  }
}
